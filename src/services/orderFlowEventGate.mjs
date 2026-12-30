import {calculateFlowView} from '../../extension/popup/flowWorker.mjs';

export const FLOW_EVENT_LABELS=Object.freeze({
  BUY_ABSORPTION:'Поглощение покупок',SELL_ABSORPTION:'Поглощение продаж',
  BUY_EXHAUSTION:'Затухание покупок',SELL_EXHAUSTION:'Затухание продаж',
  DOMINANCE_SHIFT_TO_SELL:'Доминирование продавцов',DOMINANCE_SHIFT_TO_BUY:'Доминирование покупателей',
  LIQUIDITY_REFILL:'Признаки пополнения',LIQUIDITY_REMOVAL:'Признаки снятия',LIQUIDITY_CONSUMPTION:'Признаки исполнения',
  LOW_MARKET_ACTIVITY:'Слабая активность',BUY_PRESSURE_ACCELERATION:'Ускорение покупок',SELL_PRESSURE_ACCELERATION:'Ускорение продаж',
  PRICE_DELTA_DIVERGENCE:'Расхождение цены и дельты',PRICE_IMPACT_ANOMALY:'Необычная реакция цены',FAILED_BREAKOUT:'Неудачный пробой',STACKED_IMBALANCE:'Стековый дисбаланс',UNKNOWN:'Причина не установлена'
});
export const FLOW_EVENT_STATUS=Object.freeze({OBSERVED:'наблюдается',FORMING:'формируется',INVALIDATED:'опровергнуто',INSUFFICIENT_DATA:'недостаточно данных'});

/** Same detector replay as the browser's "Причины и последовательность".
 * Per episode: recent meaningful types only, grouped, one notification/min,
 * same type+phase no more often than five minutes. No retries on uncertain delivery. */
export function createOrderFlowEventGate({minBatchMs=60000,repeatMs=300000,maxAgeMs=120000,maxBatch=5,windowSec=5,
  detect=(session)=>calculateFlowView({frames:session.frames,windowSec,timeframeSec:300,limit:6,tickSize:null}).timeline}={}){
  let key=null,watermark=-1,lastBatch=-Infinity,pending=new Map(),sent=new Map();
  function take(session,now){
    if(session?.status!=='OBSERVING'||!Array.isArray(session.frames)||!session.frames.length||
      session.frames.at(-1).endMs>now||now-session.frames.at(-1).endMs>30000)return [];
    const nextKey=session.symbol+':'+session.startedAt;
    if(nextKey!==key){key=nextKey;watermark=-1;pending.clear();}
    const timeline=detect(session);
    let nextWatermark=watermark;
    for(const row of timeline){
      if(!Number.isSafeInteger(row.summary?.endMs)||row.summary.endMs>now)continue;
      nextWatermark=Math.max(nextWatermark,row.summary.endMs);
      for(const e of row.events??[]){
        if(!Object.hasOwn(FLOW_EVENT_LABELS,e.event)||e.event==='UNKNOWN'||!['OBSERVED','FORMING','INVALIDATED'].includes(e.status)||
          !Number.isSafeInteger(e.timestamp)||e.timestamp<=watermark||e.timestamp>now||now-e.timestamp>maxAgeMs)continue;
        const id=e.event+':'+e.status;
        if(now-(sent.get(id)??-Infinity)<repeatMs)continue;
        const old=pending.get(id);
        if(!old||e.timestamp>old.timestamp||(e.timestamp===old.timestamp&&e.score>old.score))pending.set(id,e);
      }
    }
    watermark=nextWatermark;
    for(const [id,e] of pending)if(now-e.timestamp>maxAgeMs)pending.delete(id);
    if(now-lastBatch<minBatchMs||!pending.size)return [];
    // Invalidation or newly observed event beats tentative repeat; chronological output.
    const rank=e=>e.status==='INVALIDATED'?2:e.status==='OBSERVED'?1:0;
    const batch=[...pending.entries()].sort((a,b)=>rank(b[1])-rank(a[1])||b[1].score-a[1].score||b[1].timestamp-a[1].timestamp).slice(0,maxBatch);
    for(const [id] of batch){sent.set(id,now);pending.delete(id);}
    lastBatch=now;
    return batch.map(x=>x[1]).sort((a,b)=>a.timestamp-b.timestamp);
  }
  return {take};
}
