import test from 'node:test';
import assert from 'node:assert/strict';
import {performance,monitorEventLoopDelay} from 'node:perf_hooks';
import {createSharedFlowPool} from '../src/services/newsOrderFlow/flowPool.mjs';
import {createNewsFlowMonitor,NEWS_FLOW_SYMBOLS} from '../src/services/newsOrderFlow/flowMonitor.mjs';

const minute=60000,base=minute*100;
const pause=ms=>new Promise(r=>setTimeout(r,ms));
function makeFrame(t){
  const book=()=>({asks:Array.from({length:50},(_,i)=>[100+i*.01,10+i*.1]),bids:Array.from({length:50},(_,i)=>[99-i*.01,10+i*.1])});
  return {startMs:t,endMs:t+1000,quality:'OBSERVED',bookCoverage:'OBSERVED',buy:10,sell:10,delta:0,cvd:0,
    trades:2,specialVolume:0,open:100,high:100,low:100,close:100,priceStart:100,priceEnd:100,
    levels:[{price:100,buy:10,sell:10,buyCount:1,sellCount:1}],bookStart:book(),bookEnd:book()};
}
function fixture(config={}){
  let t=base,starts=0,stops=0,writes=0,notifications=0;
  const streams=new Map();
  const pool=createSharedFlowPool({streamFactory:()=>{
    let state={status:'IDLE'};
    return {start(symbol,intervalMin){starts++;state={symbol,intervalMin,status:'LIVE',flow:null};streams.set(symbol,this);},
      stop(){stops++;state={...state,status:'STOPPED',flow:state.flow?{...state.flow,status:'INSUFFICIENT_DATA',reason:'DISCONNECTED'}:null};},
      state:()=>state,addInterval(){},removeInterval(){},update(flow){state={...state,flow};}};
  },store:{async append(){writes++;return {frames:900};}}});
  const m=createNewsFlowMonitor({pool,schedule:false,now:()=>t,levels:null,notify:()=>notifications++,config});
  return {m,pool,streams,advance(ms){t+=ms;},event(id){return {eventId:id,priority:'HIGH',publishedAt:t};},
    metrics:()=>({starts,stops,writes,notifications,poolRemaining:pool.status().length})};
}
const round=x=>+x.toFixed(2),mib=x=>round(x/2**20);
for(const count of [10,50,100,500]){
  test('bounded news flow benchmark '+count+' events with 3 full-depth synthetic rings',async t=>{
    global.gc?.();const before=process.memoryUsage();
    const f=fixture(),frames=new Map(NEWS_FLOW_SYMBOLS.map(symbol=>[symbol,Array.from({length:900},(_,i)=>makeFrame(base+i*1000))]));
    const fixtureHeap=process.memoryUsage().heapUsed;
    const lag=monitorEventLoopDelay({resolution:10});lag.enable();
    await pause(20);
    const cpu0=process.cpuUsage(),started=performance.now();
    for(let i=0;i<count;i++)assert.equal(f.m.activate(f.event('event-'+i)).accepted,true);
    const activateMs=performance.now()-started;
    assert.equal(f.pool.status().length,3);
    f.advance(900000);
    for(const symbol of NEWS_FLOW_SYMBOLS)f.streams.get(symbol).update({symbol,startedAt:base-1,
      exchange:'Bybit',market:'linear',volumeUnit:'BASE',status:'OBSERVING',reason:null,frames:frames.get(symbol)});
    const startTick=performance.now();await f.m.tick();await new Promise(r=>setImmediate(r));
    const tickMs=performance.now()-startTick,cpu=process.cpuUsage(cpu0),active=process.memoryUsage();
    await pause(20);lag.disable();
    await f.m.stop();assert.deepEqual(f.metrics(),{starts:3,stops:3,writes:48,notifications:0,poolRemaining:0});
    frames.clear();f.streams.clear();global.gc?.();
    t.diagnostic(JSON.stringify({count,activateMs:round(activateMs),tickMs:round(tickMs),
      cpuMs:round((cpu.user+cpu.system)/1000),lagMaxMs:round(lag.max/1e6),
      heapBeforeMiB:mib(before.heapUsed),fixtureHeapMiB:mib(fixtureHeap),heapActiveMiB:mib(active.heapUsed),
      heapAfterGcMiB:mib(process.memoryUsage().heapUsed),rssActiveMiB:mib(active.rss),forcedGc:Boolean(global.gc),
      ...f.metrics()}));
    // Wall/CPU/RAM numbers are diagnostics only; not production SLAs or assertions.
  });
}
test('sixty virtual minutes of repeated bounded episodes leave no pool ownership',async()=>{
  const f=fixture({minimumMonitoringMinutes:1,maximumMonitoringMinutes:1,cooldownMinutes:1});
  for(let i=0;i<60;i++){
    assert.equal(f.m.activate(f.event('cycle-'+i)).accepted,true);
    assert.equal(f.pool.status().length,3);
    f.advance(minute);await f.m.tick();
    assert.equal(f.pool.status().length,0);
  }
  await f.m.stop();assert.equal(f.metrics().starts,180);assert.equal(f.metrics().stops,180);
});
