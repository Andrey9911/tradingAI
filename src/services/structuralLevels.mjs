const DAY = 86_400_000;
const WEEK = 7 * DAY;
const MONDAY = 4 * DAY; // 1970-01-05 UTC
const median = values => {
  const xs = [...values].sort((a, b) => a - b);
  const i = xs.length >>> 1;
  return xs.length % 2 ? xs[i] : (xs[i - 1] + xs[i]) / 2;
};
const compact = n => Number(n.toPrecision(10));
const overlaps = (a, b) => a.low <= b.high && a.high >= b.low;

function closedCandles(rows, duration, asOf, seconds) {
  const counts = new Map();
  for (const row of rows ?? []) {
    if (!Array.isArray(row)) continue;
    const [timestamp, o, h, l, c, volume] = row.map(Number);
    const t = timestamp * (seconds ? 1000 : 1);
    if (!Number.isSafeInteger(t) || t <= 0 || t + duration > asOf) continue;
    if (counts.has(t)) { counts.set(t, null); continue; }
    if (![o, h, l, c].every(x => Number.isFinite(x) && x > 0)
       || l > Math.min(o, c) || h < Math.max(o, c)) { counts.set(t, null); continue; }
    counts.set(t, { t, o, h, l, c, volume });
  }
  return [...counts.values()].filter(Boolean).sort((a, b) => a.t - b.t);
}

/** Gecko daily timestamps are Unix seconds. Reject incomplete or non-contiguous calendar weeks. */
export function calendarWeeksFromDaily(rows, asOf = Date.now()) {
  const groups = new Map();
  for (const row of closedCandles(rows, DAY, asOf, true)) {
    if (row.t % DAY !== 0 || !Number.isFinite(row.volume) || row.volume < 0) continue;
    const monday = Math.floor((row.t - MONDAY) / WEEK) * WEEK + MONDAY;
    groups.set(monday, [...(groups.get(monday) ?? []), row]);
  }
  return [...groups].flatMap(([start, group]) => {
    if (start + WEEK > asOf || group.length !== 7 || group.some((b, i) => b.t !== start + i * DAY)) return [];
    return [[start / 1000, group[0].o, Math.max(...group.map(b => b.h)),
      Math.min(...group.map(b => b.l)), group[6].c, group.reduce((a, b) => a + b.volume, 0)]];
  });
}

function atr14(rows) {
  if (rows.length < 15) return null;
  let n = 0;
  return rows.slice(1).reduce((value, b, i) => {
    const previous = rows[i].c;
    const tr = Math.max(b.h - b.l, Math.abs(b.h - previous), Math.abs(b.l - previous));
    return ++n <= 14 ? value + tr / 14 : (13 * value + tr) / 14;
  }, 0);
}

function candidates(rows, duration, atr, price, side) {
  const up = side === 'resistance', key = up ? 'h' : 'l';
  const pivots = [];
  for (let i = 2; i + 2 < rows.length; i++) {
    const b = rows[i], center = b[key];
    if (![-2, -1, 1, 2].every(d => rows[i + d].t === b.t + d * duration
      && (up ? center > rows[i + d][key] : center < rows[i + d][key]))) continue;
    const reaction = up ? center - Math.min(rows[i + 1].l, rows[i + 2].l)
      : Math.max(rows[i + 1].h, rows[i + 2].h) - center;
    pivots.push({ p: center, t: b.t, reaction: reaction / atr });
  }
  pivots.sort((a, b) => a.p - b.p || a.t - b.t);
  const result = [];
  for (let first = 0; first < pivots.length; first++) {
    let last = first;
    while (last + 1 < pivots.length && pivots[last + 1].p - pivots[first].p <= 0.25 * atr) last++;
    const members = pivots.slice(first, last + 1).sort((a, b) => a.t - b.t);
    const touches = [];
    for (const point of members) {
      if (!touches.length || point.t - touches.at(-1).t >= 3 * duration) touches.push(point);
    }
    const low = compact(pivots[first].p - 0.15 * atr), high = compact(pivots[last].p + 0.15 * atr);
    if (low <= 0 || (up ? low <= price : high >= price)) continue;
    const reactionATR = compact(median(touches.map(x => x.reaction)));
    result.push({ low, high, touches: touches.length, reactionATR,
      distanceATR: compact((up ? low - price : price - high) / atr),
      lastTouch: new Date(touches.at(-1).t).toISOString().slice(0, 10),
      quality: touches.length >= 2 ? 'cluster' : 'single_swing',
    });
  }
  return result;
}

/** Structural, report-only zones. Thresholds are heuristics, not trading rules. */
export function calculateStructuralZones(rows, timeframe, { asOf = Date.now(), seconds = false } = {}) {
  if (!['1d', '1w'].includes(timeframe)) throw new TypeError('Structural timeframe must be 1d or 1w');
  const duration = timeframe === '1d' ? DAY : WEEK;
  const bars = closedCandles(rows, duration, asOf, seconds).slice(timeframe === '1d' ? -180 : -104);
  const last = bars.at(-1);
  const unconstrained = { timeframe, candles: bars.length, status: 'insufficient_data' };
  if (!last || asOf - (last.t + duration) >= duration) return unconstrained;
  // Estimate recent ATR only where the tail is contiguous; do not bridge holes.
  let i = bars.length - 1;
  while (i > 0 && bars[i].t - bars[i - 1].t === duration) i--;
  const a = atr14(bars.slice(i));
  if (!(a > 0)) return unconstrained;
  return { timeframe, candles: bars.length, status: 'ok', referenceClose: last.c,
    asOf: new Date(last.t + duration).toISOString(),
    support: candidates(bars, duration, a, last.c, 'support'),
    resistance: candidates(bars, duration, a, last.c, 'resistance'),
  };
}

export function makeStructuralLevelMap({ source, referencePrice, daily, weekly }) {
  const frames = { '1d': daily, '1w': weekly };
  const out = { source, timeframes: {} };
  const p = Number(referencePrice);
  for (const [timeframe, x] of Object.entries(frames)) {
    if (!x || x.status !== 'ok') { out.timeframes[timeframe] = { status: 'insufficient_data' }; continue; }
    const price = Number.isFinite(p) && p > 0 ? p : x.referenceClose;
    const y = { status: x.status, asOf: x.asOf, candles: x.candles };
    for (const side of ['support', 'resistance']) {
      const validSide = z => side === 'support' ? z.high < price : z.low > price;
      const other = frames[timeframe === '1d' ? '1w' : '1d']?.[side] ?? [];
      const pool = x[side].filter(validSide).map(z => {
        const agree = other.some(o => o.quality === 'cluster' && validSide(o) && overlaps(z, o));
        return { ...z, agree, distancePct: compact(100 * Math.abs(price - (side === 'support' ? z.high : z.low)) / price) };
      });
      const nearest = [...pool].sort((a, b) => a.distancePct - b.distancePct || b.touches - a.touches)[0];
      const ranked = pool.filter(z => z !== nearest && !overlaps(z, nearest ?? z))
        .sort((a, b) => b.touches - a.touches || Number(b.agree) - Number(a.agree)
          || b.reactionATR - a.reactionATR || a.distancePct - b.distancePct);
      y[side] = [nearest && { ...nearest, role: 'nearest' },
        ranked[0] && { ...ranked[0], role: 'structural' }].filter(Boolean)
        .map(({ low, high, touches, reactionATR, lastTouch, quality, agree, role, distancePct }) =>
          ({ low, high, touches, reactionATR, lastTouch, quality, agree, role, distancePct }));
    }
    out.timeframes[timeframe] = y;
  }
  return out;
}

export function formatStructuralLevelMap(map) {
  const fmt = n => new Intl.NumberFormat('en-US', { maximumSignificantDigits: 9, useGrouping: false }).format(n);
  const lines = [`🗺 <b>Старшие зоны · ${map.source === 'Bybit spot' ? 'Bybit spot' : 'GeckoTerminal'}</b>`];
  for (const [tf, frame] of Object.entries(map.timeframes)) {
    lines.push(`<b>${tf.toUpperCase()}</b>`);
    if (frame.status !== 'ok') { lines.push('Недостаточно закрытых свечей.'); continue; }
    for (const [side, label] of [['support','Поддержка'], ['resistance','Сопротивление']]) {
      if (!frame[side].length) { lines.push(`${label}: нет подтверждённых зон`); continue; }
      for (const z of frame[side]) {
        const role = z.role === 'nearest' ? 'ближняя' : 'структурная';
        const evidence = z.quality === 'cluster' ? `касаний: ${z.touches}` : 'одиночный экстремум';
        lines.push(`${label} (${role}): <code>${fmt(z.low)}–${fmt(z.high)}</code> · ${evidence}${z.agree ? ' · совпадение ТФ' : ''}`);
      }
    }
  }
  return lines.join('\n');
}

/** Keep the DEX pool and Bybit price scales separate, even on identical tickers. */
export function buildSignalStructuralContext({ dexSelected, tokenData, dex, bybitPrice, daily, weekly }) {
  return makeStructuralLevelMap(dexSelected
    ? { source: 'GeckoTerminal', referencePrice: tokenData?.price,
      daily: dex?.structuralZones?.['1d'], weekly: dex?.structuralZones?.['1w'] }
    : { source: 'Bybit spot', referencePrice: bybitPrice, daily, weekly });
}
