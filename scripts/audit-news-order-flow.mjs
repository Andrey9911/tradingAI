// Offline performance probe, no real Telegram, model, database or Bybit connections.
import {performance,monitorEventLoopDelay} from 'node:perf_hooks';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createNewsEventJournal} from '../src/services/newsOrderFlow/newsEventJournal.mjs';
import {createNewsCoordinator} from '../src/services/newsOrderFlow/newsCoordinator.mjs';
import {classifyNews} from '../src/services/newsOrderFlow/newsClassifier.mjs';
import {createNewsFlowMonitor} from '../src/services/newsOrderFlow/flowMonitor.mjs';
import {createSharedFlowPool} from '../src/services/newsOrderFlow/flowPool.mjs';
const time=1798600000000;const disk=process.argv.includes('--disk'),dir=disk?await mkdtemp(path.join(tmpdir(),'news-benchmark-')):null;
try{for(const n of [10,50,100,500]){
  let starts=0,stops=0,levelFetches=0,notices=0,journalWrites=0,dbCalls=0,modelCalls=0;
  const keyset=new Set();
  const journalFile=disk?path.join(dir,`ledger-${n}.json`):null;
  const journal=disk?createNewsEventJournal({file:journalFile,now:()=>time}):{async reserveMany(keys){const dup=keys.some(k=>keyset.has(k));for(const k of keys){if(!keyset.has(k))journalWrites++;keyset.add(k);}return !dup;}};
  const pool=createSharedFlowPool({store:{async append(){dbCalls++;return {frames:0};}},streamFactory:()=>{
    let symbol=null,open=false;return {start(s){symbol=s;open=true;starts++;},stop(){if(open){open=false;stops++;}},addInterval(){},removeInterval(){},state:()=>({symbol,status:open?'LIVE':'STOPPED',flow:null})};
  }});
  const monitor=createNewsFlowMonitor({pool,now:()=>time,schedule:false,levels:async()=>{levelFetches++;return {zones:[],coverage:[]};},notify:async()=>{notices++;}});
  const c=createNewsCoordinator({classify:classifyNews,monitor,journal,now:()=>time,analyze:async()=>{modelCalls++;}});
  const delay=monitorEventLoopDelay({resolution:10});delay.enable();await new Promise(r=>setTimeout(r,25));delay.reset();
  const before=process.memoryUsage().rss,cpu=process.cpuUsage(),start=performance.now();
  const latencies=[];for(let i=0;i<n;i++){
    // 20% repeated one significant publication; 30% fresh significant; remainder ordinary and rumors.
    const text=i%10<2?'Solana network outage confirmed':i%10<5?'Solana network outage confirmed incident '+i:i%10<8?'Market commentary ordinary post '+i:'Rumor: SEC will approve Bitcoin ETF '+i;
    const t=performance.now();await c.onPost({channelId:String(1+i%3),messageId:i+1,text,publishedAt:time,receivedAt:time});latencies.push(performance.now()-t);
    if(i%10===9)await new Promise(r=>setImmediate(r));
  }
  await monitor.tick();const elapsed=performance.now()-start,used=process.cpuUsage(cpu),peakSockets=pool.status().length,status=c.status();
  await c.stop();await new Promise(r=>setTimeout(r,20));delay.disable();latencies.sort((a,b)=>a-b);
  if(disk)journalWrites=JSON.parse(await readFile(journalFile,'utf8')).records.length;
  console.log(JSON.stringify({n,disk,elapsedMs:+elapsed.toFixed(2),p95AdmissionMs:+latencies[Math.ceil(n*.95)-1].toFixed(3),cpuMs:+((used.user+used.system)/1000).toFixed(2),rssDeltaBytes:process.memoryUsage().rss-before,
    eventLoopMaxMs:+(delay.max/1e6).toFixed(3),accepted:status.accepted,duplicates:status.duplicates,ignored:status.ignored,inFlight:status.inFlight,queue:status.queued,modelCalls,levelFetches,journalKeys:journalWrites,storeCalls:dbCalls,notices,peakSockets,starts,stops,remaining:pool.status().length}));
}}finally{if(dir)await rm(dir,{recursive:true,force:true});}
