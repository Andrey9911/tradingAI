const HOUR = 3_600_000;
export const positive = value => {
  if (!['string','number'].includes(typeof value) || String(value).trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
};
const pct = (a,b) => positive(a) && positive(b) ? (a-b)/b*100 : null;
const median = values => {
  const s = [...values].sort((a,b) => a-b);
  return (s[9]+s[10])/2;
};
export function positionMarketContext(candles, oi, now = Date.now()) {
  const end = Math.floor(now/HOUR)*HOUR;
  const k = new Map(candles.map(c => [c.t,c]));
  const last = k.get(end-HOUR);
  if (!last || !positive(last.c) || !positive(last.o)) return null;
  const prev = Array.from({length:20}, (_,i) => k.get(end-(i+2)*HOUR));
  const valid = prev.every(c => c && [c.v,c.l,c.h].every(x => Number.isFinite(x) && x>=0) && c.l>0 && c.h>=c.l);
  const volumeMedian = valid ? median(prev.map(c=>c.v)) : null;
  const support = valid ? Math.min(...prev.map(c=>c.l)) : null;
  const resistance = valid ? Math.max(...prev.map(c=>c.h)) : null;
  const o = new Map(oi.map(x=>[Number(x.timestamp),positive(x.openInterest)]));
  return {
    end, price1h: pct(last.c,last.o), oi1h: pct(o.get(end),o.get(end-HOUR)),
    relativeVolume: volumeMedian > 0 && Number.isFinite(last.v) && last.v>=0 ? last.v/volumeMedian : null,
    support, resistance, close: last.c,
    breakout: valid && last.o >= support && last.c < support ? 'DOWN'
      : valid && last.o <= resistance && last.c > resistance ? 'UP' : null,
  };
}
export function evaluateOpenPosition(position, mark, fetchedAt, market, now = Date.now()) {
  const direction = position.side === 'LONG' ? 1 : position.side === 'SHORT' ? -1 : 0;
  const entry = positive(position.entry_price);
  mark = positive(mark);
  if (!direction || !entry || !mark || !Number.isFinite(fetchedAt) || fetchedAt>now || now-fetchedAt>120000) return {kind:'NO_DATA'};
  const adversePct = pct(mark,entry)*-direction;
  const percentOver = adversePct > 5 + 1e-9; // avoid rounding a nominal 5% quote across the threshold
  if (percentOver) return {kind:'ENTRY_WARNING', adversePct};
  if (!market || market.end!==Math.floor(now/HOUR)*HOUR) return {kind:'QUIET', adversePct};
  if (market.price1h*direction <= -2 && market.oi1h >= 3 && market.relativeVolume >= 1.5)
    return {kind:'EARLY_WARNING', adversePct};
  if (market.price1h*direction > 0 && market.relativeVolume >= 1.5 &&
      market.breakout === (direction===1?'UP':'DOWN') &&
      (direction===1 ? mark>market.resistance : mark<market.support))
    return {kind:'WATCH', adversePct};
  return {kind:'QUIET', adversePct};
}
