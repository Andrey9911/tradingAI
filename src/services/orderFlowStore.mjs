import {z} from 'zod';
import {mkdir,readFile,writeFile,rename,rm} from 'node:fs/promises';
import {resolve,dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {replayFrames} from '../../extension/footprint/orderFlow/analytics.mjs';
const ms=z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const finite=z.number().finite();
const nonnegative=finite.nonnegative(), positive=finite.positive(), count=z.number().int().nonnegative();
const side=z.array(z.tuple([positive,nonnegative])).max(50);
const book=z.object({asks:side,bids:side}).strict();
const level=z.object({price:positive,buy:nonnegative,sell:nonnegative,buyCount:count,sellCount:count}).strict();
const price=positive.nullable();
export const flowFrameSchema=z.object({
  startMs:ms,endMs:ms,buy:nonnegative,sell:nonnegative,trades:count,specialVolume:nonnegative,delta:finite,cvd:finite,
  open:price,high:price,low:price,close:price,priceStart:price,priceEnd:price,
  levels:z.array(level).max(256),bookStart:book.nullable(),bookEnd:book.nullable(),
  bookCoverage:z.enum(['OBSERVED','INSUFFICIENT_DATA']),quality:z.literal('OBSERVED')
}).strict().superRefine((f,c)=>{
  const equal=(a,b)=>Math.abs(a-b)<=1e-8*Math.max(1,Math.abs(a),Math.abs(b));
  const sum=k=>f.levels.reduce((n,x)=>n+x[k],0);
  const booksValid=[f.bookStart,f.bookEnd].filter(Boolean).every(b=>{
    const ask=b.asks.map(x=>x[0]),bid=b.bids.map(x=>x[0]);
    return ask.length>0&&bid.length>0&&new Set(ask).size===ask.length&&new Set(bid).size===bid.length&&Math.min(...ask)>Math.max(...bid)&&[...b.asks,...b.bids].every(x=>x[1]>0);
  });
  const expectedPrices=f.levels.map(l=>l.price);
  if(f.endMs-f.startMs!==1000||f.startMs%1000!==0||!equal(f.buy,sum('buy'))||!equal(f.sell,sum('sell'))||
      f.trades!==sum('buyCount')+sum('sellCount')||!equal(f.delta,f.buy-f.sell)||new Set(expectedPrices).size!==expectedPrices.length||
      !booksValid||(f.bookCoverage==='OBSERVED')!==Boolean(f.bookStart&&f.bookEnd)||
      (f.bookCoverage==='INSUFFICIENT_DATA'&&(f.bookStart!==null||f.bookEnd!==null))||
      (f.trades===0?[f.open,f.high,f.low,f.close].some(x=>x!==null):(!expectedPrices.length||[f.open,f.high,f.low,f.close].some(x=>x===null)||f.high!==Math.max(...expectedPrices)||f.low!==Math.min(...expectedPrices)||!expectedPrices.includes(f.open)||!expectedPrices.includes(f.close))))
    c.addIssue({code:'custom',message:'Inconsistent frame'});
});
const meta={symbol:z.string().regex(/^[A-Z0-9]{2,20}USDT$/),exchange:z.literal('Bybit'),market:z.literal('linear'),volumeUnit:z.literal('BASE'),startedAt:ms,status:z.enum(['OBSERVING','INSUFFICIENT_DATA']),reason:z.string().max(80).nullable()};
export const flowBatchSchema=z.object({...meta,frames:z.array(flowFrameSchema).max(60)}).strict();
const sessionSchema=z.object({...meta,frames:z.array(flowFrameSchema).max(900)}).strict();
const eventName=z.enum(['BUY_ABSORPTION','SELL_ABSORPTION','BUY_EXHAUSTION','SELL_EXHAUSTION','DOMINANCE_SHIFT_TO_SELL','DOMINANCE_SHIFT_TO_BUY','LOW_MARKET_ACTIVITY','BUY_PRESSURE_ACCELERATION','SELL_PRESSURE_ACCELERATION','LIQUIDITY_CONSUMPTION','LIQUIDITY_REMOVAL','LIQUIDITY_REFILL','PRICE_DELTA_DIVERGENCE','STACKED_IMBALANCE','UNKNOWN']);
export const flowEventSchema=z.object({
  event:eventName,primaryCause:eventName.nullable(),relatedEvents:z.array(eventName).max(10),status:z.enum(['FORMING','OBSERVED','INVALIDATED','INSUFFICIENT_DATA']),
  score:z.number().min(0).max(100),dataQualityScore:z.number().min(0).max(100),timestamp:ms,startMs:ms,
  priceZone:z.object({low:positive,high:positive}).strict().nullable(),
  metrics:z.object({windowSec:count.positive(),volumeUnit:z.literal('BASE'),buyVelocity:nonnegative,sellVelocity:nonnegative,deltaRatio:finite.min(-1).max(1).nullable(),impactBps:finite.nullable(),liquidityRefillEstimate:finite.optional(),matchedVolume:nonnegative.optional()}).strict(),
  evidence:z.array(z.string().max(200)).max(10),contradictions:z.array(z.string().max(200)).max(10),alternativeCauses:z.array(z.string().max(200)).max(10),limitations:z.array(z.string().max(200)).max(10)
}).strict();

/** Single-owner bounded JSON history. Idempotent frame timestamps; conflict rejects
 * the complete batch. No per-trade database writes. Retention and quotas are local. */
export function createOrderFlowStore(file=resolve('data','extension-order-flow.json'),{retentionMs=86400000,maxSessions=4,maxBytes=16_000_000,now=Date.now}={}){
  let pending=Promise.resolve();
  const raw=async()=>{
    try{return z.array(sessionSchema).max(maxSessions).parse(JSON.parse(await readFile(file,'utf8')));}
    catch(e){if(e.code==='ENOENT')return [];throw e;}
  };
  const id=s=>s.symbol+':'+s.startedAt;
  const keep=s=>now()-s.startedAt<=retentionMs&&s.startedAt<=now()+5000;
  /** Keep newest sessions first; trim the oldest frames only if the newest
   * session alone exceeds the byte quota. Count actual UTF-8 JSON bytes. */
  async function write(sessions){
    const retained=[...sessions];
    const encoded=retained.map(s=>JSON.stringify(s));
    const sizes=encoded.map(s=>Buffer.byteLength(s));
    let size=2+Math.max(0,encoded.length-1)+sizes.reduce((sum,n)=>sum+n,0);
    while(size>maxBytes&&retained.length>1){
      retained.pop();encoded.pop();size-=sizes.pop()+1;
    }
    if(size>maxBytes&&retained.length===1){
      const session=retained[0];
      let used=2+Buffer.byteLength(JSON.stringify({...session,frames:[]}));
      let first=session.frames.length;
      while(first>0){
        const frameBytes=Buffer.byteLength(JSON.stringify(session.frames[first-1]))+(first<session.frames.length?1:0);
        if(used+frameBytes>maxBytes)break;
        used+=frameBytes;first--;
      }
      // A single unstoreable newest frame is an error, never a successful
      // empty write. Leave the existing file intact in this exceptional case.
      if(session.frames.length&&first===session.frames.length)throw new RangeError('Order flow history limit');
      retained[0]={...session,frames:session.frames.slice(first)};
      encoded[0]=JSON.stringify(retained[0]);
    }
    const serialized='['+encoded.join(',')+']';
    if(Buffer.byteLength(serialized)>maxBytes)throw new RangeError('Order flow history limit');
    await mkdir(dirname(file),{recursive:true});const tmp=file+'.'+randomUUID()+'.tmp';
    try{await writeFile(tmp,serialized,{flag:'wx',mode:0o600});await rename(tmp,file);}finally{await rm(tmp,{force:true}).catch(()=>{});}
    return retained;
  }
  return {
    append(input){
      const batch=flowBatchSchema.parse(input);
      if(!keep(batch)||batch.frames.some(f=>f.startMs<batch.startedAt||f.endMs>now()+5000))throw new RangeError('Invalid event time');
      const job=pending.then(async()=>{
        const sessions=(await raw()).filter(keep);
        const existing=sessions.find(s=>id(s)===id(batch));
        const map=new Map((existing?.frames??[]).map(f=>[f.startMs,f]));
        for(const f of batch.frames){const old=map.get(f.startMs);if(old&&JSON.stringify(old)!==JSON.stringify(f))throw new RangeError('Conflicting frame');map.set(f.startMs,f);}
        const merged=[...map.values()].sort((a,b)=>a.startMs-b.startMs);
        for(let i=1;i<merged.length;i++){
          const a=merged[i-1],b=merged[i];
          if(a.endMs===b.startMs&&Math.abs(b.cvd-a.cvd-b.delta)>1e-8*Math.max(1,Math.abs(a.cvd),Math.abs(b.cvd)))throw new RangeError('CVD discontinuity');
        }
        const result={...batch,status:existing?.status==='INSUFFICIENT_DATA'?'INSUFFICIENT_DATA':batch.status,reason:existing?.status==='INSUFFICIENT_DATA'?existing.reason:batch.reason,frames:merged.slice(-900)};
        const next=[result,...sessions.filter(s=>id(s)!==id(batch))].sort((a,b)=>b.startedAt-a.startedAt).slice(0,maxSessions);
        const retained=await write(next);
        return {accepted:true,frames:retained.find(s=>id(s)===id(batch))?.frames.length??0};
      });pending=job.catch(()=>{});return job;
    },
    async read(symbol=null){await pending;const sessions=(await raw()).filter(keep);return sessions.find(s=>!symbol||s.symbol===symbol)??null;},
  };
}

/** Compact same-venue, same-instrument context for an already requested CEX analysis. */
export function compactFlowContext(session,symbol,now=Date.now()){
  const f=session?.frames;
  if(session?.symbol!==symbol||session?.exchange!=='Bybit'||session?.market!=='linear'||session?.status!=='OBSERVING'||!f?.length||now-f.at(-1).endMs>30000||f.at(-1).endMs>now)return null;
  const last=replayFrames(f.slice(-180),{windowSec:5}).at(-1);
  if(!last||now-last.summary.endMs>30000||last.summary.bookCoverage!=='OBSERVED')return null;
  const events=last.events.map(x=>flowEventSchema.safeParse(x)).filter(x=>x.success).map(x=>x.data).slice(0,5);
  return {exchange:'Bybit',market:'linear',symbol,windowSec:5,observedAt:last.summary.endMs,volumeUnit:'BASE',
    buyVelocity:last.summary.buyVelocity,sellVelocity:last.summary.sellVelocity,
    deltaRatio:last.summary.deltaRatio,events,limitations:['Only observed public L2; not proof of cause or a trade recommendation']};
}

// One store instance per process avoids simultaneous router/analysis snapshots.
export const orderFlowStore=createOrderFlowStore();
