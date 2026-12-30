// Real wall-clock synthetic lifecycle soak. No live web sockets, API keys, DB or LLM.
import {performance,monitorEventLoopDelay} from 'node:perf_hooks';
import {createSharedFlowPool} from '../src/services/newsOrderFlow/flowPool.mjs';
import {createNewsFlowMonitor} from '../src/services/newsOrderFlow/flowMonitor.mjs';
const duration=Number(process.argv[2]??900);if(!Number.isFinite(duration)||duration<1||duration>3600)throw Error('duration seconds 1–3600');
const began=performance.now(),lag=monitorEventLoopDelay({resolution:20});lag.enable();
let sockets=0,opens=0,closes=0,subscriptions=0,cycles=0,peak=0,starts=0,ends=0,errors=0,peakHeap=0,peakRss=0;
class MockSocket {
  constructor(){this.readyState=0;sockets++;opens++;peak=Math.max(peak,sockets);queueMicrotask(()=>{if(this.readyState!==0)return;this.readyState=1;this.onopen?.();this.onmessage?.({data:JSON.stringify({op:'subscribe',success:true})});});}
  send(json){const m=JSON.parse(json);if(m.op==='subscribe')subscriptions+=m.args.length;}
  close(){if(this.readyState>=2)return;this.readyState=3;sockets--;closes++;this.onclose?.();}
}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));const since=()=>Math.round(performance.now()-began);
const baseHeap=process.memoryUsage().heapUsed;
while(since()<duration*1000){
  const pool=createSharedFlowPool({WebSocketImpl:MockSocket,store:{async append(){return {accepted:true,frames:0};}}});
  let t=Date.now();const poi=pool.forOwner('poi');poi.start('BTCUSDT',1);
  const monitor=createNewsFlowMonitor({pool,now:()=>t,schedule:true,config:{tickMs:100,minimumMonitoringMinutes:1,maximumMonitoringMinutes:1},levels:async()=>({zones:[],coverage:[]}),
    onError:()=>errors++,onEnd:()=>ends++});
  monitor.activate({eventId:'cycle-'+cycles,publishedAt:t,priority:'HIGH',title:'synthetic'});starts++;
  if(pool.status().length!==3)throw Error('bad stream count');await sleep(300);
  t+=61000;await monitor.tick();await monitor.stop();
  if(pool.status().length!==1||sockets!==1)throw Error('shared owner prematurely stopped or leaked');
  poi.stop();await poi.persist();if(pool.status().length||sockets)throw Error('leaked stream');
  cycles++;if(cycles%20===0){global.gc?.();const m=process.memoryUsage();peakHeap=Math.max(peakHeap,m.heapUsed);peakRss=Math.max(peakRss,m.rss);if(cycles%100===0)console.log(JSON.stringify({checkpoint:true,elapsedMs:since(),cycles,opens,closes,sockets,heapBytes:m.heapUsed,rssBytes:m.rss,errors}));}
  await sleep(Math.min(700,Math.max(1,duration*1000-since())));
}
global.gc?.();lag.disable();console.log(JSON.stringify({complete:true,requestedSeconds:duration,elapsedMs:since(),cycles,opens,closes,subscriptions,peakSockets:peak,remainingSockets:sockets,newsStarts:starts,newsEnds:ends,errors,baseHeapBytes:baseHeap,finalHeapBytes:process.memoryUsage().heapUsed,peakSampleHeapBytes:peakHeap,peakSampleRssBytes:peakRss,eventLoopMaxMs:lag.max/1e6}));
if(opens!==closes||sockets!==0||ends!==starts*3||errors)process.exitCode=1;
