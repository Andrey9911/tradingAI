import {createOrderFlowEventGate} from '../orderFlowEventGate.mjs';
import {createPoiMarketData} from '../poiFlowLevels.mjs';
import {newsDetectorTimeline,preNewsBaseline,quietNewsWindow,observedSuffix} from './flowAnomalies.mjs';
import {summarizeWindow} from '../../../extension/footprint/orderFlow/analytics.mjs';
const minute=60000;
export const NEWS_FLOW_SYMBOLS=Object.freeze(['BTCUSDT','ETHUSDT','SOLUSDT']);
export const NEWS_FLOW_TIMEFRAMES=Object.freeze([
  {name:'5m',interval:'5',ms:5*minute},{name:'15m',interval:'15',ms:15*minute},
  {name:'1H',interval:'60',ms:60*minute},{name:'4H',interval:'240',ms:240*minute}
]);
export const NEWS_FLOW_CONFIG=Object.freeze({minimumMonitoringMinutes:15,maximumMonitoringMinutes:120,
  cooldownMinutes:10,consecutiveQuietWindows:3,baselineWindowMinutes:30,minBaselineMinutes:5,
  extendOnNewSignificantNews:true,tickMs:5000,retryMs:minute,persistEveryMs:30000,levelsRefreshMs:3600000,quietRatio:1.5,
  maxNewsAgeMs:15*minute,maxNewsPerSymbol:20,maxRecentEvents:4096});
const boundedText=(x,n)=>typeof x==='string'?x.slice(0,n):null;
const compactNews=e=>({eventId:e.eventId,publishedAt:e.publishedAt,priority:e.priority,
  title:boundedText(e.title??e.summary??e.text,500),category:boundedText(e.category,50),
  verificationStatus:boundedText(e.verificationStatus,50),affectedAssets:Array.isArray(e.affectedAssets)?e.affectedAssets.filter(x=>typeof x==='string').slice(0,20):[]});

/** Owner-bound news sessions use the existing collector/pool and anomaly
 * engine. No market data or external model is requested for LOW/MEDIUM
 * news. All dependency calls are injectable; activation is local and fast. */
export function createNewsFlowMonitor({pool,notify=async()=>{},onError=()=>{},
  levels=createPoiMarketData({timeframes:NEWS_FLOW_TIMEFRAMES,require4hAtr:false}).levels,
  now=Date.now,schedule=true,config={},onEnd=async()=>{}}={}){
  if(!pool?.forOwner)throw new TypeError('Shared flow pool required');
  const c={...NEWS_FLOW_CONFIG,...config};
  for(const key of ['minimumMonitoringMinutes','maximumMonitoringMinutes','cooldownMinutes','baselineWindowMinutes','minBaselineMinutes','consecutiveQuietWindows',
    'tickMs','retryMs','persistEveryMs','levelsRefreshMs','quietRatio','maxNewsAgeMs','maxNewsPerSymbol','maxRecentEvents']){
    if(!Number.isFinite(c[key])||c[key]<=0)throw new TypeError('Invalid news flow config: '+key);
  }
  if(c.minimumMonitoringMinutes>c.maximumMonitoringMinutes||c.minBaselineMinutes>c.baselineWindowMinutes||c.quietRatio<1||
    !Number.isSafeInteger(c.minBaselineMinutes)||!Number.isSafeInteger(c.baselineWindowMinutes)||!Number.isSafeInteger(c.consecutiveQuietWindows)||!Number.isSafeInteger(c.maxNewsPerSymbol)||!Number.isSafeInteger(c.maxRecentEvents))
    throw new TypeError('Invalid news flow configuration');
  const sessions=new Map(),eventIds=new Map(),completed=new Map();
  let timer=null,job=null,closed=false;
  const live=s=>!closed&&sessions.get(s.symbol)===s;
  function reportError(error,label){try{onError(error,label);}catch{/* logging must not stop monitoring */}}
  function queue(){
    if(!schedule||closed||timer||!sessions.size)return;
    timer=setTimeout(()=>{timer=null;void tick();},c.tickMs);timer.unref?.();
  }
  function pruneEvents(t){
    for(const [id,at] of eventIds)if(t-at>Math.max(c.maxNewsAgeMs,c.maximumMonitoringMinutes*minute))eventIds.delete(id);
  }
  /** Keep a degraded episode even if owner acquisition failed: the next
   * bounded retry reuses the event rather than requiring it to be re-admitted. */
  function open(s){
    s.lastStart=now();s.state=s.started?'RECONNECTING':'INITIALIZING';
    try{
      s.stream??=pool.forOwner('news:'+s.symbol);
      s.stream.start(s.symbol,5);s.started=true;s.error=null;
    }catch(error){s.state='DEGRADED';s.error='STREAM_START_FAILED';reportError(error,s.symbol);}
  }
  function streamState(s){
    try{return s.stream?.state()??{status:'IDLE',flow:null};}
    catch(error){s.error='STREAM_STATE_FAILED';reportError(error,s.symbol);return {status:'IDLE',flow:null};}
  }
  function requestLevels(s){
    if(!levels||s.levelJob||(s.lastLevelsAt!==null&&now()-s.lastLevelsAt<c.levelsRefreshMs))return;
    s.lastLevelsAt=now();
    s.levelJob=Promise.resolve().then(()=>live(s)?levels(s.symbol):null).then(value=>{
      if(live(s)){s.levels=value;s.levelError=null;}
    }).catch(error=>{
      if(live(s))s.levelError='LEVELS_UNAVAILABLE';reportError(error,s.symbol);
    }).finally(()=>{s.levelJob=null;});
  }
  function make(symbol,event,t){
    const s={symbol,stream:null,state:'INITIALIZING',startedAt:t,hardEnd:t+c.maximumMonitoringMinutes*minute,
      lastNewsAt:t,news:[event],lastAnomalyAt:null,lastObservedAt:null,baseline:null,
      quietCount:0,quietEnd:null,lastStart:null,started:false,error:null,levels:null,levelError:null,
      levelJob:null,lastLevelsAt:null,lastPersistAt:null,saveJob:null,notifyJob:null,events:[],lastSummary:null,flow:null,timeline:[]};
    s.gate=createOrderFlowEventGate({detect:()=>s.timeline});
    sessions.set(symbol,s);
    open(s);
    // If POI already owns this contract, real pre-publication observations may
    // be available immediately. New sockets necessarily have no baseline.
    try{s.baseline=preNewsBaseline(streamState(s).flow,event.publishedAt,c);}
    catch(error){s.error='BASELINE_UNAVAILABLE';reportError(error,s.symbol);}
    requestLevels(s);
    return s;
  }
  function activate(raw){
    const t=now();
    if(closed||!raw||!['HIGH','CRITICAL'].includes(raw.priority)||typeof raw.eventId!=='string'||
      raw.eventId.length<1||raw.eventId.length>200||!Number.isSafeInteger(raw.publishedAt)||
      raw.publishedAt<0||raw.publishedAt>t+5000||t-raw.publishedAt>c.maxNewsAgeMs)return {accepted:false,reason:'LOW_PRIORITY_OR_STALE'};
    pruneEvents(t);
    if(eventIds.has(raw.eventId))return {accepted:false,reason:'DUPLICATE'};
    while(eventIds.size>=c.maxRecentEvents)eventIds.delete(eventIds.keys().next().value);
    eventIds.set(raw.eventId,t);
    const event=compactNews(raw);
    for(const symbol of NEWS_FLOW_SYMBOLS){
      const s=sessions.get(symbol);
      if(!s){make(symbol,event,t);continue;}
      // Distinct news events, not duplicate messages, can interrupt quiet
      // cooldown. Never extend the physical episode past the fixed hard cap.
      if(s.news.some(n=>n.eventId===event.eventId))continue;
      s.news.push(event);if(s.news.length>c.maxNewsPerSymbol)s.news.shift();
      if(c.extendOnNewSignificantNews){s.lastNewsAt=t;s.quietCount=0;s.quietEnd=null;if(s.state==='COOLDOWN')s.state='ACTIVE';}
    }
    queue();return {accepted:true,symbols:[...NEWS_FLOW_SYMBOLS],
      degraded:[...sessions.values()].filter(s=>s.state==='DEGRADED').map(s=>s.symbol)};
  }
  function publicState(s){
    const st=streamState(s),flow=st.flow;
    return {symbol:s.symbol,state:s.state,startedAt:s.startedAt,hardEnd:s.hardEnd,
      news:s.news.slice(),lastNewsAt:s.lastNewsAt,lastAnomalyAt:s.lastAnomalyAt,lastObservationAt:s.lastObservedAt,
      streamStatus:st.status,flowStatus:flow?.status??null,flowReason:flow?.reason??null,
      preNewsBaseline:s.baseline?{observedMinutes:s.baseline.observedMinutes,requestedMinutes:s.baseline.requestedMinutes,observedUntil:s.baseline.observedUntil}:null,
      quietCount:s.quietCount,levelsCoverage:s.levels?.coverage??[],lastSummary:s.lastSummary,
      events:s.events.slice(),error:s.error,levelsError:s.levelError,saveError:st.saveError??null,retainedFrames:st.retainedFrames??null};
  }
  function finish(s,reason){
    if(sessions.get(s.symbol)!==s)return Promise.resolve();
    s.state='STOPPING';sessions.delete(s.symbol);
    try{s.stream?.stop();}catch(error){s.error='STREAM_STOP_FAILED';reportError(error,s.symbol);}
    const result={...publicState(s),state:'IDLE',endedAt:now(),endReason:reason};
    completed.set(s.symbol,result);
    // Persistence owns its final terminal snapshot; onEnd receives metadata
    // only and cannot prolong monitoring or re-arm a stopped stream.
    return Promise.resolve().then(()=>s.stream?.persist()).catch(error=>reportError(error,s.symbol))
      .then(()=>{const st=streamState(s);result.saveError=st.saveError??null;
        result.retainedFrames=st.retainedFrames??null;})
      .then(()=>onEnd(result)).catch(error=>reportError(error,s.symbol));
  }
  function capture(s,t){
    const state=streamState(s),flow=state.flow,frames=observedSuffix(flow?.frames);
    if(state.status!=='LIVE'||flow?.status!=='OBSERVING'||frames.length<1||frames.at(-1).endMs>t||t-frames.at(-1).endMs>30000)return null;
    s.lastObservedAt=frames.at(-1).endMs;
    const summary=summarizeWindow(frames,5);
    s.lastSummary=summary?{observedAt:summary.endMs,windowSec:5,priceEnd:summary.priceEnd,
      impactBps:summary.impactBps,buyVelocity:summary.buyVelocity,sellVelocity:summary.sellVelocity,
      deltaRatio:summary.deltaRatio,bookCoverage:summary.bookCoverage}:null;
    return flow;
  }
  async function check(s){
    if(!live(s))return;
    const t=now();
    if(t>=s.hardEnd){await finish(s,'MAX_DURATION');return;}
    requestLevels(s);
    const st=streamState(s);
    const flow=capture(s,t);
    if(!flow){
      s.quietCount=0;s.quietEnd=null;s.lastSummary=null;
      if(st.status==='CONNECTING'){s.state=s.lastObservedAt!==null?'RECONNECTING':'INITIALIZING';return;}
      s.state=st.status==='LIVE'?'BASELINE_COLLECTION':'DEGRADED';
      if(st.flow?.status==='INSUFFICIENT_DATA'||st.status==='STOPPED'||st.status==='IDLE'||
        (st.status==='LIVE'&&now()-(s.lastObservedAt??s.lastStart)>30000)){
        s.state='DEGRADED';
        if(s.lastStart===null||t-s.lastStart>=c.retryMs){open(s);}
      }
      return;
    }
    // A restart/discontinuity invalidates the consecutive quiet-count.
    if(s.flow!==flow.startedAt){s.flow=flow.startedAt;s.quietCount=0;s.quietEnd=null;}
    s.state=s.lastSummary===null||flow.frames.length<20?'BASELINE_COLLECTION':
      s.lastSummary.bookCoverage==='OBSERVED'?'ACTIVE':'DEGRADED';
    // Never attribute an observed pre-publication anomaly to this news; only
    // use pre-publication frames as measured baseline. Cooldown tracks evidence
    // even when a notification is suppressed by the delivery gate.
    const firstPublished=s.news[0].publishedAt;
    s.timeline=newsDetectorTimeline(flow,{zones:s.levels?.zones??[]}).map(row=>({...row,events:row.events.filter(e=>e.startMs>=firstPublished)}));
    const significant=s.timeline.flatMap(row=>row.events).filter(e=>e.timestamp<=t);
    const latest=significant.length?Math.max(...significant.map(e=>e.timestamp)):null;
    if(latest!==null&&(s.lastAnomalyAt===null||latest>s.lastAnomalyAt)){
      s.lastAnomalyAt=latest;s.quietCount=0;s.quietEnd=null;
    }
    // Save existing frames through the same shared stream and history store.
    // Network/Telegram notifications never hold up the physical collector.
    if(!s.saveJob&&(s.lastPersistAt===null||t-s.lastPersistAt>=c.persistEveryMs)){
      s.lastPersistAt=t;
      s.saveJob=Promise.resolve().then(()=>live(s)?s.stream.persist():null)
        .catch(error=>reportError(error,s.symbol)).finally(()=>{s.saveJob=null;});
    }
    if(!s.notifyJob){
      const events=s.gate.take(flow,t);
      if(events.length){
        s.events.push(...events);s.events=s.events.slice(-20);
        const isCurrent=()=>live(s);
        s.notifyJob=Promise.resolve().then(()=>isCurrent()?notify({symbol:s.symbol,events,session:flow,
          news:s.news.slice(),levels:s.levels,state:s.state,timeframeSec:300,isCurrent}):null)
          .catch(error=>reportError(error,s.symbol)).finally(()=>{s.notifyJob=null;});
      }
    }
    const quiet=quietNewsWindow(flow,s.baseline,t,c);
    const lastSignificant=Math.max(s.lastNewsAt,s.lastAnomalyAt??0);
    if(!quiet){s.quietCount=0;s.quietEnd=null;}
    else if(quiet.endMs!==s.quietEnd){
      if(!quiet.quiet||quiet.endMs<=lastSignificant){s.quietCount=0;s.quietEnd=quiet.endMs;}
      else {s.quietCount=quiet.endMs===s.quietEnd+minute?s.quietCount+1:1;s.quietEnd=quiet.endMs;}
    }
    if(s.quietCount>=c.consecutiveQuietWindows&&!s.notifyJob){
      s.state='COOLDOWN';
      if(t-s.startedAt>=c.minimumMonitoringMinutes*minute&&t-lastSignificant>=c.cooldownMinutes*minute){
        if(live(s))await finish(s,'NORMALIZED');return;
      }
    }
  }
  function tick(){
    if(job)return job;
    if(closed||!sessions.size)return Promise.resolve();
    job=Promise.allSettled([...sessions.values()].map(s=>check(s))).then(results=>{
      for(const r of results)if(r.status==='rejected')reportError(r.reason,'newsFlowTick');
    }).finally(()=>{job=null;queue();});
    return job;
  }
  async function stop(){
    closed=true;clearTimeout(timer);timer=null;
    const pendingTick=job;
    await Promise.allSettled([...sessions.values()].map(s=>finish(s,'MANUAL_STOP')));
    // A concurrent cap/normalization tick may already have removed the session from the map
    // while its final write/history callback is still executing. Await that finalization too.
    await pendingTick;
    // Slow network callbacks can finish later; isCurrent prevents late sends,
    // and no new starts are possible after closed=true.
  }
  function getReaction(symbol){
    const s=sessions.get(symbol);
    if(!s)return null;
    const output=publicState(s);
    if(!output.lastObservationAt||now()-output.lastObservationAt>30000||output.flowStatus!=='OBSERVING'||output.streamStatus!=='LIVE')return null;
    return output;
  }
  function session(symbol){
    const s=sessions.get(symbol);
    if(!s)return null;
    return capture(s,now());
  }
  return {activate,tick,stop,getReaction,session,status:()=>({state:closed?'STOPPED':'RUNNING',sessions:[...sessions.values()].map(publicState),
    completed:[...completed.values()]})};
}
