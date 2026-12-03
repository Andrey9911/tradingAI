import YahooFinance from 'yahoo-finance2';

export const FRED_SERIES = Object.freeze({
  fedFundsRate: 'DFF',
  cpi: 'CPIAUCSL',
  fedBalanceSheet: 'WALCL',
  treasurySpread10y2y: 'T10Y2Y',
  unemploymentRate: 'UNRATE',
  wtiSpot: 'DCOILWTICO',
});

export const MARKET_SYMBOLS = Object.freeze({
  wti: 'CL=F',
  brent: 'BZ=F',
  gold: 'GC=F',
  sp500: '^GSPC',
});

const ALLOWED_INTERVALS = new Set(['5m', '15m', '1h']);
const CRYPTO_MACRO_KEYWORDS = /CPI|FOMC|FED INTEREST RATE|INTEREST RATE|NON[- ]FARM PAYROLLS|PPI|GDP|UNEMPLOYMENT/i;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Removes FRED missing observations and returns numeric chronological values. */
export function normalizeFredObservations(observations = []) {
  return observations
    .filter(row => row?.value != null && row.value !== '.')
    .map(row => ({ date: row.date, value: Number(row.value) }))
    .filter(row => row.date && Number.isFinite(row.value));
}

/** Normalizes Yahoo chart records into a stable candle DTO. */
export function normalizeYahooCandles(candles = []) {
  return candles
    .map(row => {
      const timestamp = row.date instanceof Date ? row.date.getTime() : Number(row.timestamp ?? row.date);
      return {
        timestamp,
        isoDate: new Date(timestamp).toISOString(),
        open: Number(row.open),
        high: Number(row.high),
        low: Number(row.low),
        close: Number(row.close),
        volume: Number(row.volume ?? 0),
      };
    })
    .filter(candle => Number.isFinite(candle.timestamp)
      && Number.isFinite(candle.open)
      && Number.isFinite(candle.high)
      && Number.isFinite(candle.low)
      && Number.isFinite(candle.close)
      && Number.isFinite(candle.volume))
    .sort((left, right) => left.timestamp - right.timestamp);
}

/** Calculates hourly price velocity and cumulative candle returns for a lookback window. */
export function calculateMomentum(candles, windowMinutes) {
  const normalized = normalizeYahooCandles(candles);
  const windowMs = Number(windowMinutes) * 60 * 1000;
  if (!Number.isFinite(windowMs) || windowMs <= 0 || normalized.length < 2) {
    return { velocityPctPerHour: null, cumulativeReturnPct: 0, direction: 'flat', candlesUsed: 0 };
  }
  const last = normalized.at(-1);
  const window = normalized.filter(candle => candle.timestamp >= last.timestamp - windowMs);
  if (window.length < 2 || window[0].close === 0) {
    return { velocityPctPerHour: null, cumulativeReturnPct: 0, direction: 'flat', candlesUsed: window.length };
  }
  const first = window[0];
  const elapsedHours = (last.timestamp - first.timestamp) / (60 * 60 * 1000);
  const velocityPctPerHour = elapsedHours > 0
    ? (((last.close - first.close) / first.close) * 100) / elapsedHours
    : null;
  const cumulativeReturnPct = window.slice(1).reduce((sum, candle, index) => {
    const previous = window[index].close;
    return previous !== 0 ? sum + ((candle.close - previous) / previous) * 100 : sum;
  }, 0);
  const direction = cumulativeReturnPct > 0 ? 'up' : cumulativeReturnPct < 0 ? 'down' : 'flat';
  return { velocityPctPerHour, cumulativeReturnPct, direction, candlesUsed: window.length };
}

function resolveFredPeriod(period = {}) {
  const now = new Date();
  const endDate = period.endDate || now.toISOString().slice(0, 10);
  const startDate = period.startDate || (Number.isFinite(Number(period.daysBack))
    ? new Date(now.getTime() - Number(period.daysBack) * DAY_MS).toISOString().slice(0, 10)
    : null);
  if (!startDate) throw new TypeError('period must include startDate/endDate or daysBack');
  return { startDate, endDate, limit: Number.isFinite(Number(period.limit)) ? Number(period.limit) : null };
}

function isCryptoRelevantMacroEvent(event) {
  const country = String(event.country || event.currency || '').toUpperCase();
  const title = String(event.event || event.title || event.name || '');
  const impact = String(event.impact || '').toLowerCase();
  return (country === 'US' || country === 'USD' || country === 'UNITED STATES')
    && (impact === 'high' || impact === '3')
    && CRYPTO_MACRO_KEYWORDS.test(title);
}

/** Dedicated provider layer for macro, commodity, index, and calendar data. */
export class MacroService {
  constructor({ fetchImpl = globalThis.fetch, yahooClient, fredApiKey, finnhubApiKey } = {}) {
    this.fetch = fetchImpl;
    this.yahoo = yahooClient || new YahooFinance({ queue: { concurrency: 2, interval: 250 } });
    this.fredApiKey = fredApiKey ?? process.env.FRED_API_KEY; // [SECURE_VARIABLE]
    this.finnhubApiKey = finnhubApiKey ?? process.env.FINNHUB_API_KEY; // [SECURE_VARIABLE]
  }

  /** Fetches one FRED series for an explicit date period and removes missing dots. */
  async getFredSeries(seriesId, period = {}) {
    if (!seriesId) throw new TypeError('seriesId is required');
    if (!this.fredApiKey) throw new Error('FRED_API_KEY is required');
    const { startDate, endDate, limit } = resolveFredPeriod(period);
    const params = new URLSearchParams({
      series_id: seriesId,
      api_key: this.fredApiKey,
      file_type: 'json',
      observation_start: startDate,
      observation_end: endDate,
      ...(limit ? { limit: String(limit) } : {}),
    });
    const response = await this.fetch(`https://api.stlouisfed.org/fred/series/observations?${params}`);
    if (!response.ok) throw new Error(`FRED request failed: ${response.status}`);
    const payload = await response.json();
    return normalizeFredObservations(payload.observations);
  }

  /** Fetches actual publication dates for the FRED release associated with a series. */
  async getFredReleaseDates(seriesId, period = {}) {
    if (!seriesId) throw new TypeError('seriesId is required');
    if (!this.fredApiKey) throw new Error('FRED_API_KEY is required');
    const { startDate, endDate, limit } = resolveFredPeriod(period);
    const seriesParams = new URLSearchParams({ series_id: seriesId, api_key: this.fredApiKey, file_type: 'json' });
    const seriesResponse = await this.fetch(`https://api.stlouisfed.org/fred/series/release?${seriesParams}`);
    if (!seriesResponse.ok) throw new Error(`FRED series metadata request failed: ${seriesResponse.status}`);
    const seriesPayload = await seriesResponse.json();
    const releaseId = seriesPayload.releases?.[0]?.id;
    if (!releaseId) throw new Error(`FRED release metadata is missing for ${seriesId}`);
    const releaseParams = new URLSearchParams({
      release_id: String(releaseId),
      api_key: this.fredApiKey,
      file_type: 'json',
      include_release_dates_with_no_data: 'true',
      sort_order: 'desc',
      limit: String(limit || 1000),
    });
    const releaseResponse = await this.fetch(`https://api.stlouisfed.org/fred/releases/dates?${releaseParams}`);
    if (!releaseResponse.ok) throw new Error(`FRED release dates request failed: ${releaseResponse.status}`);
    const releasePayload = await releaseResponse.json();
    return (releasePayload.release_dates || [])
      .map(row => ({ date: row.date, releaseId: row.release_id, releaseName: row.release_name }))
      .filter(row => /^\d{4}-\d{2}-\d{2}$/.test(row.date || '') && row.date >= startDate && row.date <= endDate)
      .sort((left, right) => left.date.localeCompare(right.date));
  }

  /** Batch-fetches all configured macro series for the same explicit period. */
  async getKeyMacroIndicators(period = {}) {
    const settled = await Promise.allSettled(Object.entries(FRED_SERIES).map(async ([key, seriesId]) => [
      key,
      await this.getFredSeries(seriesId, period),
    ]));
    return Object.fromEntries(settled.flatMap(result => result.status === 'fulfilled' ? [result.value] : []));
  }

  /** Fetches short-interval commodity or index candles from Yahoo Finance. */
  async getIntradayCandles(symbol, interval = '1h', period = {}) {
    if (!ALLOWED_INTERVALS.has(interval)) throw new RangeError('interval must be one of 5m, 15m, 1h');
    const now = new Date();
    const period2 = period.endTime ? new Date(period.endTime) : now;
    const defaultDays = interval === '1h' ? 30 : 7;
    const period1 = period.startTime
      ? new Date(period.startTime)
      : new Date(period2.getTime() - (Number(period.daysBack) || defaultDays) * DAY_MS);
    try {
      const rows = await this.yahoo.chart(symbol, { period1, period2, interval, return: 'array' });
      const candles = normalizeYahooCandles(rows);
      const limit = Number.isFinite(Number(period.limit)) ? Math.max(1, Math.floor(Number(period.limit))) : null;
      return limit ? candles.slice(-limit) : candles;
    } catch (error) {
      throw new Error(`Yahoo Finance chart request failed for ${symbol}: ${error.message}`);
    }
  }

  /** Fetches intraday candles for the predefined commodity and index market set. */
  async getKeyMarketCandles(interval = '1h', period = {}) {
    const settled = await Promise.allSettled(Object.entries(MARKET_SYMBOLS).map(async ([key, symbol]) => [
      key,
      await this.getIntradayCandles(symbol, interval, period),
    ]));
    return Object.fromEntries(settled.flatMap(result => result.status === 'fulfilled' ? [result.value] : []));
  }

  /** Retrieves and filters the upcoming US high-impact events relevant to crypto. */
  async getUpcomingCryptoMacroCalendar(daysAhead = 7) {
    const days = Math.max(1, Math.floor(Number(daysAhead) || 7));
    const from = new Date();
    const to = new Date(from.getTime() + days * DAY_MS);
    let events;
    if (this.finnhubApiKey) {
      const params = new URLSearchParams({
        from: from.toISOString().slice(0, 10),
        to: to.toISOString().slice(0, 10),
        token: this.finnhubApiKey,
      });
      const response = await this.fetch(`https://finnhub.io/api/v1/calendar/economic?${params}`);
      if (response.ok) {
        const payload = await response.json();
        events = payload.economicCalendar || payload.data || [];
      }
    }
    if (!events) {
      const response = await this.fetch('https://nfs.faireconomy.media/ff_calendar_thisweek.json');
      if (!response.ok) throw new Error(`Macro calendar request failed: ${response.status}`);
      events = await response.json();
    }
    return events
      .filter(isCryptoRelevantMacroEvent)
      .map(event => ({
        date: event.date || event.time || null,
        event: event.event || event.title || event.name,
        country: event.country || event.currency,
        impact: event.impact,
        actual: event.actual ?? null,
        estimate: event.estimate ?? event.forecast ?? null,
        previous: event.previous ?? null,
      }))
      .sort((left, right) => String(left.date).localeCompare(String(right.date)));
  }
}

export const macroService = new MacroService();
