import test from 'node:test';
import assert from 'node:assert/strict';
import {createPoiGate} from '../extension/footprint/orderFlow/poiGate.mjs';
import {closedCandles,findPoiZones,createPoiMarketData,POI_TIMEFRAMES} from '../src/services/poiFlowLevels.mjs';
import {createPoiFlowMonitor,poiWatchSchema} from '../src/services/poiFlowMonitor.mjs';
const ms=14400000,zone={id:'4H:resistance:1',timeframe:'4H',timeframeMs:ms,type:'resistance',low:108,high:110,touches:2};
const other={...zone,id:'1W:support:2',timeframe:'1W',timeframeMs:604800000,low:30,high:35};
const levels={atr:2,zones:[zone,other],coverage:[{timeframe:'4H',available:true,zones:1}]};
function step(g,price,t,zones=levels.zones){return g.step({price,priceAt:t,now:t,atr:2,zones});}
test('gate: entry distance to edge, first touch does not lose zone, pinned zone across refresh, hysteresis, rearm',()=>{
  const g=createPoiGate();
  assert.equal(step(g,106,1000).action,'NONE');
  assert.equal(step(g,107,31000).action,'START');
  assert.equal(step(g,108,61000,[other]).action,'NONE');
  assert.equal(step(g,109,91000,[]).nearest.zone.id,zone.id);
  assert.equal(step(g,112,121000,[other]).action,'NONE');
  assert.equal(step(g,111.2,151000,[other]).action,'NONE'); // exit cancelled
  assert.equal(step(g,112,181000,[other]).action,'NONE');
  assert.equal(step(g,112,211000,[other]).action,'NONE');
  assert.equal(step(g,112,241000,[other]).action,'STOP');
  assert.equal(step(g,107,271000).episode,2);
});
test('stale quotes pause only once, fresh near-zone quote resumes same episode, no repeated notice',()=>{
  const g=createPoiGate();
  assert.equal(step(g,107,1000).action,'START');
  assert.equal(g.step({now:92000}).action,'PAUSE');
  assert.equal(g.step({now:122000}).action,'NONE');
  assert.equal(step(g,108,123000).action,'RESUME');
  assert.equal(g.state().episode,1);
});
test('no data does not become zero price, no trigger on replayed/stale quote',()=>{
  const g=createPoiGate();
  assert.equal(g.step({price:109,priceAt:1000,now:100000,atr:2,zones:[zone]}).action,'NONE');
  assert.equal(g.step({price:0,priceAt:100000,now:100000,atr:2,zones:[zone]}).action,'NONE');
  assert.equal(step(g,106,100000).action,'NONE');
  assert.equal(step(g,107,100000).action,'NONE');
});
test('closed 4H bars exclude in-progress, contiguous suffix only; confirmed pivot clusters require future candles closed',()=>{
  const now=100*ms+1;
  const rows=Array.from({length:31},(_,i)=>{const t=(70+i)*ms;return [t,95,i===5||i===15?110:100,90,95]});
  const bars=closedCandles(rows,ms,now);
  assert.equal(bars.length,30);
  const a=findPoiZones(bars,POI_TIMEFRAMES[0]);
  assert.ok(a.atr>0);assert.ok(a.zones.some(z=>z.type==='resistance'&&z.touches===2&&z.low<110&&z.high>110));
  assert.ok(a.zones.every(z=>z.confirmedAt<=now));
  const less=closedCandles(rows,ms,85*ms+1);assert.equal(findPoiZones(less,POI_TIMEFRAMES[0]).zones.length,0);
  assert.equal(closedCandles(rows.filter(r=>r[0]!==98*ms),ms,now).length,1);
});
test('public market adapter uses same linear category, W/D/240, refuses wrong ticker and stale rows',async()=>{
  let t=100*604800000;const paths=[];
  const data=createPoiMarketData({now:()=>t,fetchImpl:async(url)=>{
    const u=new URL(url);paths.push(u);const q=u.searchParams,symbol=q.get('symbol');
    if(u.pathname.endsWith('tickers'))return {ok:true,json:async()=>({retCode:0,time:t,result:{category:'linear',list:[{symbol,lastPrice:'109'}]}})};
    const span=POI_TIMEFRAMES.find(x=>x.interval===q.get('interval')).ms;
    const rows=Array.from({length:60},(_,i)=>[t-(i+1)*span,95,i===10||i===20?110:100,90,95]);
    return {ok:true,json:async()=>({retCode:0,time:t,result:{category:'linear',symbol,list:rows}})};
  }});
  assert.equal((await data.price('BTCUSDT')).price,109);
  const l=await data.levels('BTCUSDT');assert.equal(l.coverage.length,3);
  assert.ok(paths.every(x=>x.searchParams.get('category')==='linear'));
  assert.deepEqual(paths.slice(1).map(x=>x.searchParams.get('interval')),['240','D','W']);
  const wrong=createPoiMarketData({now:()=>t,fetchImpl:async()=>({ok:true,json:async()=>({retCode:0,time:t,result:{category:'linear',list:[{symbol:'ETHUSDT',lastPrice:'1'}]}})})});
  await assert.rejects(wrong.price('BTCUSDT'),/Missing ticker/);
});
function fixture(){
  let now=1000000,price=106,priceFail=false,levelsCount=0,quoteCount=0,notices=[],starts=0,stops=0,state={status:'IDLE'},saved=[];
  const stream={start(symbol,intervalMin){starts++;state={symbol,intervalMin,status:'LIVE',snapshot:null,flow:null};},stop(){stops++;state={...state,status:'STOPPED'};},state:()=>state};
  const monitor=createPoiFlowMonitor({schedule:false,market:{async price(){quoteCount++;if(priceFail)throw Error();return {price,priceAt:now};},async levels(){levelsCount++;return structuredClone(levels);}},notify:async x=>notices.push(x),stream,store:{async append(x){saved.push(x);}},now:()=>now});
  return {monitor,async tick(p=price,dt=30000){price=p;now+=dt;await monitor.tick();return monitor.status();},
    get counts(){return {starts,stops,levelsCount,quoteCount,notices:notices.length}},get notices(){return notices;},offline(v){priceFail=v;},disconnect(){state={...state,status:'STOPPED'};},saved};
}
test('monitor stays quiet away, starts exactly once + notification, persists across UI absence, reconnect no extra notice, stops after sustained exit',async()=>{
  const f=fixture(),m=f.monitor;
  await m.arm({symbol:'BTCUSDT',intervalMin:5});
  assert.equal((await f.tick(106)).status,'ARMED');assert.equal(f.counts.starts,0);
  assert.equal((await f.tick(107)).status,'COLLECTING');assert.equal(f.counts.starts,1);assert.equal(f.counts.notices,1);
  await f.tick(109);f.disconnect();await f.tick(109);assert.equal(f.counts.starts,2);assert.equal(f.counts.notices,1);
  await f.tick(111.25);assert.equal(f.counts.stops,1); // only disconnected stream cleanup
  await f.tick(112);await f.tick(112);await f.tick(112);assert.equal(m.status().status,'ARMED');assert.equal(f.counts.stops,2);
  await f.tick(107);assert.equal(f.counts.notices,2);assert.equal(f.counts.levelsCount,1);
  await m.stop();assert.equal(m.status().status,'IDLE');
});
test('API outage stops detailed stream, resume uses same episode, no duplicate notice',async()=>{
  const f=fixture(),m=f.monitor;await m.arm({symbol:'BTCUSDT',intervalMin:5});
  await f.tick(107);f.offline(true);await f.tick(107,100000);
  assert.equal(m.status().status,'PAUSED');assert.equal(f.counts.stops,1);
  f.offline(false);await f.tick(108);assert.equal(m.status().status,'COLLECTING');assert.equal(f.counts.starts,2);assert.equal(f.counts.notices,1);
  await m.stop();
});
test('episode cap stops stream even if price remains in zone; no reconnect until leave/reenter',async()=>{
  const f=fixture(),m=f.monitor;await m.arm({symbol:'BTCUSDT',intervalMin:5});await f.tick(107);
  await f.tick(108,3600000);assert.equal(m.status().status,'COOLDOWN');assert.equal(f.counts.starts,1);
  await f.tick(108);assert.equal(f.counts.starts,1);assert.equal(f.counts.notices,1);
  await f.tick(112);await f.tick(112);await f.tick(112);await f.tick(109);assert.equal(f.counts.notices,2);
  await m.stop();
});
test('stop while levels fetch in progress cannot start stream or notify after stop',async()=>{
  let release,started=0,notified=0;const slow=new Promise(r=>release=r);
  const m=createPoiFlowMonitor({schedule:false,market:{levels:()=>slow,price:async()=>({price:109,priceAt:1000})},stream:{state:()=>({status:'IDLE'}),start:()=>started++,stop(){}},notify:async()=>notified++,now:()=>1000});
  await m.arm({symbol:'BTCUSDT',intervalMin:5});const p=m.tick();await Promise.resolve();await m.stop();release(levels);await p;
  assert.equal(started,0);assert.equal(notified,0);assert.equal(m.status().status,'IDLE');
});
test('validated configuration rejects invalid symbols, fees/trading flags and thresholds',()=>{
  assert.equal(poiWatchSchema.safeParse({symbol:'BTCUSDT',intervalMin:5}).success,true);
  for(const x of [{symbol:'BTC',intervalMin:5},{symbol:'BTCUSDT',intervalMin:2},{symbol:'BTCUSDT',intervalMin:5,approachAtr:0},{symbol:'BTCUSDT',intervalMin:5,trade:true}])assert.equal(poiWatchSchema.safeParse(x).success,false);
});
test('scheduled worker independently polls after arm with no UI/status calls',async()=>{
  let t=1000,checks=0,started=0,notices=0;
  let observed;
  const notified=new Promise(r=>observed=r);
  const m=createPoiFlowMonitor({pollMs:5,levelsMs:100000,now:()=>t,market:{levels:async()=>levels,price:async()=>({price:++checks<2?106:107,priceAt:++t})},
    stream:{state:()=>({status:started?'LIVE':'IDLE',symbol:'BTCUSDT'}),start:()=>started++,stop(){}},notify:async()=>{notices++;observed();}});
  try{
    await m.arm({symbol:'BTCUSDT',intervalMin:5});
    let handle;
    try{await Promise.race([notified,new Promise((_,reject)=>{handle=setTimeout(()=>reject(new Error('worker did not run in background')),500)})]);}
    finally{clearTimeout(handle);}
    assert.ok(checks>=2);assert.equal(started,1);assert.equal(notices,1);
  }finally{await m.stop();}
});
test('watch endpoints enforce token and owner, check Telegram private chat, validate parameters, stop only matching owner',async()=>{
  const {readFile}=await import('node:fs/promises');
  const raw=await readFile(new URL('../src/composers/extensionApi.mjs',import.meta.url),'utf8');
  const handlers=new Map();
  const router={use(fn){handlers.set('auth',fn);},get(p,f){handlers.set('GET '+p,f);},put(p,f){handlers.set('PUT '+p,f);},post(p,f){handlers.set('POST '+p,f);}};
  const source=raw.replace(/^import .*;\n/gm,'').replace(/^export /gm,'');
  const create=new Function('Router','process','poiWatchSchema',source+'\nreturn createExtensionApiRouter;')(()=>router,{env:{OWNER_ID:'42',EXTENSION_API_TOKEN:'fixture-token'}},poiWatchSchema);
  let arms=0,stops=0,chats=0,privateChat=true;
  const poiMonitor={status:()=>({status:'IDLE',watch:null}),async arm(spec){arms++;return {status:'ARMED',watch:spec}},async stop(){stops++;return {status:'IDLE'}},async persist(){}};
  create({api:{async getChat(id){chats++;return {id,type:privateChat?'private':'group'}}}},{footprintCache:{},poiMonitor});
  async function call(verb,path,{token='fixture-token',body={},query={}}={}){
    const req={query,body,get:()=>token};const res={code:200,body:null,status(c){this.code=c;return this;},json(x){this.body=x;return this;}};
    await handlers.get('auth')(req,res,()=>handlers.get(verb+' '+path)(req,res));return res;
  }
  const route='/api/extension/poi-watch',spec={telegramUserId:'42',symbol:'BTCUSDT',intervalMin:5,approachAtr:.5};
  assert.equal((await call('PUT',route,{token:'bad',body:spec})).code,401);
  assert.equal((await call('PUT',route,{body:{...spec,telegramUserId:'43'}})).code,403);
  assert.equal((await call('PUT',route,{body:{...spec,approachAtr:10}})).code,400);
  assert.equal(arms,0);assert.equal(chats,0);
  privateChat=false;assert.equal((await call('PUT',route,{body:spec})).code,403);assert.equal(arms,0);
  privateChat=true;assert.equal((await call('PUT',route,{body:spec})).body.state.status,'ARMED');assert.equal(arms,1);
  assert.equal((await call('GET',route,{query:{telegramUserId:'43'}})).code,403);
  assert.equal((await call('POST',route+'/stop',{body:{telegramUserId:'43'}})).code,403);assert.equal(stops,0);
  assert.equal((await call('POST',route+'/stop',{body:{telegramUserId:'42'}})).body.state.status,'IDLE');assert.equal(stops,1);
});
test('missing quote resets exit confirmation; duplicate arm with same spec does not reopen or notify',async()=>{
  const g=createPoiGate();step(g,107,1000);step(g,112,31000);
  g.step({now:61000});assert.equal(step(g,112,91000).action,'NONE');
  assert.equal(step(g,112,121000).action,'NONE');assert.equal(step(g,112,151000).action,'STOP');
  const f=fixture(),m=f.monitor,spec={symbol:'BTCUSDT',intervalMin:5,approachAtr:.5};
  await m.arm(spec);await f.tick(107);await m.arm(spec);await f.tick(108);
  assert.equal(f.counts.notices,1);assert.equal(f.counts.starts,1);await m.stop();
});
