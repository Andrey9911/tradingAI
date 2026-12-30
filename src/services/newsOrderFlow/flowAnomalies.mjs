import {replayFrames,summarizeWindow} from '../../../extension/footprint/orderFlow/analytics.mjs';
import {median} from '../../../extension/footprint/orderFlow/config.mjs';

const observed=f=>f?.quality==='OBSERVED'&&Number.isSafeInteger(f.startMs)&&f.endMs===f.startMs+1000;
const fresh=(f,t)=>f&&f.endMs<=t&&t-f.endMs<=30000;
const positive=x=>Number.isFinite(x)&&x>0;
const qualityEvent=e=>e.dataQualityScore>=80;
const ALIASES={BUY_PRESSURE_ACCELERATION:'BUY_SURGE',SELL_PRESSURE_ACCELERATION:'SELL_SURGE',
  PRICE_DELTA_DIVERGENCE:'DELTA_DIVERGENCE',DOMINANCE_SHIFT_TO_BUY:'DOMINANCE_SHIFT',DOMINANCE_SHIFT_TO_SELL:'DOMINANCE_SHIFT'};

/** Only the last physically contiguous observed suffix is used. */
export function observedSuffix(frames){
  if(!Array.isArray(frames)||!observed(frames.at(-1)))return [];
  let i=frames.length-1;
  while(i>0&&observed(frames[i-1])&&frames[i-1].endMs===frames[i].startMs)i--;
  return frames.slice(i);
}

/** Link an event to a confirmed structural level without treating mere proximity
 * as a signal. Retain the nearest level even when no touch is observed. */
export function relateLevel(event,summary,zones=[]){
  const price=summary.priceEnd;
  if(!positive(price))return null;
  const valid=zones.filter(z=>positive(z.low)&&positive(z.high)&&z.low<=z.high&&Number.isFinite(z.confirmedAt)&&z.confirmedAt<=summary.startMs);
  const distance=z=>Math.max(z.low-price,price-z.high,0);
  const nearest=valid.sort((a,b)=>distance(a)-distance(b)||(b.touches??0)-(a.touches??0))[0];
  if(!nearest)return null;
  const touch=positive(summary.priceHigh)&&positive(summary.priceLow)&&summary.priceHigh>=nearest.low&&summary.priceLow<=nearest.high;
  const above=price>nearest.high,below=price<nearest.low;
  const through=touch&&((nearest.type==='resistance'&&summary.priceStart<=nearest.high&&above)||(nearest.type==='support'&&summary.priceStart>=nearest.low&&below));
  const held=touch&&(nearest.type==='resistance'?summary.priceHigh<=nearest.high:summary.priceLow>=nearest.low);
  const absorption=touch&&Boolean(evidenceIntersects(event.priceZone,nearest))&&event.event.endsWith('_ABSORPTION')&&event.status==='OBSERVED';
  return {id:nearest.id,timeframe:nearest.timeframe,type:nearest.type,low:nearest.low,high:nearest.high,
    distance:distance(nearest),touch,held,breakout:through,absorption,
    dominanceShift:touch&&event.event.startsWith('DOMINANCE_SHIFT')};
}
function evidenceIntersects(a,b){return a&&a.low<=b.high&&a.high>=b.low;}

/** Add only genuinely missing news-specific patterns, retaining existing
 * absorption, pressure, liquidity and dominance algorithms unmodified. */
function customEvent(type,summary,evidence,zone=null){
  return {event:type,primaryCause:type,relatedEvents:[],status:'OBSERVED',score:75,dataQualityScore:80,
    timestamp:summary.endMs,startMs:summary.startMs,priceZone:zone?{low:zone.low,high:zone.high}:null,
    metrics:{windowSec:summary.windowSec,volumeUnit:'BASE',buyVelocity:summary.buyVelocity,sellVelocity:summary.sellVelocity,
      deltaRatio:summary.deltaRatio,impactBps:summary.impactBps},evidence,contradictions:[],alternativeCauses:[],
    limitations:['Эвристика; только наблюдаемая реакция, не доказанная причинность новости']};
}

/** Bounded replay via the existing worker. Return only strong observed,
 * consecutive-window events (sequenced failed breakout/invalidation exempt). */
export function newsDetectorTimeline(session,{zones=[],windowSec=5,minScore=55}={}){
  const all=observedSuffix(session?.frames);
  const step=1000*windowSec;
  const frames=all.slice(-180);
  const aligned=frames.filter(f=>f.startMs>=Math.ceil((frames[0]?.startMs??0)/step)*step);
  // The popup's detector timeline calls this same replay on each contiguous
  // run. Skip chart-bucket/heatmap allocation on the server when no chart is requested.
  const timeline=replayFrames(aligned,{windowSec,config:{tickSize:null}});
  let previous=null,previousRaw=[];
  for(let i=0;i<timeline.length;i++){
    const row=timeline[i],s=row.summary,raw=row.events.filter(e=>e.event!=='UNKNOWN');
    const history=timeline.slice(Math.max(0,i-12),i).map(r=>r.summary);
    if(history.length>=3&&s.bookCoverage==='OBSERVED'&&Number.isFinite(s.impactBps)&&s.total>0){
      const observed=history.filter(x=>Number.isFinite(x.impactBps)&&x.total>0);
      const ref=median(observed.map(x=>Math.abs(x.impactBps)/x.total));
      const refAbs=median(observed.map(x=>Math.abs(x.impactBps)));
      if(ref!==null&&observed.length>=3&&Math.abs(s.impactBps)>Math.max(10,2*refAbs)&&Math.abs(s.impactBps)/s.total>3*ref){
        raw.push(customEvent('PRICE_IMPACT_ANOMALY',s,['Движение цены на единицу исполненного объёма необычно велико относительно предыдущих закрытых окон']));
      }
    }
    if(previous&&previous.endMs===s.startMs&&s.bookCoverage==='OBSERVED'&&previous.bookCoverage==='OBSERVED'&&previous.total>0&&s.total>0&&[previous.priceStart,previous.priceEnd,s.priceEnd].every(positive)){
      const broken=zones.find(z=>positive(z.low)&&positive(z.high)&&z.confirmedAt<=previous.startMs&&
        (z.type==='resistance'?previous.priceStart<=z.high&&previous.priceEnd>z.high&&s.priceEnd<=z.high&&s.priceEnd>=z.low:
          previous.priceStart>=z.low&&previous.priceEnd<z.low&&s.priceEnd>=z.low&&s.priceEnd<=z.high));
      if(broken)raw.push(customEvent('FAILED_BREAKOUT',s,['Предыдущее окно закрылось за границей, следующее вернулось в подтверждённую зону'],broken));
    }
    const eligible=e=>e.score>=minScore&&qualityEvent(e);
    const confirmed=raw.filter(e=>e.event!=='LOW_MARKET_ACTIVITY'&&eligible(e)&&
      ((e.status==='OBSERVED'&&e.event==='FAILED_BREAKOUT')||
      (e.status==='INVALIDATED'&&previousRaw.some(p=>p.event===e.event&&p.status==='OBSERVED'))||
      (e.status==='OBSERVED'&&previousRaw.some(p=>p.event===e.event&&p.status==='OBSERVED'&&eligible(p)))));
    // The existing dominance-transition and acceleration detectors are
    // intrinsically one-window edges, not states. Require that their observed
    // effect persists in the next interval rather than demand the impossible
    // condition of two consecutive switches in the same direction.
    if(previous&&previous.endMs===s.startMs&&s.bookCoverage==='OBSERVED'){
      for(const p of previousRaw.filter(e=>e.status==='OBSERVED'&&eligible(e))){
        if(confirmed.some(e=>e.event===p.event))continue;
        let persists=false;
        if(p.event.startsWith('DOMINANCE_SHIFT_TO_')){
          const buy=p.event.endsWith('_BUY');
          persists=Number.isFinite(s.deltaRatio)&&(buy?s.deltaRatio>=.15:s.deltaRatio<=-.15)&&
            s[buy?'buyVelocity':'sellVelocity']>=.8*previous[buy?'buyVelocity':'sellVelocity'];
        }else if(p.event.endsWith('_PRESSURE_ACCELERATION')){
          const key=p.event.startsWith('BUY_')?'buyVelocity':'sellVelocity';
          persists=s[key]>=.8*previous[key]&&previous[key]>0;
        }else if(p.event.endsWith('_EXHAUSTION')){
          const buy=p.event.startsWith('BUY_'),key=buy?'buyVelocity':'sellVelocity',opp=buy?'sellVelocity':'buyVelocity';
          persists=s[key]<=1.15*previous[key]&&s[opp]<=1.15*previous[opp]&&
            !raw.some(e=>e.event.endsWith('_ABSORPTION')&&e.event.startsWith(buy?'BUY_':'SELL_'));
        }
        if(persists)confirmed.push({...p,timestamp:s.endMs,metrics:{...p.metrics,buyVelocity:s.buyVelocity,
          sellVelocity:s.sellVelocity,deltaRatio:s.deltaRatio,impactBps:s.impactBps},
          evidence:[...p.evidence,'Признаки сохраняются в следующем закрытом интервале']});
      }
    }
    row.events=confirmed.map(e=>({...e,newsEvent:ALIASES[e.event]??e.event,level:relateLevel(e,s,zones)}));
    previous=s;previousRaw=raw;
  }
  return timeline;
}

function windowMetrics(frames){
  const s=summarizeWindow(frames,60);
  if(!s||s.bookCoverage!=='OBSERVED'||!positive(s.priceStart)||!positive(s.priceEnd)||!positive(s.priceHigh)||!positive(s.priceLow))return null;
  const depth=book=>['bids','asks'].map(side=>book[side].reduce((n,x)=>n+x[1],0));
  const depthChurn=frames.reduce((n,f)=>{const a=depth(f.bookStart),b=depth(f.bookEnd);return n+Math.abs(a[0]-b[0])+Math.abs(a[1]-b[1]);},0)/60;
  const bidDepth=median(frames.map(f=>depth(f.bookEnd)[0])),askDepth=median(frames.map(f=>depth(f.bookEnd)[1]));
  return {endMs:s.endMs,buy:s.buyVelocity,sell:s.sellVelocity,total:s.total/60,delta:Math.abs(s.deltaVelocity),
    volatility:10000*(s.priceHigh-s.priceLow)/s.priceStart,impact:Math.abs(s.impactBps),depthChurn,bidDepth,askDepth};
}

/** Real pre-publication baseline only. A 15-minute ring cannot supply 30
 * minutes; report measured coverage and require at least five full minutes. */
export function preNewsBaseline(session,publishedAt,{minBaselineMinutes=5,baselineWindowMinutes=30}={}){
  if(session?.status!=='OBSERVING'||!Number.isSafeInteger(publishedAt))return null;
  const before=observedSuffix(session.frames).filter(f=>f.endMs<=publishedAt);
  if(!fresh(before.at(-1),publishedAt))return null;
  const windows=[];
  for(let end=before.length;end>=60&&windows.length<baselineWindowMinutes;end-=60){
    const value=windowMetrics(before.slice(end-60,end));
    if(!value)break;
    windows.push(value);
  }
  if(windows.length<minBaselineMinutes)return null;
  const keys=['buy','sell','total','delta','volatility','impact','depthChurn','bidDepth','askDepth'];
  return {observedMinutes:windows.length,requestedMinutes:baselineWindowMinutes,observedUntil:windows[0].endMs,
    medians:Object.fromEntries(keys.map(k=>[k,median(windows.map(x=>x[k]))]))};
}

/** Absolute activity, both sides, volatility, price impact and visible-depth
 * churn must jointly be quiet. Never treat missing data as quiet. */
export function quietNewsWindow(session,baseline,now,{quietRatio=1.5}={}){
  if(session?.status!=='OBSERVING'||!baseline)return null;
  const frames=observedSuffix(session.frames),tail=frames.at(-1);
  if(!fresh(tail,now))return null;
  const endMs=Math.floor(tail.endMs/60000)*60000;
  const closed=frames.filter(f=>f.endMs<=endMs).slice(-60);
  const current=windowMetrics(closed);
  if(!current||current.endMs!==endMs)return null;
  const quiet=Object.entries(baseline.medians).every(([key,ref])=>Number.isFinite(ref)&&ref>=0&&Number.isFinite(current[key])&&current[key]<=ref*quietRatio&&(!['bidDepth','askDepth'].includes(key)||current[key]>=ref/quietRatio));
  return {endMs,quiet,metrics:current};
}
