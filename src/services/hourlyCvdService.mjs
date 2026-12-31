/** Hourly CVD = sum(taker-buy base volume - taker-sell base volume) in one
 * completed UTC H1 candle. Never extrapolate a recent-trades page or use
 * candle direction as signed volume. All values are public market data. */
export const HOUR_MS = 3600000;
const CATEGORIES = ['spot', 'linear'];
// Explicit identity mapping only. No ticker aliases, 1000x contracts, DEX
// contracts, or ambiguous stock/memecoin symbols are used as cross-venue proxies.
const REFERENCE_ASSETS = new Set(['BTC','ETH','SOL','XRP','ADA','DOGE','AVAX','DOT','LINK','LTC','BCH','TRX','SUI','APT','NEAR','ATOM','XLM','ETC','FIL','HBAR','ICP']);
const SPOT_URL = 'https://api.binance.com/api/v3/klines';
const FUTURES_URL = 'https://fapi.binance.com/fapi/v1/klines';

export function lastClosedHour(now = Date.now()) {
  const endMs = Math.floor(now / HOUR_MS) * HOUR_MS;
  return { startMs: endMs - HOUR_MS, endMs };
}

const DECIMAL_SCALE = 24;
const UNIT = 10n ** BigInt(DECIMAL_SCALE);
function decimal(value) {
  // Parse exchange decimal strings without float-rounding away missing trades.
  if (typeof value !== 'string' || !/^\d{1,30}(?:\.\d{1,24})?$/.test(value)) return null;
  const [whole, fraction = ''] = value.split('.');
  return BigInt(whole) * UNIT + BigInt(fraction.padEnd(DECIMAL_SCALE, '0'));
}
const compactNumber = n => Number.isFinite(n) ? Number(n.toPrecision(12)) : null;
const asNumber = n => compactNumber(Number(n) / Number(UNIT));
const priceChange = (open, close) => {
  const o = decimal(open), c = decimal(close);
  return o !== null && c !== null && o > 0n && c > 0n ? compactNumber((Number(c) / Number(o) - 1) * 100) : null;
};
function result(exchange, market, status, reason = null, values = {}) {
  return { exchange, market, status, ...(reason ? {reason} : {}),
    cvd: null, buy: null, sell: null, total: null, deltaRatio: null, priceChangePct: null, ...values };
}
function complete(exchange, market, buy, sell, candle, tradeCount) {
  const total = buy + sell, delta = buy - sell;
  return result(exchange, market, 'COMPLETE', null, { cvd: asNumber(delta), buy: asNumber(buy),
    sell: asNumber(sell), total: asNumber(total),
    deltaRatio: total > 0n ? compactNumber(Number(delta) / Number(total)) : null,
    priceChangePct: priceChange(candle.open, candle.close),
    ...(Number.isSafeInteger(tradeCount) && tradeCount >= 0 ? {tradeCount} : {}) });
}

export function matchesCvdInstrument(row, symbol, category) {
  const base = symbol.slice(0, -4);
  return !!row && row.symbol === symbol && row.baseCoin === base && row.quoteCoin === 'USDT'
    && row.status === 'Trading' && (category === 'spot' || row.contractType === 'LinearPerpetual');
}

/** Match a bounded recent-trades snapshot against the authoritative closed
 * candle's full base volume. A mismatch is missing data, not a directional signal. */
export function reconcileBybitHour({ symbol, category, window, candle, trades }) {
  const fail = reason => result('Bybit', category, 'UNAVAILABLE', reason);
  if (!candle || candle.startMs !== window.startMs || candle.endMs !== window.endMs) return fail('NO_CLOSED_CANDLE');
  const volume = decimal(candle.volume);
  if (volume === null || priceChange(candle.open, candle.close) === null) return fail('INVALID_CANDLE');
  if (!Array.isArray(trades)) return fail('TRADES_UNAVAILABLE');
  if (trades.length > (category === 'spot' ? 60 : 1000)) return fail('INVALID_TRADE_PAGE');
  const seen = new Map(); let buy=0n, sell=0n, count=0;
  for (const trade of trades) {
    const time = typeof trade?.time === 'string' && /^\d+$/.test(trade.time) ? Number(trade.time) : NaN;
    if (!Number.isSafeInteger(time) || time < 0 || trade.symbol !== symbol) return fail('INVALID_TRADE_PAGE');
    if (time < window.startMs || time >= window.endMs) continue;
    const size = decimal(trade.size), id = trade.execId;
    if (size === null || size <= 0n || typeof id !== 'string' || !id || !['Buy','Sell'].includes(trade.side)) return fail('INVALID_TRADE');
    const fingerprint = time + ':' + size + ':' + trade.side;
    if (seen.has(id)) {
      if (seen.get(id) !== fingerprint) return fail('CONFLICTING_TRADE_ID');
      continue;
    }
    seen.set(id, fingerprint); count++;
    if (trade.side === 'Buy') buy += size; else sell += size;
  }
  // Exact decimal reconciliation is deliberately conservative; differences from
  // exchange aggregation/filters are indistinguishable from missing trades.
  if (buy + sell !== volume) return fail('INCOMPLETE_TRADE_HISTORY');
  return complete('Bybit', category, buy, sell, candle, count);
}

/** Binance kline contains total base volume and taker-buy base volume.
 * Require exactly the requested closed UTC candle (not previous/partial hour). */
export function parseBinanceHour(rows, category, window) {
  const fail = reason => result('Binance', category, 'UNAVAILABLE', reason);
  if (!Array.isArray(rows) || rows.length !== 1) return fail('NO_CLOSED_CANDLE');
  const row = rows[0];
  if (!Array.isArray(row) || row.length !== 12 || row[0] !== window.startMs || row[6] !== window.endMs - 1)
    return fail('WRONG_CANDLE_WINDOW');
  const total = decimal(row[5]), buy = decimal(row[9]);
  if (total === null || buy === null || buy > total || priceChange(row[1],row[4]) === null ||
      !Number.isSafeInteger(row[8]) || row[8] < 0 || (total > 0n && row[8] === 0) || (total === 0n && row[8] > 0))
    return fail('INVALID_CANDLE');
  return complete('Binance', category, buy, total - buy, {open:row[1],close:row[4]}, row[8]);
}

function withTimeout(job, signal, ms = 5000) {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const merged = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  let timer, abort;
  const stop = new Promise((_, reject) => {
    abort = () => reject(merged.reason);
    merged.addEventListener('abort',abort,{once:true});
    timer = setTimeout(()=>controller.abort(new Error('CVD_TIMEOUT')),ms);
    timer.unref?.();
  });
  return Promise.race([Promise.resolve().then(()=>job(merged)),stop]).finally(()=>{
    clearTimeout(timer);merged.removeEventListener('abort',abort);
  });
}
async function loadBinance(symbol, category, window, fetchImpl, signal) {
  try {
    const url = new URL(category === 'spot' ? SPOT_URL : FUTURES_URL);
    url.search = new URLSearchParams({symbol, interval:'1h', startTime:String(window.startMs), endTime:String(window.endMs-1), limit:'1'}).toString();
    const rows = await withTimeout(async requestSignal=>{
      const response = await fetchImpl(url,{signal:requestSignal,headers:{accept:'application/json'},redirect:'error'});
      if (!response.ok) throw new Error('CVD_REFERENCE_HTTP');
      return response.json();
    },signal);
    return parseBinanceHour(rows,category,window);
  } catch {
    signal?.throwIfAborted();
    return result('Binance',category,'UNAVAILABLE','REFERENCE_REQUEST_FAILED');
  }
}

export function makeHourlyCvdService({fetchImpl=globalThis.fetch,now=Date.now,maxCache=128}={}) {
  if (!Number.isSafeInteger(maxCache) || maxCache < 1 || maxCache > 1000) throw new RangeError('CVD_CACHE_LIMIT');
  const cache = new Map(), pending = new Map();
  async function cachedReference(symbol, window, signal) {
    const key = symbol+':'+window.startMs;
    const cached = cache.get(key);
    if(cached && (cached.expiresAt===null || cached.expiresAt>now())) return cached.pair;
    if(cached) cache.delete(key);
    // Do not share cancellable consumer work. Unsigned public reference data
    // are identical across users; successful immutable closed bars may cache.
    const doLoad = async () => {
      const [spot,linear] = await Promise.all(CATEGORIES.map(c=>loadBinance(symbol,c,window,fetchImpl,signal)));
      const pair = {spot,linear};
      // Failed/partial pair gets a short negative cache to avoid hammering a rate-limited provider.
      while(cache.size>=maxCache)cache.delete(cache.keys().next().value);
      cache.set(key,{pair,expiresAt:spot.status==='COMPLETE' && linear.status==='COMPLETE'?null:now()+30000});
      return pair;
    };
    if(signal) return doLoad();
    if(pending.has(key)) return pending.get(key);
    if(pending.size>=maxCache) return {spot:result('Binance','spot','UNAVAILABLE','REFERENCE_BUSY'),linear:result('Binance','linear','UNAVAILABLE','REFERENCE_BUSY')};
    const job=doLoad().finally(()=>pending.delete(key));pending.set(key,job);return job;
  }
  return async function getHourlyCvd({bybit,symbol,analysisRoute,spotInstrument,linearInstrument,spotTrades,window=lastClosedHour(now()),
    signal,referenceEnabled=String(process.env.CVD_BINANCE_REFERENCE_ENABLED??'true').toLowerCase()!=='false'}={}) {
    signal?.throwIfAborted();
    const base = {window:'LAST_CLOSED_UTC_HOUR',startMs:window?.startMs??null,endMs:window?.endMs??null,volumeUnit:'BASE',definition:'taker buy minus taker sell; reset at hour start'};
    const unavailable = reason => ({...base,spot:result('Bybit','spot','UNAVAILABLE',reason),futures:result('Bybit','linear','UNAVAILABLE',reason),reference:null});
    if (analysisRoute!=='CEX_ONLY' || !/^[A-Z0-9]{2,20}USDT$/.test(symbol??'')) return unavailable('ASSET_IDENTITY_NOT_VERIFIED');
    if (!bybit || typeof bybit.getCvdHourCandle!=='function') return unavailable('SOURCE_UNAVAILABLE');
    const at=now();
    if (!Number.isSafeInteger(window?.startMs) || window.startMs<0 || window.startMs%HOUR_MS || window.endMs-window.startMs!==HOUR_MS || window.endMs>at || at-window.endMs>=HOUR_MS)
      return unavailable('STALE_OR_INVALID_WINDOW');
    const loadBybit = async (category,instrument) => {
      if (!matchesCvdInstrument(instrument,symbol,category)) return result('Bybit',category,'UNAVAILABLE','INSTRUMENT_NOT_VERIFIED');
      try {
        const [candle,trades]=await withTimeout(()=>Promise.all([
          bybit.getCvdHourCandle(symbol,category,window),
          category==='spot'&&spotTrades!==undefined ? Promise.resolve(spotTrades) : bybit.getRecentTrades(symbol,category,category==='spot'?60:1000)
        ]),signal);
        return reconcileBybitHour({symbol,category,window,candle,trades});
      } catch {
        signal?.throwIfAborted();
        return result('Bybit',category,'UNAVAILABLE','MARKET_REQUEST_FAILED');
      }
    };
    const [spot,futures]=await Promise.all([loadBybit('spot',spotInstrument),loadBybit('linear',linearInstrument)]);
    let reference=null;
    // Same exact asset on both Bybit markets, known cross-venue mapping, same
    // UTC boundaries. Reference is a separate pair, NEVER relabeled Bybit.
    if(referenceEnabled && (spot.status!=='COMPLETE'||futures.status!=='COMPLETE')
      && REFERENCE_ASSETS.has(symbol.slice(0,-4)) && matchesCvdInstrument(spotInstrument,symbol,'spot') && matchesCvdInstrument(linearInstrument,symbol,'linear')){
      const pair=await cachedReference(symbol,window,signal);
      reference={spot:pair.spot,futures:pair.linear};
    }
    signal?.throwIfAborted();
    return {...base,spot,futures,reference};
  };
}

export const getHourlyCvd = makeHourlyCvdService();
