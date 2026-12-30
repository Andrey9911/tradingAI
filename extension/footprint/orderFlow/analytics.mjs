import {DEFAULT_FLOW_CONFIG as defaults,FLOW_WINDOWS,median} from './config.mjs';
const sum=(a,f)=>a.reduce((s,x)=>s+f(x),0);
const ratio=(a,b)=>b>0?a/b:null;
const clip=x=>Math.min(100,Math.max(0,Math.round(x)));
const contiguous=frames=>frames.every((f,i)=>f.quality==='OBSERVED'&&(!i||frames[i-1].endMs===f.startMs));
const bounds=levels=>{const p=levels.map(x=>x[0]);return p.length?[Math.min(...p),Math.max(...p)]:null;};
const inRange=(p,r)=>r&&p>=r[0]&&p<=r[1];

/** Time-window metrics use only already closed adjacent frames; no candle reset. */
export function summarizeWindow(frames,windowSec,end=frames.length){
  const f=frames.slice(Math.max(0,end-windowSec),end);
  if(f.length!==windowSec||!contiguous(f))return null;
  const buy=sum(f,x=>x.buy),sell=sum(f,x=>x.sell),total=buy+sell;
  const prices=f.flatMap(x=>[x.open,x.high,x.low,x.close]).filter(Number.isFinite);
  const start=f[0].priceStart??f.find(x=>x.open!=null)?.open??null,endPrice=f.at(-1).priceEnd;
  const impactBps=start>0&&endPrice>0?10000*(endPrice-start)/start:null;
  return {startMs:f[0].startMs,endMs:f.at(-1).endMs,windowSec,buy,sell,total,delta:buy-sell,
    deltaRatio:ratio(buy-sell,total),buyVelocity:buy/windowSec,sellVelocity:sell/windowSec,deltaVelocity:(buy-sell)/windowSec,
    cvd:f.at(-1).cvd,tradeCount:sum(f,x=>x.trades),specialVolume:sum(f,x=>x.specialVolume),
    buyImpactBpsPerBase:buy>0&&impactBps!==null?impactBps/buy:null,sellImpactBpsPerBase:sell>0&&impactBps!==null?-impactBps/sell:null,priceStart:start,priceEnd:endPrice,priceHigh:prices.length?Math.max(...prices):null,priceLow:prices.length?Math.min(...prices):null,impactBps,
    bookCoverage:f.every(x=>x.bookCoverage==='OBSERVED')?'OBSERVED':'INSUFFICIENT_DATA'};
}

/** Estimate net displayed liquidity change only inside overlapping observed depth.
 * Exclude unobserved levels and distinguish net from gross additions/cancellations. */
export function liquidityEvidence(frames,side){
  if(!frames.length||!contiguous(frames)||frames.some(f=>f.bookCoverage!=='OBSERVED'||!f.bookStart||!f.bookEnd))return null;
  const key=side==='Buy'?'asks':'bids',v=side==='Buy'?'buy':'sell';
  const levels=new Map();
  for(const f of frames){
    const first=f.bookStart[key],last=f.bookEnd[key],start=new Map(first),end=new Map(last);
    const r1=bounds(first),r2=bounds(last);
    const prices=new Set([...start.keys(),...end.keys()]);
    const executed=new Map(f.levels.map(l=>[l.price,l[v]]));
    for(const price of prices){
      if(!inRange(price,r1)||!inRange(price,r2))continue; // depth departure is unknown
      const before=start.get(price)??0,after=end.get(price)??0,volume=executed.get(price)??0;
      const item=levels.get(price)??{price,observedSeconds:0,maxDisplayed:0,matchedVolume:0,netRefill:0,netRemoval:0,netDepletion:0,visibleSeconds:0,startSize:before,endSize:after};
      if(item.observedSeconds!==0&&item.observedSeconds!==Math.round((f.startMs-frames[0].startMs)/1000)){item.gapped=true;}
      item.observedSeconds++;if(before>0&&after>0)item.visibleSeconds++;item.maxDisplayed=Math.max(item.maxDisplayed,before,after);
      item.matchedVolume+=volume;item.netRefill+=Math.max(0,after-before+volume);item.netRemoval+=Math.max(0,before-after-volume);item.netDepletion+=Math.max(0,before-after);item.endSize=after;levels.set(price,item);
    }
  }
  const cover=[...levels.values()].filter(x=>!x.gapped&&x.observedSeconds===frames.length);
  const ref=median(frames.flatMap(f=>f.bookStart[key].map(x=>x[1])));
  return {referenceSize:ref,levels:cover.map(x=>({...x,relativeSize:ratio(x.maxDisplayed,ref),persistence:x.visibleSeconds/frames.length,clusterLifetimeEstimateSec:x.visibleSeconds,
    netChange:x.netRefill-x.netRemoval})),windowSec:frames.length};
}

function event(type,summary,score,evidence,{zone=null,book=false,status='OBSERVED',related=[],alternatives=[],contradictions=[]}={}){
  return {event:type,primaryCause:type==='UNKNOWN'?null:type,relatedEvents:related,status,score:clip(score),dataQualityScore:book?90:summary.bookCoverage==='OBSERVED'?80:60,
    timestamp:summary.endMs,startMs:summary.startMs,priceZone:zone==null?null:{low:zone,high:zone},metrics:{windowSec:summary.windowSec,volumeUnit:'BASE',buyVelocity:summary.buyVelocity,sellVelocity:summary.sellVelocity,deltaRatio:summary.deltaRatio,impactBps:summary.impactBps},evidence,contradictions,alternativeCauses:alternatives,
    limitations:['Эвристика, не вероятность разворота',...(book?['Агрегированный L2; пополнение/снятие только чистая оценка, участник неизвестен']:['Причина по стакану не доказана'])]};
}

/** Evaluate one closed window with a baseline containing previous windows only. */
export function analyzeAt(frames,{windowSec=defaults.windowSec,config={},end=frames.length}={}){
  const c={...defaults,...config};
  if(!FLOW_WINDOWS.includes(windowSec))throw new RangeError('Bad analysis window');
  const current=summarizeWindow(frames,windowSec,end);
  if(!current)return {summary:null,events:[]};
  const previous=summarizeWindow(frames,windowSec,end-windowSec);
  const prev=previous?.endMs===current.startMs?previous:null;
  const baseline=[];
  for(let i=1;i<=c.baselineWindows;i++){
    const b=summarizeWindow(frames,windowSec,end-windowSec*i);
    if(!b||b.endMs!==(baseline.at(-1)?.startMs??current.startMs))break;baseline.push(b);
  }
  const summary={...current,buyAcceleration:prev?(current.buyVelocity-prev.buyVelocity)/windowSec:null,
    sellAcceleration:prev?(current.sellVelocity-prev.sellVelocity)/windowSec:null,deltaAcceleration:prev?(current.deltaVelocity-prev.deltaVelocity)/windowSec:null};
  if(baseline.length<c.minBaselineWindows)return {summary,events:[event('UNKNOWN',summary,0,['Недостаточная история для адаптивного порога'],{status:'INSUFFICIENT_DATA'})]};
  const buyRef=median(baseline.map(x=>x.buyVelocity)),sellRef=median(baseline.map(x=>x.sellVelocity));
  const recent=frames.slice(end-windowSec,end);
  const events=[];
  const bookAvailable=current.bookCoverage==='OBSERVED';
  const pastLiquidity=side=>liquidityEvidence(frames.slice(end-2*windowSec,end-windowSec),side);
  const l2={Buy:liquidityEvidence(recent,'Buy'),Sell:liquidityEvidence(recent,'Sell')};
  const absorption={};
  for(const side of ['Buy','Sell']){
    const buy=side==='Buy',label=buy?'BUY':'SELL',key=buy?'buyVelocity':'sellVelocity',opposite=buy?'sellVelocity':'buyVelocity';
    const ref=buy?buyRef:sellRef,otherRef=buy?sellRef:buyRef,volume=buy?current.buy:current.sell,dom=buy?current.deltaRatio:-current.deltaRatio;
    const high=ref>0&&current[key]>=c.highRateRatio*ref;
    const faded=prev[key]>0&&current[key]<=prev[key]*c.fadeRatio;
    const oppGrowth=otherRef>0&&current[opposite]>=otherRef*c.oppositeGrowthRatio;
    const impactLimit=Math.max(c.maxImpactBps,median(baseline.map(x=>Math.abs(x.impactBps??0)))*0.5);
    const weak=Number.isFinite(current.impactBps)&&Math.abs(current.impactBps)<=impactLimit;
    const candidate=l2[side]?.levels.filter(x=>x.relativeSize>=c.minClusterRatio&&volume>0&&x.matchedVolume/volume>=c.minLevelShare).sort((a,b)=>b.matchedVolume-a.matchedVolume)[0];
    const held=candidate&&current.priceHigh!=null&&current.priceLow!=null&&((buy&&current.priceHigh<=candidate.price)||(!buy&&current.priceLow>=candidate.price));
    if(high&&dom>=c.minDominance&&weak&&candidate&&held&&candidate.persistence>0){
      const e=event(label+'_ABSORPTION',summary,70+(candidate.netChange>=candidate.matchedVolume*c.refillFraction?15:0),['Высокий поток относительно предшествующего окна','Большой наблюдаемый лимитный уровень','Исполнения на уровне при слабом изменении цены'],{zone:candidate.price,book:true,alternatives:['Противоположный поток или изменение ликвидности']});
      e.metrics.liquidityRefillEstimate=candidate.netChange;e.metrics.matchedVolume=candidate.matchedVolume;events.push(e);absorption[side]=true;
    }
    const beforeL2=pastLiquidity(side);
    const priorEvidence=beforeL2?.levels.some(x=>x.relativeSize>=c.minClusterRatio&&prev[key]>0&&x.matchedVolume/(prev[key]*windowSec)>=c.minLevelShare);
    if(faded&&!oppGrowth&&!absorption[side]){
      const provenCoverage=bookAvailable&&beforeL2!==null;
      // Absence of visible evidence is not proof of no absorption.
      const e=event(label+'_EXHAUSTION',summary,provenCoverage&&!priorEvidence?65:45,['Скорость упала относительно предыдущего окна'],{status:provenCoverage&&!priorEvidence?'OBSERVED':'FORMING',book:provenCoverage,alternatives:[label+'_ABSORPTION','Снижение общей активности'],contradictions:priorEvidence?['В предыдущем окне виден крупный уровень с исполнениями']:[]});
      if(priorEvidence)e.relatedEvents.push(label+'_ABSORPTION');events.push(e);
    }
    if(faded&&oppGrowth&&prev.deltaRatio!=null&&current.deltaRatio!=null&&(buy?prev.deltaRatio>=c.minDominance&&current.deltaRatio<=-c.minDominance:prev.deltaRatio<=-c.minDominance&&current.deltaRatio>=c.minDominance)){
      events.push(event('DOMINANCE_SHIFT_TO_'+(buy?'SELL':'BUY'),summary,70,['Дельта поменяла знак','Поток одной стороны снижается, противоположный растёт']));
    }
    if(high&&prev[key]>0&&current[key]>prev[key]*c.oppositeGrowthRatio)events.push(event(label+'_PRESSURE_ACCELERATION',summary,60,['Скорость выросла относительно предыдущего окна и baseline']));
    if(l2[side]){
      for(const row of l2[side].levels.filter(x=>x.relativeSize>=c.minClusterRatio).sort((a,b)=>b.maxDisplayed-a.maxDisplayed).slice(0,3)){
        const zone=row.price,base=row.maxDisplayed;
        if(row.netChange>=base*c.refillFraction&&row.matchedVolume>0)events.push(event('LIQUIDITY_REFILL',summary,65,['Наблюдаемое чистое пополнение при исполнениях'],{zone,book:true,alternatives:['Одновременные добавления и отмены']}));
        if(row.netRemoval>=base*c.minConsumptionFraction&&row.matchedVolume<row.netRemoval)events.push(event('LIQUIDITY_REMOVAL',summary,60,['Чистое уменьшение видимого объёма не объясняется наблюдаемыми исполнениями'],{zone,book:true,alternatives:['Изменения вне наблюдаемого потока']}));
        if(row.netDepletion>=base*c.minConsumptionFraction&&row.matchedVolume>=row.netDepletion)events.push(event('LIQUIDITY_CONSUMPTION',summary,60,['Уменьшение размера совпадает с исполненным объёмом'],{zone,book:true,alternatives:['Отмены плюс новые заявки']}));
      }
    }
  }
  if(buyRef+sellRef>0&&current.buyVelocity+current.sellVelocity<=(buyRef+sellRef)*c.lowActivityRatio)events.push(event('LOW_MARKET_ACTIVITY',summary,60,['Общий поток ниже исторической медианы']));
  if(current.deltaRatio!=null&&Math.abs(current.deltaRatio)>=c.minDominance&&Number.isFinite(current.impactBps)&&Math.abs(current.impactBps)>c.maxImpactBps&&Math.sign(current.deltaRatio)!==Math.sign(current.impactBps))events.push(event('PRICE_DELTA_DIVERGENCE',summary,55,['Дельта и направление цены противоположны']));

  if(Number.isFinite(c.tickSize)&&c.tickSize>0){
    const map=new Map();
    for(const f of recent)for(const l of f.levels){
      const key=Math.round(l.price/c.tickSize);
      if(Math.abs(l.price-key*c.tickSize)>c.tickSize*1e-6)continue;
      const row=map.get(key)??{buy:0,sell:0};row.buy+=l.buy;row.sell+=l.sell;map.set(key,row);
    }
    const keys=[...map.keys()].sort((a,b)=>a-b);
    for(const [numerator,denominator,offset] of [['buy','sell',-1],['sell','buy',1]]){
      let len=0,previous=null;
      for(const k of keys){const a=map.get(k)[numerator],b=map.get(k+offset)?.[denominator];
        if(b>0&&a/b>=c.imbalanceRatio)len=previous===k-1?len+1:1;else len=0;
        previous=k;
        if(len>=c.stackedLevels){events.push(event('STACKED_IMBALANCE',summary,60,['Соседние тики с диагональным дисбалансом '+numerator],{zone:k*c.tickSize}));break;}
      }
    }
  }
  if(!events.length||!bookAvailable)events.push(event('UNKNOWN',summary,0,[!bookAvailable?'Недостаточно данных L2 для причинной атрибуции':'Нет достаточной совокупности признаков'],{status:'INSUFFICIENT_DATA'}));
  return {summary,events:events.slice(0,16)};
}

/** Resolve chronological phases without interpreting a score as probability. */
export function replayFrames(frames,options={}){
  const windowSec=options.windowSec??defaults.windowSec;
  const output=[];
  for(let end=windowSec;end<=frames.length;end+=windowSec){
    const next=analyzeAt(frames,{...options,windowSec,end});
    if(!next.summary)continue;
    const last=output.at(-1);
    // Invalidate prior observed absorption if the next closed window breaks its level.
    const prior=last?.summary.endMs===next.summary.startMs?last.events.filter(x=>x.event.endsWith('_ABSORPTION')&&x.status==='OBSERVED'):[];
    for(const x of prior){
      const p=next.summary.priceEnd;if(p==null)continue;
      if(x.event==='BUY_ABSORPTION'?p>x.priceZone.high:p<x.priceZone.low){
        next.events.push({...x,timestamp:next.summary.endMs,status:'INVALIDATED',contradictions:['Следующее закрытое окно пробило наблюдаемый уровень']});
      }else if(next.events.some(e=>e.event.endsWith('_EXHAUSTION')&&e.event.startsWith(x.event.split('_')[0]))){
        for(const e of next.events.filter(e=>e.event.endsWith('_EXHAUSTION')&&e.event.startsWith(x.event.split('_')[0]))){
          e.primaryCause=x.event;e.relatedEvents=[...new Set([...e.relatedEvents,x.event])];
        }
      }
    }
    output.push(next);
  }
  return output;
}
