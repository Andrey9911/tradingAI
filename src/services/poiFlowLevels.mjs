import {atrWilder} from './indicatorService.mjs';
export const POI_TIMEFRAMES=Object.freeze([{name:'4H',interval:'240',ms:14400000},{name:'1D',interval:'D',ms:86400000},{name:'1W',interval:'W',ms:604800000}]);
const finitePositive=n=>Number.isFinite(n)&&n>0;
/** Only closed candles from the last contiguous run. Weekly starts are supplied by Bybit. */
export function closedCandles(rows,ms,now){
  const normalized=rows.filter(r=>Array.isArray(r)&&r.length>=5).map(r=>({t:Number(r[0]),o:Number(r[1]),h:Number(r[2]),l:Number(r[3]),c:Number(r[4])}))
    .filter(r=>Number.isSafeInteger(r.t)&&r.t>=0&&r.t+ms<=now&&[r.o,r.h,r.l,r.c].every(finitePositive)&&r.h>=Math.max(r.o,r.c,r.l)&&r.l<=Math.min(r.o,r.c));
  const map=new Map(),conflicts=new Set();
  for(const r of normalized){if(map.has(r.t)&&JSON.stringify(map.get(r.t))!==JSON.stringify(r))conflicts.add(r.t);map.set(r.t,r);}
  const sorted=[...map.values()].filter(r=>!conflicts.has(r.t)).sort((a,b)=>a.t-b.t);
  let start=0;
  for(let i=1;i<sorted.length;i++)if(sorted[i].t-sorted[i-1].t!==ms)start=i;
  const last=sorted.at(-1);
  // A stale final closed bar cannot establish fresh volatility/structure.
  return last&&now-last.t-ms<ms?sorted.slice(start):[];
}
/** Confirmed 2-left/2-right pivots, clustered by price; two separated touches.
 * Build each timeframe independently; do not filter away distant structural levels. */
export function findPoiZones(candles,{name,ms}){
  const atr=atrWilder(candles.map(x=>x.h),candles.map(x=>x.l),candles.map(x=>x.c));
  if(!finitePositive(atr))return {atr:null,zones:[]};
  const zones=[];
  for(const type of ['support','resistance']){
    const pivots=[];
    for(let i=2;i<candles.length-2;i++){
      const c=candles[i],key=type==='support'?'l':'h',near=candles.slice(i-2,i+3).filter((_,j)=>j!==2);
      if(near.every(x=>type==='support'?c[key]<x[key]:c[key]>x[key]))pivots.push({price:c[key],confirmedAt:candles[i+2].t+ms,t:c.t});
    }
    const clusters=[];
    for(const p of pivots.sort((a,b)=>a.price-b.price||a.t-b.t)){
      const group=clusters.at(-1);
      if(group&&p.price-group[0].price<=.25*atr)group.push(p);else clusters.push([p]);
    }
    for(const group of clusters){
      const ordered=group.slice().sort((a,b)=>a.t-b.t);
      const touches=[];for(const p of ordered)if(!touches.length||p.t-touches.at(-1).t>=4*ms)touches.push(p);
      if(touches.length<2)continue;
      const low=Math.max(Number.MIN_VALUE,group[0].price-.15*atr),high=group.at(-1).price+.15*atr;
      zones.push({id:name+':'+type+':'+touches[0].t,timeframe:name,timeframeMs:ms,type,low,high,touches:touches.length,confirmedAt:Math.max(...touches.map(x=>x.confirmedAt))});
    }
  }
  return {atr,zones};
}
/** Public Bybit linear snapshots, no private key. Always check retCode/symbol/time. */
export function createPoiMarketData({fetchImpl=fetch,now=Date.now,baseUrl='https://api.bybit.com',timeframes=POI_TIMEFRAMES,require4hAtr=true}={}){
  async function get(path,params){
    const res=await fetchImpl(baseUrl+path+'?'+new URLSearchParams({category:'linear',...params}),{signal:AbortSignal.timeout(8000)});
    if(!res.ok)throw new Error('Bybit HTTP '+res.status);
    const p=await res.json();
    if(p.retCode!==0||p.result?.category!=='linear'||!Array.isArray(p.result.list))throw new Error('Invalid Bybit linear response');
    if(!Number.isSafeInteger(p.time)||p.time>now()+5000||now()-p.time>90000)throw new Error('Stale Bybit response');
    return p;
  }
  return {
    async price(symbol){const p=await get('/v5/market/tickers',{symbol});const row=p.result.list.find(x=>x.symbol===symbol);const price=Number(row?.lastPrice);if(!finitePositive(price))throw new Error('Missing ticker');return {price,priceAt:p.time};},
    async levels(symbol){
      const results=await Promise.allSettled(timeframes.map(async tf=>{
        const p=await get('/v5/market/kline',{symbol,interval:tf.interval,limit:'200'});
        if(p.result.symbol!==symbol)throw new Error('Wrong symbol');
        const candles=closedCandles(p.result.list,tf.ms,Math.min(p.time,now()));
        return {...tf,...findPoiZones(candles,tf)};
      }));
      const levels=results.map((r,i)=>r.status==='fulfilled'?r.value:{...timeframes[i],atr:null,zones:[]});
      const atr=levels.find(x=>x.interval==='240')?.atr;
      if(require4hAtr&&!atr)throw new Error('No fresh 4H ATR');
      return {atr:atr??null,zones:levels.flatMap(x=>x.zones),coverage:levels.map(x=>({timeframe:x.name,available:!!x.atr,zones:x.zones.length}))};
    }
  };
}
