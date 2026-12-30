import {DEFAULT_FLOW_CONFIG as defaults} from './config.mjs';
const number=x=>typeof x==='number'&&Number.isFinite(x);
const positive=x=>number(x)&&x>0;
const sorted=(map,side)=>[...map].sort((a,b)=>side==='bid'?b[0]-a[0]:a[0]-b[0]);
const validTime=x=>Number.isSafeInteger(x)&&x>=0;
const nextSecond=t=>Math.floor(t/1000)*1000+1000;

/** Normalize a published Bybit linear public message; never ingest private frames. */
export function normalizeBybitMessage(message,symbol,receivedAt) {
  if(!validTime(receivedAt))throw new RangeError('Bad receive time');
  if(message?.topic==='publicTrade.'+symbol&&Array.isArray(message.data)){
    return message.data.map(t=>{
      if(t.s!==symbol||!validTime(t.T)||!['Buy','Sell'].includes(t.S)||typeof t.i!=='string'||!t.i||!positive(Number(t.p))||!positive(Number(t.v)))throw new RangeError('Bad trade');
      return {type:'trade',symbol,exchange:'Bybit',market:'linear',time:t.T,receivedAt,id:t.i,side:t.S,price:Number(t.p),size:Number(t.v),special:t.BT===true||t.RPI===true};
    });
  }
  if(message?.topic==='orderbook.50.'+symbol){
    const d=message.data;
    if(!['snapshot','delta'].includes(message.type)||d?.s!==symbol||!validTime(message.cts)||!validTime(d.u)||!validTime(d.seq))throw new RangeError('Bad orderbook');
    const parse=levels=>{
      if(!Array.isArray(levels)||levels.length>1000)throw new RangeError('Bad levels');
      return levels.map(([p,q])=>{p=Number(p);q=Number(q);if(!positive(p)||!number(q)||q<0)throw new RangeError('Bad level');return [p,q];});
    };
    return [{type:message.type,symbol,exchange:'Bybit',market:'linear',time:message.cts,receivedAt,u:d.u,seq:d.seq,bids:parse(d.b),asks:parse(d.a)}];
  }
  return [];
}

/**
 * Produce immutable UTC one-second frames. Trades use T, book uses cts.
 * Buffer until event-time watermark; late/overflow/invalid data invalidate the
 * session, not zero-fill. Book snapshot replaces state; delta sizes are absolute.
 * An update ID jump alone is not a documented lost-message proof.
 */
export function createFlowCollector({symbol,startedAt,config={}}){
  const c={...defaults,...config};
  if(!/^[A-Z0-9]{2,20}USDT$/.test(symbol)||!validTime(startedAt))throw new RangeError('Invalid session');
  let cursor=nextSecond(startedAt), latestReceived=startedAt, bookTime=null, lastU=null,lastSeq=null;
  let bids=new Map(),asks=new Map(),pending=[],frames=[],seen=new Set(),serial=0,broken=false,reason=null;
  let anchor=null,cvd=0,hasClosed=false,needsResync=false;
  const book=()=>({bids:sorted(bids,'bid').slice(0,c.maxDepth),asks:sorted(asks,'ask').slice(0,c.maxDepth)});
  /** A disconnect, overflow or invalid chronology cannot be repaired by carrying a stale book forward. */
  function invalidate(why){if(broken)return;broken=true;reason=why;pending=[];bids.clear();asks.clear();bookTime=null;}
  /** Explicitly enqueue messages from the same venue/category/contract. */
  function ingest(events,receivedAt){
    if(broken)return false;
    if(!validTime(receivedAt)||receivedAt<latestReceived) {invalidate('RECEIVE_CLOCK');return false;}
    latestReceived=receivedAt;
    for(const e of events){
      if(e.symbol!==symbol||e.exchange!=='Bybit'||e.market!=='linear'||!validTime(e.time)||e.time>receivedAt+c.maxClockSkewMs||!['trade','snapshot','delta'].includes(e.type)){invalidate('SOURCE_OR_CLOCK');return false;}
      if(e.type==='trade'){
        if(seen.has(e.id))continue;
        if(seen.size>=c.maxTrades){invalidate('TRADE_LIMIT');return false;}
        seen.add(e.id);
      }
      if(e.time<(hasClosed?cursor:startedAt-c.maxClockSkewMs)){invalidate('LATE_EVENT');return false;}
      if(pending.length>=c.maxPending){invalidate('BUFFER_LIMIT');return false;}
      pending.push({...e,serial:serial++});
    }
    return true;
  }
  /** Invalidate only L2 on a sequence/shape fault; keep independently observed trades. */
  function bookFailure(){needsResync=true;bids.clear();asks.clear();bookTime=null;lastU=null;lastSeq=null;return false;}
  /** Apply book events; repeated snapshot invalidates book attribution for its frame. */
  function applyBook(e){
    if(e.type==='snapshot'){
      bids=new Map(e.bids.filter(x=>x[1]>0));asks=new Map(e.asks.filter(x=>x[1]>0));needsResync=false;
    }else{
      if(bookTime===null||e.u<=lastU||e.seq<lastSeq)return bookFailure();
      for(const [map,levels] of [[bids,e.bids],[asks,e.asks]])for(const [p,q] of levels){
        if(q===0)map.delete(p);else map.set(p,q);
      }
    }
    if(!bids.size||!asks.size||bids.size>c.maxDepth||asks.size>c.maxDepth||Math.max(...bids.keys())>=Math.min(...asks.keys()))return bookFailure();
    bookTime=e.time;lastU=e.u;lastSeq=e.seq;return true;
  }
  /** Advance only completed windows; receipt time is not an exchange event clock. */
  function advance(now,{connected=true}={}){
    if(!connected){invalidate('DISCONNECTED');return [];}
    if(broken)return [];
    if(!validTime(now)||now<latestReceived||now-latestReceived>c.maxGapMs){invalidate('STALE_STREAM');return [];}
    const watermark=now-c.reorderMs;
    pending.sort((a,b)=>a.time-b.time||a.serial-b.serial);
    const completed=[];let consumed=0;
    while(cursor+1000<=watermark){
      const start=cursor,end=start+1000;
      // Warmup: process events before the first full UTC second without pretending coverage.
      while(consumed<pending.length&&pending[consumed].time<start){
        const e=pending[consumed++];
        if(e.type!=='trade')applyBook(e);
        if(e.type==='trade'&&!e.special)anchor=e.price;
      }
      const previousBook=book(),previousBookTime=bookTime;
      const levels=new Map();let buy=0,sell=0,specialVolume=0,trades=0,open=null,high=null,low=null,close=null,reset=false,overflow=false;
      while(consumed<pending.length&&pending[consumed].time<end){
        const e=pending[consumed++];
        if(e.type!=='trade'){
          if(e.type==='snapshot')reset=true;
          if(!applyBook(e))reset=true;
          continue;
        }
        // Block and RPI executions are not visible ordinary L2 order flow.
        if(e.special){specialVolume+=e.size;continue;}
        if(!levels.has(e.price)&&levels.size>=c.maxPriceLevels){overflow=true;break;}
        const r=levels.get(e.price)??{price:e.price,buy:0,sell:0,buyCount:0,sellCount:0};
        const k=e.side==='Buy'?'buy':'sell';r[k]+=e.size;r[k+'Count']++;levels.set(e.price,r);
        if(k==='buy')buy+=e.size;else sell+=e.size;
        trades++;open??=e.price;close=e.price;high=high===null?e.price:Math.max(high,e.price);low=low===null?e.price:Math.min(low,e.price);
      }
      if(overflow){invalidate('PRICE_LEVEL_LIMIT');return completed;}
      const priceStart=anchor;anchor=close??anchor;
      cvd+=buy-sell;
      const coverage=previousBookTime!==null&&start-previousBookTime<=c.maxBookAgeMs&&bookTime!==null&&end-bookTime<=c.maxBookAgeMs&&!reset;
      const f={startMs:start,endMs:end,buy,sell,trades,specialVolume,delta:buy-sell,cvd,open,high,low,close,priceStart,priceEnd:anchor,
        levels:[...levels.values()].sort((a,b)=>a.price-b.price),bookStart:coverage?previousBook:null,bookEnd:coverage?book():null,bookCoverage:coverage?'OBSERVED':'INSUFFICIENT_DATA',
        quality:'OBSERVED'};
      frames.push(f);completed.push(f);if(frames.length>c.maxFrames)frames.shift();cursor=end;hasClosed=true;
    }
    pending.splice(0,consumed);return completed;
  }
  /** Snapshot is bounded; disconnection is explicit and not a zero-volume interval. */
  function state(){return {symbol,exchange:'Bybit',market:'linear',volumeUnit:'BASE',startedAt,status:broken?'INSUFFICIENT_DATA':'OBSERVING',reason,bookNeedsResync:needsResync,frames:[...frames]};}
  return {ingest,advance,invalidate,state};
}
