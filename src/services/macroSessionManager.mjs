import { BybitService } from './bybitService.mjs';
import { FRED_SERIES, MARKET_SYMBOLS, MacroService, calculateMomentum } from './macroService.mjs';

const MINUTE_MS = 60 * 1000;
export const NORMAL_TTL_MS = 15 * MINUTE_MS;
export const ACTIVE_TTL_MS = 5 * MINUTE_MS;
const FRED_TTL_MS = 6 * 60 * MINUTE_MS;
const CALENDAR_TTL_MS = 30 * MINUTE_MS;
const ERROR_COOLDOWN_MS = 2 * MINUTE_MS;
const MAX_LOG_ENTRIES = 30;
const HISTORICAL_RELEASES_LIMIT = 3;

const RELEASE_TIMES_ET = Object.freeze({
  CPIAUCSL: '08:30',
  PPIACO: '08:30',
  UNRATE: '08:30',
  GDP: '08:30',
  DFF: '14:00',
});

/** Maps calendar event titles to the closest FRED series used as release-date history. */
export function getFredSeriesForEvent(eventName = '') {
  const event = String(eventName).toUpperCase();
  if (/CPI/.test(event)) return FRED_SERIES.cpi;
  if (/PPI/.test(event)) return 'PPIACO';
  if (/UNEMPLOYMENT|NON[- ]?FARM PAYROLL/.test(event)) return FRED_SERIES.unemploymentRate;
  if (/FOMC|INTEREST RATE|FED/.test(event)) return FRED_SERIES.fedFundsRate;
  if (/GDP/.test(event)) return 'GDP';
  return FRED_SERIES.cpi;
}

/** Returns the nearest future event with a valid timestamp. */
export function getNearestUpcomingEvent(calendar = [], now = Date.now()) {
  return calendar
    .map(event => ({ ...event, timestamp: Date.parse(event.date) }))
    .filter(event => Number.isFinite(event.timestamp) && event.timestamp >= now)
    .sort((left, right) => left.timestamp - right.timestamp)[0] ?? null;
}

/** Converts an Eastern release clock to its exact UTC instant for a calendar date. */
export function easternReleaseTimestamp(date, clock = '08:30') {
  const [hour, minute] = clock.split(':').map(Number);
  for (const utcOffsetHours of [4, 5]) {
    const candidate = new Date(`${date}T${String(hour + utcOffsetHours).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00.000Z`);
    const local = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(candidate);
    if (local === `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`) return candidate.getTime();
  }
  return null;
}

/** Averages valid numeric values while preserving empty data as null. */
export function average(values) {
  const valid = values.filter(Number.isFinite);
  return valid.length ? valid.reduce((sum, value) => sum + value, 0) / valid.length : null;
}

/** Calculates a compact pre- and post-release movement profile for a market. */
export function calculateReleaseProfile(candles, releaseTimestamp) {
  const pre = candles.filter(candle => candle.timestamp >= releaseTimestamp - 60 * MINUTE_MS
    && candle.timestamp <= releaseTimestamp);
  const post = candles.filter(candle => candle.timestamp >= releaseTimestamp
    && candle.timestamp <= releaseTimestamp + 60 * MINUTE_MS);
  return {
    pre: calculateMomentum(pre, 60),
    post: calculateMomentum(post, 60),
  };
}

/** Builds aggregate historical patterns from individual release profiles. */
export function summarizeHistoricalCases(cases = []) {
  const valid = cases.filter(item => item?.markets?.btc && item?.markets?.wti && item?.markets?.gold);
  const marketKeys = ['btc', 'wti', 'gold'];
  const markets = Object.fromEntries(marketKeys.map(key => [key, {
    preVelocityPctPerHour: average(valid.map(item => item.markets[key].pre.velocityPctPerHour)),
    postVelocityPctPerHour: average(valid.map(item => item.markets[key].post.velocityPctPerHour)),
    preIntegralPct: average(valid.map(item => item.markets[key].pre.cumulativeReturnPct)),
    postIntegralPct: average(valid.map(item => item.markets[key].post.cumulativeReturnPct)),
  }]));
  return { cases: valid.length, markets };
}

/** Compares current market velocities against historical pre-release direction patterns. */
export function compareCurrentToHistory(currentMarkets = {}, historical = null) {
  if (!historical?.summary?.cases) return { matchingCases: 0, btcAveragePostMovePct: null, anomaly: null };
  const keys = ['btc', 'wti', 'gold'];
  const signsMatch = (left, right) => Number.isFinite(left) && Number.isFinite(right)
    && (left === 0 || right === 0 || Math.sign(left) === Math.sign(right));
  const matchingCases = historical.releaseCases.filter(item => keys.every(key => signsMatch(
    currentMarkets[key]?.momentum?.velocityPctPerHour,
    item.markets[key]?.pre?.velocityPctPerHour,
  )));
  const expected = historical.summary.markets.btc.preVelocityPctPerHour;
  const actual = currentMarkets.btc?.momentum?.velocityPctPerHour;
  const anomaly = Number.isFinite(expected) && Number.isFinite(actual)
    && Math.abs(actual - expected) > Math.max(0.75, Math.abs(expected) * 2)
    ? `BTC velocity differs materially from the historical pre-release average (${expected.toFixed(2)}%/h).`
    : null;
  return {
    matchingCases: matchingCases.length,
    btcAveragePostMovePct: average(matchingCases.map(item => item.markets.btc.post.cumulativeReturnPct)),
    anomaly,
  };
}

/** Coordinates macro data providers without passing data into signals or AI services. */
export class MacroSessionManager {
  constructor({
    bybitService = null,
    macroService = null,
    now = () => Date.now(),
  } = {}) {
    this.bybitService = bybitService;
    this.macroService = macroService;
    this.now = now;
    this.calendar = [];
    this.calendarFetchedAt = null;
    this.calendarSource = null;
    this.marketSnapshot = null;
    this.marketUpdatedAt = null;
    this.fredSnapshot = null;
    this.fredUpdatedAt = null;
    this.historical = null;
    this.historicalEventKey = null;
    this.sourceStatus = {};
    this.logs = [];
    this.initializationPromise = null;
    this.calendarAttemptAt = null;
    this.fredAttemptAt = null;
    this.fredRefreshPromise = null;
    this.fredSeriesUpdatedAt = {};
  }

  /** Creates external provider clients only when a session refresh actually needs them. */
  getBybitService() {
    if (!this.bybitService) this.bybitService = new BybitService();
    return this.bybitService;
  }

  /** Creates the macro provider lazily so importing the manager remains side-effect free. */
  getMacroService() {
    if (!this.macroService) this.macroService = new MacroService();
    return this.macroService;
  }

  /** Adds one provider operation record while keeping only the latest thirty records. */
  log(source, status, { records = 0, ttlMs = null, latencyMs = 0, message = null } = {}) {
    this.logs.push({ timestamp: new Date(this.now()).toISOString(), source, status, records, ttlMs, latencyMs, message });
    if (this.logs.length > MAX_LOG_ENTRIES) this.logs.splice(0, this.logs.length - MAX_LOG_ENTRIES);
  }

  /** Runs a provider request and records its source health and compact diagnostics. */
  async track(source, request, { ttlMs = null, count = value => Array.isArray(value) ? value.length : 1 } = {}) {
    const startedAt = this.now();
    try {
      const value = await request();
      const latencyMs = this.now() - startedAt;
      this.sourceStatus[source] = { status: 'ok', updatedAt: new Date(this.now()).toISOString(), latencyMs };
      this.log(source, 'ok', { records: count(value), ttlMs, latencyMs });
      return value;
    } catch (error) {
      const latencyMs = this.now() - startedAt;
      this.sourceStatus[source] = { status: 'error', updatedAt: new Date(this.now()).toISOString(), latencyMs, message: error.message };
      this.log(source, 'error', { ttlMs, latencyMs, message: error.message });
      throw error;
    }
  }

  /** Refreshes the calendar on demand and retains the last good response on failures. */
  async initialize({ force = false } = {}) {
    if (this.initializationPromise) return this.initializationPromise;
    const now = this.now();
    if (!force && ((this.calendarAttemptAt != null && now - this.calendarAttemptAt < ERROR_COOLDOWN_MS)
        || (this.calendarFetchedAt != null && now - this.calendarFetchedAt < CALENDAR_TTL_MS))) return this.calendar;
    this.calendarAttemptAt = now;
    this.initializationPromise = this.track('Finnhub', async () => {
      const provider = this.getMacroService();
      if (typeof provider.getCalendarResult === 'function') return provider.getCalendarResult();
      return { events: await provider.getUpcomingCryptoMacroCalendar(), source: null };
    }, { count: result => result.events.length, ttlMs: CALENDAR_TTL_MS }).then(result => {
      this.calendar = result.events;
      this.calendarSource = result.source;
      this.calendarFetchedAt = this.now();
      if (result.source === 'Forex Factory') {
        this.sourceStatus.Finnhub = { status: 'fallback', message: result.fallbackReason || 'Finnhub key not configured',
          updatedAt: new Date(this.now()).toISOString() };
      }
      return this.calendar;
    }).finally(() => { this.initializationPromise = null; });
    return this.initializationPromise;
  }

  /** Selects the cache TTL based on the nearest calendar event. */
  getMarketTtlMs() {
    const event = getNearestUpcomingEvent(this.calendar, this.now());
    return event && event.timestamp - this.now() <= 2 * 60 * MINUTE_MS ? ACTIVE_TTL_MS : NORMAL_TTL_MS;
  }

  /** Refreshes BTC, commodity, gold, and index quotes with one-hour momentum indicators. */
  async refreshMarketSnapshot() {
    const ttlMs = this.getMarketTtlMs();
    const btcResults = await Promise.allSettled([
      this.track('CCXT', () => this.getBybitService().getCurrentMarketData('BTCUSDT'), { ttlMs }),
      this.track('CCXT', () => this.getBybitService().getHistoricalCandles('BTCUSDT', '1h', { limit: 12 }), { ttlMs }),
    ]);
    const ticker = btcResults[0].status === 'fulfilled' ? btcResults[0].value : null;
    const btcCandles = btcResults[1].status === 'fulfilled' ? btcResults[1].value : [];
    const yahooResults = await Promise.allSettled(Object.entries(MARKET_SYMBOLS).map(async ([key, symbol]) => ({
      key,
      candles: await this.track('Yahoo Finance', () => this.getMacroService().getIntradayCandles(symbol, '1h', { limit: 12 }), {
        ttlMs,
        count: candles => candles.length,
      }),
    })));
    const related = Object.fromEntries(yahooResults.flatMap(result => result.status === 'fulfilled'
      ? [[result.value.key, result.value.candles]]
      : []));
    const markets = {
      ...(ticker || btcCandles.length ? { btc: { symbol: 'BTCUSDT', price: ticker?.last ?? btcCandles.at(-1)?.close ?? null, candles: btcCandles, momentum: calculateMomentum(btcCandles, 60) } } : {}),
      ...Object.fromEntries(Object.entries(related).map(([key, candles]) => [key, {
        symbol: MARKET_SYMBOLS[key], price: candles.at(-1)?.close ?? null, candles, momentum: calculateMomentum(candles, 60),
      }])),
    };
    this.marketSnapshot = { markets, ttlMs, activePolling: ttlMs === ACTIVE_TTL_MS };
    this.marketUpdatedAt = this.now();
    return this.marketSnapshot;
  }

  /** Refreshes FRED without replacing good cached series with partial or empty results. */
  async refreshFredSnapshot({ force = false } = {}) {
    if (this.fredRefreshPromise) return this.fredRefreshPromise;
    const now = this.now();
    const fresh = Object.keys(FRED_SERIES).every(key =>
      this.fredSeriesUpdatedAt[key] != null && now - this.fredSeriesUpdatedAt[key] < FRED_TTL_MS);
    if (!force && (fresh || (this.fredAttemptAt != null && now - this.fredAttemptAt < ERROR_COOLDOWN_MS))) {
      return this.fredSnapshot;
    }
    this.fredAttemptAt = now;
    this.fredRefreshPromise = this.track('FRED', async () => {
      const values = await this.getMacroService().getKeyMacroIndicators({ daysBack: 730, limit: 1000 });
      const latest = Object.fromEntries(Object.keys(FRED_SERIES).flatMap(key => {
        const row = values?.[key]?.at(-1);
        return row?.date && Number.isFinite(row.value) ? [[key, row]] : [];
      }));
      if (!Object.keys(latest).length) throw new Error('FRED: NO_OBSERVATIONS');
      return latest;
    }, { ttlMs: FRED_TTL_MS, count: result => Object.keys(result).length }).then(latest => {
      const updatedAt = this.now();
      this.fredSnapshot = { ...this.fredSnapshot, ...latest };
      for (const key of Object.keys(latest)) this.fredSeriesUpdatedAt[key] = updatedAt;
      this.fredUpdatedAt = updatedAt;
      if (Object.keys(latest).length < Object.keys(FRED_SERIES).length) {
        this.sourceStatus.FRED.status = 'partial';
        this.sourceStatus.FRED.message = 'Some FRED series are missing; retained cached series';
        this.log('FRED', 'partial', { records: Object.keys(latest).length });
      }
      return this.fredSnapshot;
    }).finally(() => { this.fredRefreshPromise = null; });
    return this.fredRefreshPromise;
  }

  /** Lightweight input for signals: no historical research, Yahoo, or CCXT calls. */
  async getSignalMacroSnapshot() {
    await Promise.allSettled([this.initialize(), this.refreshFredSnapshot()]);
    return {
      generatedAt: new Date(this.now()).toISOString(),
      calendar: this.calendar, calendarFetchedAt: this.calendarFetchedAt,
      fred: this.fredSnapshot, fredSeriesUpdatedAt: { ...this.fredSeriesUpdatedAt },
      calendarHealth: this.sourceStatus.Finnhub?.status ?? 'unknown',
      fredHealth: this.sourceStatus.FRED?.status ?? 'unknown',
      calendarTtlMs: CALENDAR_TTL_MS,
      fredTtlMs: FRED_TTL_MS,
    };
  }

  /** Retrieves three recent comparable FRED observation dates and surrounding market windows. */
  async refreshHistoricalComparison(event, { force = false } = {}) {
    const eventKey = `${event.event}|${event.date}`;
    if (!force && this.historicalEventKey === eventKey && this.historical) return this.historical;
    const seriesId = getFredSeriesForEvent(event.event);
    const releaseDates = await this.track('FRED', () => this.getMacroService().getFredReleaseDates(seriesId, { daysBack: 730, limit: 1000 }), {
      count: rows => rows.length,
    });
    const eventTime = Date.parse(event.date);
    const releaseClock = RELEASE_TIMES_ET[seriesId] || '08:30';
    const releaseInstants = releaseDates
      .map(release => ({ ...release, releaseTime: releaseClock, timestamp: easternReleaseTimestamp(release.date, releaseClock) }))
      .filter(release => Number.isFinite(release.timestamp) && release.timestamp < eventTime)
      .slice(-HISTORICAL_RELEASES_LIMIT);
    const releaseCases = [];
    let failedCases = 0;
    for (const release of releaseInstants) {
      const releaseTimestamp = release.timestamp;
      const startTime = releaseTimestamp - 60 * MINUTE_MS;
      const endTime = releaseTimestamp + 60 * MINUTE_MS;
      const results = await Promise.allSettled([
        this.track('CCXT', () => this.getBybitService().getHistoricalCandles('BTCUSDT', '1h', { startTime, endTime, limit: 100 }), { count: rows => rows.length }),
        this.track('Yahoo Finance', () => this.getMacroService().getIntradayCandles(MARKET_SYMBOLS.wti, '1h', { startTime, endTime, limit: 100 }), { count: rows => rows.length }),
        this.track('Yahoo Finance', () => this.getMacroService().getIntradayCandles(MARKET_SYMBOLS.gold, '1h', { startTime, endTime, limit: 100 }), { count: rows => rows.length }),
      ]);
      const btc = results[0].status === 'fulfilled' ? results[0].value : null;
      const wti = results[1].status === 'fulfilled' ? results[1].value : null;
      const gold = results[2].status === 'fulfilled' ? results[2].value : null;
      if (btc && wti && gold) {
        releaseCases.push({
          releaseTimestamp,
          isoDate: new Date(releaseTimestamp).toISOString(),
          markets: { btc: calculateReleaseProfile(btc, releaseTimestamp), wti: calculateReleaseProfile(wti, releaseTimestamp), gold: calculateReleaseProfile(gold, releaseTimestamp) },
        });
      } else {
        failedCases += 1;
        this.log('Historical check', 'partial', {
          records: Number(Boolean(btc)) + Number(Boolean(wti)) + Number(Boolean(gold)),
          message: `release ${release.date}: BTC ${btc ? 'ok' : 'failed'}, WTI ${wti ? 'ok' : 'failed'}, Gold ${gold ? 'ok' : 'failed'}`,
        });
      }
    }
    this.historical = { event: { name: event.event, date: event.date, seriesId }, releaseCases, summary: summarizeHistoricalCases(releaseCases) };
    this.historicalEventKey = eventKey;
    this.log('Historical check', failedCases && !releaseCases.length ? 'error' : failedCases ? 'partial' : 'ok', {
      records: releaseCases.length,
      message: `${failedCases} failed release windows; ${releaseInstants.length} actual FRED release dates checked`,
    });
    return this.historical;
  }

  /** Returns a self-contained session snapshot for observability UI consumers. */
  async getSnapshot({ force = false, forceHistorical = false } = {}) {
    try {
      await this.initialize({ force });
    } catch {
      // Calendar failures are surfaced in sourceStatus and logs; quote cache can still refresh.
    }
    const ttlMs = this.getMarketTtlMs();
    if (force || !this.marketSnapshot || this.now() - this.marketUpdatedAt >= ttlMs) {
      try { await this.refreshMarketSnapshot(); } catch { /* status is recorded by track */ }
    }
    try { await this.refreshFredSnapshot({ force }); } catch { /* status is recorded by track */ }
    const upcoming = getNearestUpcomingEvent(this.calendar, this.now());
    if (upcoming && (forceHistorical || this.historicalEventKey !== `${upcoming.event}|${upcoming.date}`)) {
      try { await this.refreshHistoricalComparison(upcoming, { force: forceHistorical }); } catch { /* status is recorded by track */ }
    }
    const currentHistory = upcoming && this.historicalEventKey === `${upcoming.event}|${upcoming.date}` ? this.historical : null;
    const comparison = compareCurrentToHistory(this.marketSnapshot?.markets, currentHistory);
    return {
      generatedAt: new Date(this.now()).toISOString(),
      calendar: this.calendar,
      calendarFetchedAt: this.calendarFetchedAt ? new Date(this.calendarFetchedAt).toISOString() : null,
      market: this.marketSnapshot,
      marketUpdatedAt: this.marketUpdatedAt ? new Date(this.marketUpdatedAt).toISOString() : null,
      fred: this.fredSnapshot,
      fredUpdatedAt: this.fredUpdatedAt ? new Date(this.fredUpdatedAt).toISOString() : null,
      historical: currentHistory,
      calendarSource: this.calendarSource,
      comparison,
      sourceStatus: this.sourceStatus,
      logs: this.logs.slice(-7),
    };
  }
}

export const macroSessionManager = new MacroSessionManager();
