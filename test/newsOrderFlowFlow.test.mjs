import test from 'node:test';
import assert from 'node:assert/strict';
import {createSharedFlowPool} from '../src/services/newsOrderFlow/flowPool.mjs';
import {createNewsFlowMonitor,NEWS_FLOW_SYMBOLS,NEWS_FLOW_TIMEFRAMES} from '../src/services/newsOrderFlow/flowMonitor.mjs';
import {newsDetectorTimeline,preNewsBaseline,quietNewsWindow,relateLevel} from '../src/services/newsOrderFlow/flowAnomalies.mjs';
import {createFlowCollector,normalizeBybitMessage} from '../extension/footprint/orderFlow/collector.mjs';
import {analyzeAt,replayFrames} from '../extension/footprint/orderFlow/analytics.mjs';
import {createPoiMarketData} from '../src/services/poiFlowLevels.mjs';
import {createPoiFlowMonitor} from '../src/services/poiFlowMonitor.mjs';

const base=60*60*1000;
const book={asks:[[100,100],[101,100],[102,100]],bids:[[99,100],[98,100],[97,100]]};
const largeBook={asks:[[100,1000],[101,5],[102,5]],bids:[[99,1000],[98,5],[97,5]]};
function frame(t,{buy=10,sell=10,price=100,start=price,bookCoverage='OBSERVED',l2=book}={}){
  return {startMs:t,endMs:t+1000,quality:'OBSERVED',bookCoverage,buy,sell,trades:2,specialVolume:0,
    delta:buy-sell,cvd:0,open:price,close:price,high:price,low:price,priceStart:start,priceEnd:price,
    levels:[{price,buy,sell,buyCount:1,sellCount:1}],bookStart:bookCoverage==='OBSERVED'?l2:null,
    bookEnd:bookCoverage==='OBSERVED'?l2:null};
}
function flow(symbol,t,count=300,options={}){
  return {symbol,startedAt:t-count*1000-1,status:'OBSERVING',reason:null,exchange:'Bybit',market:'linear',
    volumeUnit:'BASE',frames:Array.from({length:count},(_,i)=>frame(t-(count-i)*1000,options))};
}
function fakePhysical(){
  const streams=[],metrics={starts:0,stops:0,subscriptions:0};
  function factory(){
    let state={status:'IDLE'};
    const views=new Set();
    const obj={
      start(symbol,intervalMin,{intervals=[intervalMin]}={}){metrics.starts++;metrics.subscriptions+=2;
        views.clear();for(const i of intervals)views.add(i);
        state={symbol,intervalMin,status:'LIVE',flow:null};},
      stop(){if(state.status==='LIVE'||state.status==='CONNECTING')metrics.stops++;
        state={...state,status:'STOPPED',flow:state.flow?{...state.flow,status:'INSUFFICIENT_DATA',reason:'DISCONNECTED'}:null};},
      addInterval(i){views.add(i);},removeInterval(i){views.delete(i);},
      state(intervalMin=state.intervalMin){return {...state,intervalMin,viewAvailable:views.has(intervalMin)};},
      update(f){state={...state,flow:f};},
      disconnect(){state={...state,status:'STOPPED',flow:state.flow?{...state.flow,status:'INSUFFICIENT_DATA',reason:'DISCONNECTED'}:null};},
    };
    streams.push(obj);return obj;
  }
  return {factory,metrics,streams,get(symbol){return streams.filter(x=>x.state().symbol===symbol).at(-1);}};
}
function mockStore(){
  const batches=[];return {batches,async append(x){batches.push(x);return {accepted:true,frames:x.frames.length};}};
}
function setup({config={},notify,onEnd,schedule=false,levels=async()=>({zones:[],coverage:[]})}={}){
  let t=base;const physical=fakePhysical(),store=mockStore();
  const pool=createSharedFlowPool({streamFactory:physical.factory,store});
  const m=createNewsFlowMonitor({pool,now:()=>t,schedule,config,levels,notify,onEnd});
  const event=(id='one',extra={})=>({eventId:id,priority:'HIGH',publishedAt:t,title:'News',...extra});
  return {m,pool,physical,store,event,time(value){t=value;},now:()=>t};
}

test('same socket reused by owner views; independent symbols; last lease stops actual WebSocket',async()=>{
  const sockets=[];
  class Socket{
    constructor(url){this.url=url;this.readyState=0;this.sent=[];sockets.push(this);}
    send(s){this.sent.push(JSON.parse(s));}
    close(){this.readyState=3;this.onclose?.();}
    open(){this.readyState=1;this.onopen();this.message({op:'subscribe',success:true});}
    message(value){this.onmessage?.({data:JSON.stringify(value)});}
  }
  const pool=createSharedFlowPool({WebSocketImpl:Socket,store:mockStore()});
  const poi=pool.forOwner('poi'),btc=pool.forOwner('news:BTCUSDT'),eth=pool.forOwner('news:ETHUSDT'),sol=pool.forOwner('news:SOLUSDT');
  try{
    btc.start('BTCUSDT',5);sockets[0].open();
    poi.start('BTCUSDT',1);
    eth.start('ETHUSDT',5);sockets[1].open();sol.start('SOLUSDT',5);sockets[2].open();
    assert.equal(sockets.length,3);assert.equal(pool.status().length,3);
    const ts=Date.now();
    sockets[0].message({topic:'publicTrade.BTCUSDT',data:[{s:'BTCUSDT',T:ts,S:'Buy',v:'3',p:'100',i:'unique'}]});
    assert.equal(poi.state().snapshot.intervalMin,1);
    assert.equal(btc.state().snapshot.intervalMin,5);
    assert.equal(poi.state().snapshot.rows[0].buy,3);
    assert.equal(btc.state().snapshot.rows[0].buy,3);
    assert.deepEqual(sockets[0].sent,[{op:'subscribe',args:['publicTrade.BTCUSDT','orderbook.50.BTCUSDT']}]);
    poi.stop();await poi.persist();assert.equal(sockets[0].readyState,1);
    btc.stop();await btc.persist();assert.equal(sockets[0].readyState,3);
  }finally{for(const s of [poi,btc,eth,sol]){s.stop();await s.persist();}}
  assert.equal(pool.status().length,0);assert.ok(sockets.every(s=>s.readyState===3));
});

test('same-symbol pool writes only new frames and flushes final status after a blocked save',async()=>{
  const f=fakePhysical();let release;const unblock=new Promise(r=>release=r),batches=[];
  const pool=createSharedFlowPool({streamFactory:f.factory,store:{async append(x){batches.push(x);if(batches.length===1)await unblock;return {frames:x.frames.length};}}});
  const a=pool.forOwner('poi'),b=pool.forOwner('news:BTCUSDT');
  a.start('BTCUSDT',1);b.start('BTCUSDT',5);
  const first=flow('BTCUSDT',base,2);f.get('BTCUSDT').update(first);
  const saving=a.persist();await Promise.resolve();
  f.get('BTCUSDT').update({...first,frames:[...first.frames,frame(base)]});
  a.stop();b.stop();const terminal=b.persist();
  release();await Promise.all([saving,terminal]);
  assert.equal(f.metrics.starts,1);assert.equal(f.metrics.stops,1);
  assert.equal(batches.flatMap(x=>x.frames).length,3);
  assert.equal(batches.at(-1).status,'INSUFFICIENT_DATA');
  assert.equal(batches.at(-1).reason,'DISCONNECTED');
});
test('news and existing POI monitor share owners, release does not stop partner',async()=>{
  const f=setup(),poi=f.pool.forOwner('poi');
  const zone={id:'4H:1',type:'resistance',low:108,high:110,timeframe:'4H',timeframeMs:14400000};
  const m=createPoiFlowMonitor({notify:async()=>{},schedule:false,stream:poi,now:f.now,
    market:{levels:async()=>({atr:2,zones:[zone]}),price:async()=>({price:109,priceAt:f.now()})}});
  try{
    await m.arm({symbol:'BTCUSDT',intervalMin:1});await m.tick();
    assert.equal(f.physical.metrics.starts,1);
    assert.equal(f.m.activate(f.event()).accepted,true);
    assert.equal(f.physical.metrics.starts,3);
    await m.stop();
    assert.equal(f.physical.metrics.stops,0);
    assert.equal(f.pool.status().find(x=>x.symbol==='BTCUSDT').owners.length,1);
  }finally{await m.stop();await f.m.stop();}
  assert.equal(f.physical.metrics.stops,3);
});
test('news activation ignores stale/low/duplicate, allows 500 bounded distinct events and fixed 3 symbols',async()=>{
  const f=setup();
  assert.equal(f.m.activate(f.event('low',{priority:'LOW'})).accepted,false);
  assert.equal(f.m.activate(f.event('old',{publishedAt:base-16*60000})).accepted,false);
  assert.equal(f.m.activate(f.event('one')).accepted,true);
  assert.equal(f.m.activate(f.event('one')).reason,'DUPLICATE');
  for(let i=0;i<500;i++)assert.equal(f.m.activate(f.event('event'+i)).accepted,true);
  assert.deepEqual(f.pool.status().map(x=>x.symbol),NEWS_FLOW_SYMBOLS);
  assert.equal(f.physical.metrics.starts,3);assert.equal(f.physical.metrics.subscriptions,6);
  assert.ok(f.m.status().sessions.every(x=>x.news.length===20));
  await f.m.stop();assert.equal(f.pool.status().length,0);
  assert.equal(f.physical.metrics.stops,3);
});
test('missing pre-news baseline explicitly unknown, gap/disconnect not quiet; hard cap ends despite new news',async()=>{
  const f=setup({config:{minimumMonitoringMinutes:1,maximumMonitoringMinutes:3,cooldownMinutes:1}});
  f.m.activate(f.event());
  f.time(base+60000);
  for(const s of NEWS_FLOW_SYMBOLS)f.physical.get(s).update(flow(s,f.now(),60,{bookCoverage:'INSUFFICIENT_DATA'}));
  await f.m.tick();
  assert.ok(f.m.status().sessions.every(x=>x.preNewsBaseline===null&&x.quietCount===0));
  const btc=f.physical.get('BTCUSDT');btc.disconnect();f.time(base+120000);await f.m.tick();
  assert.equal(f.physical.metrics.starts>=4,true);
  f.m.activate(f.event('new'));
  f.time(base+180000);await f.m.tick();
  assert.equal(f.pool.status().length,0);
  assert.ok(f.m.status().completed.every(x=>x.endReason==='MAX_DURATION'));
  await f.m.stop();
});
test('actual contiguous pre-news baseline with full L2; three quiet minutes cause normalization and release only news owners',async()=>{
  const ended=[];
  const f=setup({config:{minimumMonitoringMinutes:2,cooldownMinutes:1,maximumMonitoringMinutes:30},onEnd:x=>ended.push(x)});
  const owners=NEWS_FLOW_SYMBOLS.map(s=>f.pool.forOwner('existing:'+s));
  for(let i=0;i<owners.length;i++){
    const s=NEWS_FLOW_SYMBOLS[i];owners[i].start(s,1);f.physical.get(s).update(flow(s,base,360));
  }
  f.m.activate(f.event());
  assert.equal(f.physical.metrics.starts,3);
  assert.ok(f.m.status().sessions.every(x=>x.preNewsBaseline.observedMinutes===6&&x.preNewsBaseline.requestedMinutes===30));
  try{
    for(let i=1;i<=3;i++){
      f.time(base+i*60000);
      for(const s of NEWS_FLOW_SYMBOLS){
        const stream=f.physical.get(s),previous=stream.state().flow;
        const added=Array.from({length:60},(_,j)=>frame(f.now()-60000+j*1000));
        stream.update({...previous,frames:[...previous.frames,...added]});
      }
      await f.m.tick();
    }
    assert.equal(f.m.status().sessions.length,0);
    assert.equal(ended.length,3);
    assert.ok(ended.every(x=>x.endReason==='NORMALIZED'));
    assert.equal(f.physical.metrics.stops,0);
    assert.equal(f.pool.status().length,3);
  }finally{for(const x of owners){x.stop();await x.persist();}await f.m.stop();}
});
test('no-data or gaps prevent quiet classification even with prior baseline',()=>{
  const prior=flow('BTCUSDT',base,300),baseline=preNewsBaseline(prior,base);
  assert.equal(baseline.observedMinutes,5);
  const broken=flow('BTCUSDT',base+60000,60,{bookCoverage:'INSUFFICIENT_DATA'});
  assert.equal(quietNewsWindow(broken,baseline,base+60000),null);
  const gap=flow('BTCUSDT',base+60000,60);gap.frames.splice(5,1);
  assert.equal(quietNewsWindow(gap,baseline,base+60000),null);
  assert.equal(preNewsBaseline({...prior,frames:prior.frames.slice(-180)},base),null);
});
test('detector confirms adjacent observations; failed breakout uses earlier confirmed level; data gaps not attributed',()=>{
  const start=base;
  const rows=Array.from({length:25},(_,i)=>frame(start+i*1000,{l2:largeBook}));
  const attack=Array.from({length:10},(_,i)=>frame(start+(25+i)*1000,{buy:60,sell:1,l2:largeBook}));
  const s={frames:[...rows,...attack]};
  assert.ok(newsDetectorTimeline(s).flatMap(r=>r.events).some(e=>e.event==='BUY_ABSORPTION'));
  const gap={frames:[...rows,...attack.map(f=>({...f,startMs:f.startMs+60000,endMs:f.endMs+60000}))]};
  assert.equal(newsDetectorTimeline(gap).flatMap(r=>r.events).length,0);
  const lvl={id:'zone',type:'resistance',low:100,high:101,confirmedAt:base-1000,timeframe:'15m'};
  const breakout=[
    ...rows,
    ...Array.from({length:5},(_,i)=>frame(start+(25+i)*1000,{price:102,start:i===0?100:102})),
    ...Array.from({length:5},(_,i)=>frame(start+(30+i)*1000,{price:100.5,start:i===0?102:100.5})),
  ];
  assert.ok(newsDetectorTimeline({frames:breakout},{zones:[lvl]}).flatMap(r=>r.events).some(e=>e.event==='FAILED_BREAKOUT'));
  assert.equal(newsDetectorTimeline({frames:breakout},{zones:[{...lvl,confirmedAt:base+60000}]}).flatMap(r=>r.events).some(e=>e.event==='FAILED_BREAKOUT'),false);
  assert.equal(relateLevel({event:'BUY_ABSORPTION',status:'OBSERVED',priceZone:{low:101,high:101}},
    {priceEnd:110,priceStart:109,priceHigh:110,priceLow:109,startMs:base},[lvl]).touch,false);
});
test('news-only monitor suppresses pre-publication anomaly, sends fresh observed event once and does not wait for notification',async()=>{
  let release;const blocked=new Promise(r=>release=r),sent=[];
  const f=setup({notify:async x=>{sent.push(x);await blocked;}});
  const existing=f.pool.forOwner('poi');existing.start('BTCUSDT',5);
  const pre=flow('BTCUSDT',base,35);
  pre.frames=pre.frames.map((x,i)=>i<25?frame(x.startMs,{l2:largeBook}):frame(x.startMs,{buy:60,sell:1,l2:largeBook}));
  f.physical.get('BTCUSDT').update(pre);f.m.activate(f.event());
  await f.m.tick();assert.equal(sent.length,0);
  f.time(base+35000);
  const after=flow('BTCUSDT',f.now(),35);
  after.frames=after.frames.map((x,i)=>i<25?frame(x.startMs,{l2:largeBook}):frame(x.startMs,{buy:60,sell:1,l2:largeBook}));
  f.physical.get('BTCUSDT').update({...pre,frames:[...pre.frames,...after.frames]});
  await f.m.tick();assert.equal(sent.length,1);
  assert.ok(sent[0].events.every(e=>e.startMs>=base));
  assert.equal(f.m.session('BTCUSDT').symbol,'BTCUSDT');
  await f.m.tick();assert.equal(sent.length,1);
  await f.m.stop();assert.equal(sent[0].isCurrent(),false);
  release();existing.stop();await existing.persist();
});
test('shared technical-level reader requests only requested 5m/15m/1H/4H closed candles',async()=>{
  const t=1000*60*60*1000,calls=[];
  const adapter=createPoiMarketData({timeframes:NEWS_FLOW_TIMEFRAMES,now:()=>t,fetchImpl:async url=>{
    const params=new URL(url).searchParams,tf=NEWS_FLOW_TIMEFRAMES.find(x=>x.interval===params.get('interval'));
    calls.push(tf.name);
    const rows=Array.from({length:50},(_,i)=>[Math.floor(t/tf.ms)*tf.ms-(i+1)*tf.ms,100,105,95,100]);
    return {ok:true,json:async()=>({retCode:0,time:t,result:{category:'linear',symbol:'BTCUSDT',list:rows}})};
  }});
  const value=await adapter.levels('BTCUSDT');
  assert.deepEqual(calls,['5m','15m','1H','4H']);assert.equal(value.coverage.length,4);assert.ok(value.atr>0);
});
test('warmup excludes block/RPI from ordinary price anchor, even when special trade precedes first full second',()=>{
  const c=createFlowCollector({symbol:'BTCUSDT',startedAt:base,config:{reorderMs:0}});
  const t=(T,p,i,extra={})=>({topic:'publicTrade.BTCUSDT',data:[{s:'BTCUSDT',T,S:'Buy',p:String(p),v:'1',i,...extra}]});
  const feed=(time,msg)=>c.ingest(normalizeBybitMessage(msg,'BTCUSDT',time),time);
  feed(base+10,t(base+10,100,'a'));feed(base+500,t(base+500,101,'blk',{BT:true}));
  feed(base+800,t(base+800,102,'rpi',{RPI:true}));feed(base+1100,t(base+1100,100,'b'));
  const [f]=c.advance(base+2000);
  assert.equal(f.priceStart,100);assert.equal(f.priceEnd,100);assert.equal(f.buy,1);
});
test('prior baseline separated by a 60s gap never causes cross-gap acceleration, absorption or invalidation',()=>{
  const old=Array.from({length:15},(_,i)=>frame(base+i*1000,{l2:largeBook}));
  const fresh=Array.from({length:5},(_,i)=>frame(base+75000+i*1000,{buy:60,sell:1,l2:largeBook}));
  const broken=analyzeAt([...old,...fresh],{windowSec:5});
  assert.equal(broken.summary.buyAcceleration,null);
  assert.deepEqual(broken.events.map(e=>e.event),['UNKNOWN']);
  const contiguous=fresh.map(x=>({...x,startMs:x.startMs-60000,endMs:x.endMs-60000}));
  assert.ok(analyzeAt([...old,...contiguous],{windowSec:5}).events.some(e=>e.event==='BUY_ABSORPTION'));
  const afterGap=Array.from({length:5},(_,i)=>frame(base+80000+i*1000,{price:101,l2:largeBook}));
  assert.equal(replayFrames([...old,...contiguous,...afterGap],{windowSec:5}).at(-1).events.some(e=>e.status==='INVALIDATED'),false);
});
test('dominance edge and natural exhaustion are confirmed by the following persistent state, not impossible repeated transition',()=>{
  const make=(values,l2=book)=>({frames:values.flatMap(([buy,sell],w)=>Array.from({length:5},(_,i)=>frame(base+(w*5+i)*1000,{buy,sell,l2})))});
  const baseline=Array.from({length:5},()=>[20,5]);
  const switchFlow=make([...baseline,[3,40],[3,40]]);
  const switched=newsDetectorTimeline(switchFlow).flatMap(r=>r.events);
  assert.ok(switched.some(e=>e.event==='DOMINANCE_SHIFT_TO_SELL'&&e.newsEvent==='DOMINANCE_SHIFT'));
  assert.ok(switched.some(e=>e.event==='SELL_PRESSURE_ACCELERATION'&&e.newsEvent==='SELL_SURGE'));
  assert.ok(!newsDetectorTimeline(make([...baseline,[3,40],[20,5]])).flatMap(r=>r.events).some(e=>e.event==='DOMINANCE_SHIFT_TO_SELL'));
  const fade=newsDetectorTimeline(make([...Array.from({length:5},()=>[12,12]),[2,12],[2,12]])).flatMap(r=>r.events);
  assert.ok(fade.some(e=>e.event==='BUY_EXHAUSTION'));
});
test('news normalization requires depth state as well as absence of churn; a depleted static book is not normal',()=>{
  const baseline=preNewsBaseline(flow('BTCUSDT',base),base);
  const thin={asks:[[100,1],[101,1],[102,1]],bids:[[99,1],[98,1],[97,1]]};
  assert.equal(quietNewsWindow(flow('BTCUSDT',base+60000,60,{l2:thin}),baseline,base+60000).quiet,false);
});
test('flow store temporary failure retains cursor and retries actual unsaved frames; no duplicate acknowledged batches',async()=>{
  const p=fakePhysical(),accepted=[];let fail=true;
  const pool=createSharedFlowPool({streamFactory:p.factory,store:{async append(batch){
    if(fail){fail=false;throw new Error('injected disk failure');}
    accepted.push(batch);return {frames:batch.frames.length};
  }}});
  const a=pool.forOwner('news:BTCUSDT');a.start('BTCUSDT',5);
  const first=flow('BTCUSDT',base,2);p.get('BTCUSDT').update(first);await a.persist();
  assert.ok(a.state().saveError);
  p.get('BTCUSDT').update({...first,frames:[...first.frames,frame(base)]});await a.persist();
  assert.equal(a.state().saveError,null);
  assert.equal(accepted.flatMap(x=>x.frames).length,3);
  a.stop();await a.persist();
  assert.equal(accepted.at(-1).status,'INSUFFICIENT_DATA');
  assert.equal(accepted.at(-1).frames.length,0);
});
test('one owner reconnects an expired shared socket and second owner reuses it with its own view',async()=>{
  const p=fakePhysical(),pool=createSharedFlowPool({streamFactory:p.factory,store:mockStore()});
  const a=pool.forOwner('poi'),b=pool.forOwner('news:BTCUSDT');a.start('BTCUSDT',1);b.start('BTCUSDT',5);
  p.get('BTCUSDT').disconnect();a.start('BTCUSDT',1);b.start('BTCUSDT',5);
  assert.equal(p.metrics.starts,2);assert.equal(pool.status().length,1);
  assert.ok(a.state().viewAvailable&&b.state().viewAvailable);
  a.stop();assert.equal(b.state().status,'LIVE');b.stop();await b.persist();
  assert.equal(pool.status().length,0);
});
test('actual collector receives ordinary trade and L2 via a shared fake WebSocket; final release clears timer/invalidates',async()=>{
  const originalNow=Date.now;const epoch=Math.floor(originalNow()/1000)*1000;let t=epoch;
  Date.now=()=>t;const sockets=[];
  class Socket{
    constructor(){this.readyState=0;sockets.push(this);}
    send(){}close(){this.readyState=3;this.onclose?.();}
    open(){this.readyState=1;this.onopen();this.message({op:'subscribe',success:true});}
    message(value){this.onmessage?.({data:JSON.stringify(value)});}
  }
  const store=mockStore(),pool=createSharedFlowPool({WebSocketImpl:Socket,store}),owner=pool.forOwner('news:BTCUSDT');
  try{
    owner.start('BTCUSDT',5);const s=sockets[0];s.open();
    t=epoch+10;s.message({topic:'orderbook.50.BTCUSDT',type:'snapshot',cts:t,data:{s:'BTCUSDT',u:1,seq:1,a:[['100','10']],b:[['99','10']]}});
    t=epoch+1100;s.message({topic:'publicTrade.BTCUSDT',data:[{s:'BTCUSDT',T:t,S:'Buy',v:'3',p:'100',i:'actual'}]});
    t=epoch+1200;s.message({topic:'orderbook.50.BTCUSDT',type:'delta',cts:t,data:{s:'BTCUSDT',u:2,seq:2,a:[['100','9']],b:[]}});
    t=epoch+3700;await new Promise(r=>setTimeout(r,350));
    const actual=owner.state().flow.frames.find(f=>f.startMs===epoch+1000);
    assert.equal(actual.buy,3);assert.equal(actual.delta,3);assert.equal(actual.bookCoverage,'OBSERVED');
    assert.equal(actual.bookEnd.asks[0][1],9);
  }finally{owner.stop();await owner.persist();Date.now=originalNow;}
  assert.equal(sockets[0].readyState,3);assert.equal(store.batches.at(-1).status,'INSUFFICIENT_DATA');
});
test('automatic scheduler evaluates without manual tick and stops safely',async()=>{
  const f=setup({schedule:true,config:{tickMs:5}});f.m.activate(f.event());
  f.time(base+30000);
  for(const s of NEWS_FLOW_SYMBOLS)f.physical.get(s).update(flow(s,f.now(),30));
  try{
    await new Promise(r=>setTimeout(r,40));
    assert.ok(f.m.status().sessions.every(x=>x.lastObservationAt===f.now()));
  }finally{await f.m.stop();}
  const starts=f.physical.metrics.starts;await new Promise(r=>setTimeout(r,15));
  assert.equal(f.physical.metrics.starts,starts);assert.equal(f.pool.status().length,0);
});
test('partial 4h outage does not erase usable lower-timeframe news levels',async()=>{
  const t=1000*60*60*1000;
  const adapter=createPoiMarketData({timeframes:NEWS_FLOW_TIMEFRAMES,require4hAtr:false,now:()=>t,fetchImpl:async url=>{
    const params=new URL(url).searchParams,tf=NEWS_FLOW_TIMEFRAMES.find(x=>x.interval===params.get('interval'));
    if(tf.name==='4H')throw Error('Network');
    const rows=Array.from({length:50},(_,i)=>[Math.floor(t/tf.ms)*tf.ms-(i+1)*tf.ms,100,105,95,100]);
    return {ok:true,json:async()=>({retCode:0,time:t,result:{category:'linear',symbol:'BTCUSDT',list:rows}})};
  }});
  const value=await adapter.levels('BTCUSDT');
  assert.equal(value.atr,null);assert.equal(value.coverage.filter(x=>x.available).length,3);
});
test('partial acquisition failure does not lose admitted news; missing owner retried without duplicate others',async()=>{
  let t=base,failed=false;
  const f=fakePhysical(),pool=createSharedFlowPool({streamFactory:f.factory,store:mockStore()});
  const injected={forOwner(owner){if(owner==='news:ETHUSDT'&&!failed){failed=true;throw Error('owner acquisition fault');}return pool.forOwner(owner);}};
  const m=createNewsFlowMonitor({pool:injected,now:()=>t,schedule:false,levels:null});
  const event={eventId:'fault',priority:'HIGH',publishedAt:t};
  const admitted=m.activate(event);
  assert.equal(admitted.accepted,true);assert.deepEqual(admitted.degraded,['ETHUSDT']);
  assert.equal(m.status().sessions.length,3);assert.equal(f.metrics.starts,2);
  assert.equal(m.activate(event).reason,'DUPLICATE');
  t+=60000;await m.tick();
  assert.equal(f.metrics.starts,3);assert.equal(pool.status().length,3);
  assert.ok(m.status().sessions.every(x=>x.news[0].eventId==='fault'));
  await m.stop();assert.equal(pool.status().length,0);
});
