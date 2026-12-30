import WebSocket from 'ws';
import {z} from 'zod';
import {createPoiGate} from '../../extension/footprint/orderFlow/poiGate.mjs';
import {startFootprint,stopFootprint,footprintState} from '../../extension/footprint/socket.mjs';
import {createPoiMarketData} from './poiFlowLevels.mjs';
import {orderFlowStore} from './orderFlowStore.mjs';
import {createOrderFlowEventGate} from './orderFlowEventGate.mjs';

export const poiWatchSchema=z.object({
  symbol:z.string().regex(/^[A-Z0-9]{2,20}USDT$/),
  intervalMin:z.number().int().refine(x=>[1,3,5,15,30,60,120,240,360,720,1440].includes(x)),
  approachAtr:z.number().finite().min(.05).max(2).default(.5)
}).strict();
const defaultStream={start:(symbol,intervalMin)=>startFootprint(symbol,intervalMin,{WebSocketImpl:WebSocket}),stop:stopFootprint,state:footprintState};
/** One opted-in owner watch, independent of the browser. Cheap ticker REST while
 * armed, heavy public socket only within a confirmed structural POI episode.
 * No trading endpoints, no private API keys, no LLM, no automatic watch on boot. */
export function createPoiFlowMonitor({notify,notifyEvents=null,eventGateFactory=createOrderFlowEventGate,market=createPoiMarketData(),stream=defaultStream,store=orderFlowStore,now=Date.now,
  pollMs=30000,levelsMs=3600000,levelsRetryMs=300000,levelsMaxAgeMs=21600000,
  retryMs=60000,maxEpisodeMs=3600000,schedule=true}={}){
  let watch=null,timer=null,job=null,generation=0,lastSpec=null;
  let saved=null,saving=null,eventJob=null;
  async function persist(){
    // Shared ownership centrally serializes physical-session writes. The
    // stopped owner can still await its final batch without stopping partners.
    if(stream.persist){
      await stream.persist();
      if(watch)watch.saveError=stream.state().saveError??null;
      return;
    }
    // A caller asking to persist while another write is in flight may have
    // observed newer frames or a terminal disconnect. Re-read after that write.
    if(saving){await saving;return persist();}

    const flow=stream.state().flow;
    if(!flow?.frames?.length)return;
    const key=flow.symbol+':'+flow.startedAt;
    const after=saved?.key===key?saved.endMs:0;
    const frames=flow.frames.filter(f=>f.endMs>after);
    if(!frames.length&&saved?.status===flow.status)return;
    saving=(async()=>{
      try{
        const {symbol,exchange,market,volumeUnit,startedAt,status,reason}=flow;
        for(let i=0;i<Math.max(1,frames.length);i+=60){
          const part=frames.slice(i,i+60);
          await store.append({symbol,exchange,market,volumeUnit,startedAt,status,reason,frames:part});
          saved={key,endMs:part.at(-1)?.endMs??after,status};
        }
        if(watch)watch.saveError=null;
      }catch{if(watch)watch.saveError='Не удалось сохранить историю Order Flow.';}
      finally{saving=null;}
    })();
    return saving;
  }
  function status(){
    if(!watch)return {status:'IDLE',watch:null,intervalMin:lastSpec?.intervalMin};
    const s=stream.state(),same=s.symbol===watch.spec.symbol&&watch.hasStream;
    const {spec,phase,price,priceAt,levels,near,error,saveError,notification,episodeStarted}=watch;
    return {symbol:spec.symbol,intervalMin:spec.intervalMin,status:phase,watch:{...spec,phase,price,priceAt,near,notification,episodeStarted,
      coverage:levels?.coverage??[],zoneCount:levels?.zones?.length??0,error,eventNotification:watch.eventNotification??null,streamStatus:same?s.status:'IDLE'},snapshot:same?s.snapshot:null,
      flow:same&&s.flow?{...s.flow,frames:s.flow.frames.slice(-900)}:null,flowSaveError:saveError};
  }
  async function stop(){
    ++generation;clearTimeout(timer);timer=null;
    const old=watch;watch=null;
    if(old?.hasStream){stream.stop();await persist();}
    return status();
  }
  function queue(g){
    if(!schedule||g!==generation||!watch)return;
    clearTimeout(timer);
    timer=setTimeout(()=>{if(g===generation)void tick();},pollMs);timer.unref?.();
  }
  async function arm(input){
    const spec=poiWatchSchema.parse(input);
    if(watch&&Object.keys(spec).every(k=>watch.spec[k]===spec[k]))return status();
    const stopping=stop();const expected=generation;await stopping;
    if(generation!==expected)return status();
    const g=++generation;lastSpec=spec;
    watch={spec,gate:createPoiGate({approachAtr:spec.approachAtr}),phase:'ARMED',levels:null,levelsAt:0,levelsAttempt:null,price:null,priceAt:null,near:null,
      notification:null,error:null,saveError:null,hasStream:false,lastStart:null,episodeStarted:null,episodeCapped:false,eventGate:null,eventNotification:null};
    if(schedule)queue(g); // first price and levels immediately, no need to wait 30s
    if(schedule)void tick();
    return status();
  }
  async function run(g,w){
    const live=()=>generation===g&&watch===w;
    if(w.hasStream)await persist();if(!live())return;
    if(w.levelsAttempt===null||now()-w.levelsAttempt>=(w.levels?levelsMs:levelsRetryMs)){
      w.levelsAttempt=now();
      try{const value=await market.levels(w.spec.symbol);if(!live())return;w.levels=value;w.levelsAt=now();w.levelError=null;}
      catch{if(!live())return;w.levelError='Не удалось обновить POI-зоны.';if(w.levels)w.levelsAttempt=now()-levelsMs+levelsRetryMs;}
    }
    let quote=null;
    try{quote=await market.price(w.spec.symbol);if(!live())return;w.error=w.levelError??null;}
    catch{if(!live())return;w.error='Нет свежей цены Bybit.';}
    if(w.levels&&now()-w.levelsAt>levelsMaxAgeMs)w.levels=null;
    if(quote){w.price=quote.price;w.priceAt=quote.priceAt;}
    const decision=w.gate.step({price:quote?.price,priceAt:quote?.priceAt,now:now(),atr:w.levels?.atr,zones:w.levels?.zones});
    if(decision.nearest)w.near={...decision.nearest,entryDistance:decision.entry,exitDistance:decision.exit};
    if(decision.action==='START'){
      w.episodeStarted=now();w.episodeCapped=false;w.lastStart=null;w.notification='PENDING';
      w.eventGate=eventGateFactory();w.eventNotification=null;
      const z=decision.nearest.zone;
      // Initiate stream immediately; notification is a single best-effort attempt
      // for this episode, not retried blindly after an uncertain send.
      try{stream.start(w.spec.symbol,w.spec.intervalMin);w.lastStart=now();w.hasStream=true;}catch{w.lastStart=now();w.error='Не удалось открыть публичный поток.';}
      w.phase='COLLECTING';
      try{await notify({symbol:w.spec.symbol,price:w.price,zone:z,distance:decision.nearest.distance,approachAtr:w.spec.approachAtr});if(live())w.notification='SENT';}
      catch{if(live())w.notification='FAILED';}
      if(!live())return;
    }else if(decision.action==='STOP'||decision.action==='PAUSE'){
      if(w.hasStream){stream.stop();await persist();if(!live())return;}
      if(decision.action==='STOP'){w.episodeStarted=null;w.episodeCapped=false;w.phase='ARMED';}
      else w.phase='PAUSED';
    }else if(!decision.active){
      w.phase=w.levels?.zones?.length&&quote?'ARMED':'WAITING_DATA';
    }
    if(!live())return;
    if(decision.active&&!decision.paused&&decision.reason!=='INSUFFICIENT_DATA'){
      if(now()-w.episodeStarted>=maxEpisodeMs){
        if(!w.episodeCapped){w.episodeCapped=true;stream.stop();await persist();if(!live())return;}
        w.phase='COOLDOWN';
      }else if(!w.episodeCapped){
        const s=stream.state();
        // Socket expires after a bounded burst. Save before a separate session;
        // never join CVD across a disconnect or send another episode notice.
        if((!w.hasStream||s.status==='STOPPED'||s.flow?.status==='INSUFFICIENT_DATA')&&
          (w.lastStart===null||now()-w.lastStart>=retryMs)){
          if(w.hasStream){stream.stop();await persist();if(!live())return;}
          try{stream.start(w.spec.symbol,w.spec.intervalMin);w.hasStream=true;}catch{w.error='Не удалось переподключить поток.';}
          w.lastStart=now();
        }
        w.phase='COLLECTING';
      }
    }
    if(live()&&w.phase==='COLLECTING'&&decision.active&&!decision.paused&&decision.reason!=='INSUFFICIENT_DATA'&&w.hasStream&&w.eventGate&&notifyEvents&&!eventJob){
      const s=stream.state(),flow=s.status==='LIVE'?s.flow:null;
      if(flow&&flow.symbol===w.spec.symbol){
        const events=w.eventGate.take(flow,now());
        if(events.length){
          const episode=w.episodeStarted;
          const isCurrent=()=>live()&&w.episodeStarted===episode&&w.phase==='COLLECTING';
          w.eventNotification='PENDING';
          // Slow local screenshot rendering must not delay the price/POI loop.
          eventJob=Promise.resolve().then(()=>isCurrent()?notifyEvents({session:flow,events,
            timeframeSec:[1,5,15].includes(w.spec.intervalMin)?w.spec.intervalMin*60:300,isCurrent}):null)
            .then(result=>{if(isCurrent())w.eventNotification=result===false?'FAILED':'SENT';})
            .catch(()=>{if(isCurrent())w.eventNotification='FAILED';})
            .finally(()=>{eventJob=null;});
        }
      }
    }
  }
  async function reportSession(symbol=null){
    // Snapshot currently observed data first; after stop use the last saved session.
    const s=stream.state(),flow=s.flow;
    const requested=symbol??watch?.spec.symbol??null;
    if(flow?.frames?.length&&(!requested||flow.symbol===requested))return flow;
    return store.read(requested);
  }
  function tick(){
    if(!watch)return Promise.resolve();
    if(job)return job;
    const g=generation,w=watch;
    job=run(g,w).catch(()=>{if(watch===w)w.error='Ошибка проверки POI.';}).finally(()=>{job=null;if(watch)queue(generation);});
    return job;
  }
  return {arm,stop,tick,status,persist,reportSession};
}
