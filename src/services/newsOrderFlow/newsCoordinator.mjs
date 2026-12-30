import {createNewsEventJournal} from './newsEventJournal.mjs';

const significant=e=>e.actionable===true&&['HIGH','CRITICAL'].includes(e.priority);
/** Admit news synchronously with a durable dedup key, then activate observation; isolate native LLM queue. */
export function createNewsCoordinator({classify,monitor,analyze=null,authorizeModelContent=()=>false,journal=createNewsEventJournal(),now=Date.now,
  maxPending=24,maxPerHour=3,maxPerDay=8,maxAgeMs=15*60_000,analysisTimeoutMs=240_000,shutdownWaitMs=5000,onError=()=>{},onResult=()=>{}}={}){
  if(typeof classify!=='function'||typeof monitor?.activate!=='function'||typeof monitor?.stop!=='function'||![maxPending,maxPerHour,maxPerDay,maxAgeMs,analysisTimeoutMs,shutdownWaitMs].every(x=>Number.isSafeInteger(x)&&x>0))throw new TypeError('NEWS_COORDINATOR_CONFIG');
  const jobs=[],starts=[];let closed=false,worker=null,active=null,inFlight=0,accepted=0,duplicates=0,ignored=0,failed=0,analysisStarts=0,dropped=0;
  const assets=e=>[...new Set(e.nativeAssets??[])].filter(x=>/^[A-Z0-9]{2,12}$/.test(x)).slice(0,3);
  function logResult(result){if(closed)return;try{onResult(result);}catch{}}
  function pump(){
    if(worker||closed||!analyze||!jobs.length)return;
    // Serialized promises bound actual work, not just timer wrappers. A stuck adapter degrades this queue but cannot spawn unbounded LLM requests.
    worker=(async()=>{
      while(!closed&&jobs.length){
        const j=jobs.shift();const time=now();
        while(starts.length&&time-starts[0]>=86400000)starts.shift();
        const lastHour=starts.filter(t=>time-t<3600000).length;
        if(time-j.event.publishedAt>maxAgeMs||time<j.event.publishedAt||lastHour>=maxPerHour||starts.length>=maxPerDay){dropped++;logResult({asset:j.asset,status:'SKIPPED_AGE_OR_BUDGET'});continue;}
        starts.push(time);analysisStarts++;const ctrl=new AbortController();active=ctrl;
        const timer=setTimeout(()=>ctrl.abort(new Error('NEWS_ANALYSIS_TIMEOUT')),analysisTimeoutMs);timer.unref?.();
        try{const result=await analyze({...j,signal:ctrl.signal});logResult({asset:j.asset,status:ctrl.signal.aborted?'CANCELLED':result?.status??'UNKNOWN'});}
        catch{failed++;logResult({asset:j.asset,status:ctrl.signal.aborted?'CANCELLED':'UNAVAILABLE'});}
        finally{clearTimeout(timer);active=null;}
      }
    })().catch(()=>{failed++;}).finally(()=>{worker=null;if(!closed&&jobs.length)pump();});
  }
  /** Return only after admission/flow activation; queue capacity never silently advances the caller's durable cursor. */
  async function onPost(post,{signal}={}){
    signal?.throwIfAborted();
    if(closed)throw new Error('NEWS_COORDINATOR_STOPPED');
    if(inFlight>=maxPending)throw new Error('NEWS_ADMISSION_BUSY');
    inFlight++;
    try{
      const e=classify(post,{now:now()});
      if(!significant(e)){ignored++;return {status:'IGNORED'};}
      // Same normalized event across channels shares one admission. A feed's edit can only re-trigger if its content is genuinely different.
      const key=e.eventFingerprint??e.revisionId??e.eventId;
      if(typeof key!=='string'||!key)throw new Error('NEWS_MISSING_ID');
      const keys=['event:'+key,...(e.messageStoryFingerprint?['story:'+e.messageStoryFingerprint]:[])];
      const transactional=typeof journal.claim==='function';
      const admitted=transactional?await journal.claim(keys):journal.reserveMany?await journal.reserveMany(keys):await journal.reserve(keys[0]);
      if(!admitted){duplicates++;return {status:'DUPLICATE'};}
      // No raw post persistence or model call here; the market monitor retains only bounded event metadata and excerpt.
      const {text:ignoredText,...metadata}=e;
      const event={...metadata,sourceEventId:e.eventId,eventId:key,summary:Array.from(String(post.text??'')).slice(0,500).join('')};
      try{
        signal?.throwIfAborted();if(closed)throw new Error('NEWS_COORDINATOR_STOPPED');
        const activation=await monitor.activate(event);
        if(transactional)await journal.commit(keys);
        if(activation?.accepted===false){logResult({status:activation.reason??'FLOW_NOT_ACCEPTED'});return {status:'FLOW_NOT_ACCEPTED'};}accepted++;
      }catch{
        failed++;try{onError('NEWS_FLOW_ACTIVATION_FAILED');}catch{}
        if(transactional){await journal.abort(keys);throw new Error('NEWS_FLOW_RETRY_REQUIRED');}
        return {status:'FLOW_FAILED'};
      }
      // Telegram's API terms prohibit use of arbitrary channel content for AI deployment.
      // Explicit runtime authorization must come from an independently verified, scoped source policy, not post fields or a blanket env switch.
      let permitted=false;
      if(analyze&&!closed){try{permitted=await authorizeModelContent({event,post})===true;}catch{permitted=false;}}
      if(analyze&&!permitted)logResult({status:'MODEL_CONTENT_NOT_AUTHORIZED'});
      if(analyze&&permitted&&!closed){
        for(const asset of assets(e)){
          if(jobs.length>=maxPending){dropped++;logResult({asset,status:'SKIPPED_QUEUE_LIMIT'});continue;}
          jobs.push({event,post:{channelId:post.channelId,messageId:post.messageId,publishedAt:post.publishedAt,editedAt:post.editedAt??null,idempotencyKey:post.idempotencyKey,
            text:Array.from(String(post.text??'')).slice(0,4096).join(''),sourceUrl:post.sourceUrl??null},asset});
        }
        pump();
      }
      return {status:'ACCEPTED',event};
    }finally{inFlight--;}
  }
  return {onPost, status:()=>({closed,inFlight,queued:jobs.length,analysisActive:!!active,accepted,duplicates,ignored,failed,analysisStarts,dropped}),
    drain:async()=>{while(worker)await worker;},
    /** Stop only our queue/monitor owners. In-flight model signal is cancelled, no new jobs may begin. */
    async stop(){
      closed=true;jobs.length=0;active?.abort(new Error('NEWS_STOPPED'));await monitor.stop();
      const pending=worker;if(!pending)return {analysisSettled:true};
      let timer;try{
        const settled=await Promise.race([pending.then(()=>true,()=>true),new Promise(resolve=>{timer=setTimeout(()=>resolve(false),shutdownWaitMs);})]);
        if(!settled){try{onError('NEWS_ANALYSIS_SHUTDOWN_PENDING');}catch{}}
        return {analysisSettled:settled};
      }finally{clearTimeout(timer);}
    }};
}
