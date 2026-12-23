import {replayFrames} from '../footprint/orderFlow/analytics.mjs';
const TF=[60,300,900],ZOOMS=[3,6,12,24],MAX_FRAMES=900,MAX_LEVELS=512;
const finite=Number.isFinite;
const validFrame=f=>f?.quality==='OBSERVED'&&Number.isSafeInteger(f.startMs)&&f.startMs>=0&&f.startMs%1000===0&&f.endMs===f.startMs+1000;
const contiguous=(a,b)=>a.endMs===b.startMs;
const groupStart=(ms,step)=>Math.floor(ms/step)*step;

/** Slice observed seconds into UTC-aligned display buckets. Do not invent
 * pre-capture trades or join two disjoint runs into one OHLC candle. */
export function aggregateFlowBuckets(frames,{timeframeSec=300,limit=6,centerMs=null}={}){
  if(!TF.includes(timeframeSec))throw new RangeError('Bad chart timeframe');
  if(!ZOOMS.includes(limit))throw new RangeError('Bad chart zoom');
  const step=timeframeSec*1000;
  if(!frames.length)return [];
  const first=groupStart(frames[0].startMs,step),last=groupStart(frames.at(-1).startMs,step);
  if(!finite(first)||!finite(last)||last<first)return [];
  const center=finite(centerMs)?groupStart(centerMs,step):last;
  const end=Math.min(last,Math.max(first,center+Math.floor(limit/2)*step));
  const start=Math.max(first,end-(limit-1)*step);
  const groups=new Map();
  for(const f of frames){
    if(!validFrame(f))continue;
    const bin=groupStart(f.startMs,step);
    if(bin<start||bin>end)continue;
    const rows=groups.get(bin)??[];
    rows.push(f);groups.set(bin,rows);
  }
  const output=[];
  for(let bin=start;bin<=end;bin+=step){
    const base={startMs:bin,endMs:bin+step,timeframeSec,observedSec:0,quality:'MISSING',bookCoverage:'INSUFFICIENT_DATA',
      buy:null,sell:null,delta:null,cvd:null,open:null,high:null,low:null,close:null,levels:[],bookEnd:null,levelsOmitted:0,actualStartMs:null,actualEndMs:null,intraSliceAcceleration:null};
    const rows=groups.get(bin)??[];
    if(!rows.length){output.push(base);continue;}
    const distinct=new Set(rows.map(f=>f.startMs));
    const partial={...base,observedSec:distinct.size,actualStartMs:rows[0].startMs,actualEndMs:rows.at(-1).endMs};
    // Duplicates, out-of-order observations and interior holes are not one candle.
    if(rows.length!==distinct.size||rows.some((f,i)=>i>0&&!contiguous(rows[i-1],f))){output.push({...partial,quality:'GAP'});continue;}
    const observed=rows.length===timeframeSec&&rows[0].startMs===bin&&rows.at(-1).endMs===bin+step;
    const traded=rows.filter(f=>finite(f.open)&&finite(f.close)&&finite(f.high)&&finite(f.low));
    const levels=new Map();
    for(const f of rows)for(const l of f.levels??[]){
      const v=levels.get(l.price)??{price:l.price,buy:0,sell:0};
      v.buy+=l.buy;v.sell+=l.sell;levels.set(l.price,v);
    }
    const displayLevels=[...levels.values()].sort((a,b)=>(b.buy+b.sell)-(a.buy+a.sell)).slice(0,MAX_LEVELS).sort((a,b)=>a.price-b.price);
    const buy=rows.reduce((n,f)=>n+f.buy,0),sell=rows.reduce((n,f)=>n+f.sell,0);
    const tail=rows.at(-1);
    // Mean rate difference between the two halves of a contiguous partial
    // slice. Each frame is one observed second; their mean-time separation is
    // half the number of seconds. This is an estimate, never a zero fill.
    let intraSliceAcceleration=null;
    if(!observed&&rows.length>=2){
      const midpoint=Math.floor(rows.length/2),left=rows.slice(0,midpoint),right=rows.slice(midpoint);
      const mean=(sample,key)=>sample.reduce((n,f)=>n+f[key],0)/sample.length;
      const seconds=rows.length/2;
      intraSliceAcceleration={buyAcceleration:(mean(right,'buy')-mean(left,'buy'))/seconds,
        sellAcceleration:(mean(right,'sell')-mean(left,'sell'))/seconds,seconds};
    }
    output.push({...partial,quality:observed?'OBSERVED':'PARTIAL',
      buy,sell,delta:buy-sell,cvd:finite(tail.cvd)?tail.cvd:null,intraSliceAcceleration,
      open:traded[0]?.open??null,high:traded.length?Math.max(...traded.map(f=>f.high)):null,
      low:traded.length?Math.min(...traded.map(f=>f.low)):null,close:traded.at(-1)?.close??null,
      levels:displayLevels,levelsOmitted:levels.size-displayLevels.length,
      // Heatmap shows the final observed second's snapshot, never an invented average.
      bookEnd:tail.bookCoverage==='OBSERVED'?tail.bookEnd:null,
      bookCoverage:rows.every(f=>f.bookCoverage==='OBSERVED')?(observed?'OBSERVED':'PARTIAL'):'INSUFFICIENT_DATA'});
  }
  return output;
}

/** Buy/sell rate is volume / actually observed seconds, in BASE/s.
 * Acceleration is a mean-rate gradient in BASE/s², using the distance
 * between actual observation midpoints. Complete adjacent candles retain
 * their TF denominator. A first partial slice can expose its own two-half
 * estimate; missing intervals are never extrapolated or bridged. */
export function chartMetrics(view){
  const midpoint=f=>(f.actualStartMs+f.actualEndMs)/2;
  const rates=view.map(f=>(f.quality==='OBSERVED'||f.quality==='PARTIAL')&&f.observedSec>0?
    {buyVelocity:f.buy/f.observedSec,sellVelocity:f.sell/f.observedSec,deltaVelocity:f.delta/f.observedSec,
      buyAcceleration:null,sellAcceleration:null,accelerationKind:null,accelerationSeconds:null}:null);
  return rates.map((m,i)=>{
    if(!m)return m;
    const prev=rates[i-1],f=view[i],previous=view[i-1];
    if(prev&&previous.actualEndMs===f.actualStartMs){
      const seconds=(midpoint(f)-midpoint(previous))/1000;
      if(seconds>0){
        const complete=f.quality==='OBSERVED'&&previous.quality==='OBSERVED';
        return {...m,buyAcceleration:(m.buyVelocity-prev.buyVelocity)/seconds,sellAcceleration:(m.sellVelocity-prev.sellVelocity)/seconds,
          accelerationKind:complete?'INTER_CANDLE_COMPLETE':'INTER_SLICE_ESTIMATE',accelerationSeconds:seconds};
      }
    }
    const estimate=f.quality==='PARTIAL'?f.intraSliceAcceleration:null;
    return estimate?{...m,buyAcceleration:estimate.buyAcceleration,sellAcceleration:estimate.sellAcceleration,
      accelerationKind:'INTRA_SLICE_ESTIMATE',accelerationSeconds:estimate.seconds}:m;
  });
}

/** Keep detector input at one-second resolution, independent of display TF.
 * Separate runs avoid treating observations separated by a gap as adjacent. */
function detectorTimeline(frames,windowSec,tickSize){
  const runs=[];let run=[];
  for(const f of frames){
    if(!validFrame(f)){if(run.length)runs.push(run);run=[];continue;}
    if(run.length&&!contiguous(run.at(-1),f)){runs.push(run);run=[];}
    run.push(f);
  }
  if(run.length)runs.push(run);
  return runs.flatMap(rows=>replayFrames(rows,{windowSec,config:{tickSize}}));
}

/** The raw frame ring remains bounded and the Worker returns only the chart and its events. */
export function calculateFlowView({frames,windowSec,tickSize,timeframeSec=300,limit=6,centerMs=null}){
  const bounded=frames.slice(-MAX_FRAMES);
  const view=aggregateFlowBuckets(bounded,{timeframeSec,limit,centerMs});
  return {view,metrics:chartMetrics(view),timeline:detectorTimeline(bounded,windowSec,tickSize)};
}
if(typeof WorkerGlobalScope!=='undefined'&&globalThis instanceof WorkerGlobalScope){
  globalThis.onmessage=({data})=>{
    try{globalThis.postMessage({id:data.id,...calculateFlowView(data)});}
    catch{globalThis.postMessage({id:data.id,error:'Ошибка вычисления Order Flow'});}
  };
}
