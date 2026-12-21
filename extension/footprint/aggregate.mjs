const WINDOWS = [1,3,5,15,30,60,120,240,360,720,1440];
export const validSpec = (symbol, intervalMin) => typeof symbol==='string' && /^[A-Z0-9]{2,20}USDT$/.test(symbol) && WINDOWS.includes(intervalMin);
export function createFootprint(symbol,intervalMin,startedAt) {
  if(!validSpec(symbol,intervalMin) || !Number.isSafeInteger(startedAt)) throw new RangeError('Требуется USDT perpetual и поддерживаемый таймфрейм.');
  const ms=intervalMin*60000;
  let start=-1, first, last, high, low, limited=false;
  const prices=new Map(), ids=new Set();
  return {
    add(t) {
      if(t?.s!==symbol || typeof t.i!=='string' || !t.i || !['Buy','Sell'].includes(t.S) ||
          !Number.isSafeInteger(t.T) || t.T<startedAt-2000 || t.T>Date.now()+5000) return;
      const price=Number(t.p), size=Number(t.v);
      if(!Number.isFinite(price)||price<=0||!Number.isFinite(size)||size<=0) return;
      const bucket=Math.floor(t.T/ms)*ms;
      if(bucket<start) return;
      if(bucket>start){ start=bucket; prices.clear(); ids.clear(); first=last=null; high=-Infinity; low=Infinity; limited=false; }
      if(ids.has(t.i)) return;
      if(ids.size>=150000 || (!prices.has(price)&&prices.size>=2000)){limited=true;return;}
      ids.add(t.i);
      if(!first||t.T<first.t) first={t:t.T,price};
      if(!last||t.T>=last.t) last={t:t.T,price};
      high=Math.max(high,price);low=Math.min(low,price);
      const level=prices.get(price)??{price,buy:0,sell:0};
      level[t.S==='Buy'?'buy':'sell']+=size;
      prices.set(price,level);
    },
    snapshot(connected=true) {
      if(!prices.size)return null;
      return {source:'BYBIT_LINEAR', symbol, intervalMin,startMs:start,updatedMs:last.t,
        coverage:startedAt>start||limited||!connected?'PARTIAL':'OBSERVED',
        open:first.price, high, low, close:last.price,
        rows:[...prices.values()].map(({price,buy,sell})=>({price,buy,sell,delta:buy-sell}))
          .sort((a,b)=>b.price-a.price)};
    },
  };
}
