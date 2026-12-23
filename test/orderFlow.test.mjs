import test from 'node:test';
import assert from 'node:assert/strict';
import {createFlowCollector,normalizeBybitMessage} from '../extension/footprint/orderFlow/collector.mjs';
import {analyzeAt,replayFrames,liquidityEvidence,summarizeWindow} from '../extension/footprint/orderFlow/analytics.mjs';
const sym='BTCUSDT',base=100000;
const book=(t,u,kind='snapshot',a=[['100','40'],['101','5'],['102','5']],b=[['99','40'],['98','5'],['97','5']])=>({topic:'orderbook.50.'+sym,type:kind,cts:t,data:{s:sym,u,seq:u,a,b}});
const trade=(t,id,S='Buy',v='10',p='100',extra={})=>({topic:'publicTrade.'+sym,data:[{s:sym,T:t,S,v,p,i:id,...extra}]});
function feed(c,msg,at){return c.ingest(normalizeBybitMessage(msg,sym,at),at);}
test('Bybit absolute deltas, ID de-dup and distinct trades sharing seq; no reset at candle boundary',()=>{
  const c=createFlowCollector({symbol:sym,startedAt:base,config:{reorderMs:0,maxGapMs:10000}});
  feed(c,book(base+10,1),base+10);
  feed(c,trade(base+1100,'a','Buy','8','100',{seq:22}),base+1100);
  feed(c,trade(base+1200,'a','Buy','8','100',{seq:22}),base+1200);
  feed(c,trade(base+1300,'b','Sell','3','99',{seq:22}),base+1300);
  feed(c,book(base+1400,7,'delta',[['100','30']],[]),base+1400);
  feed(c,trade(base+1500,'c','Buy','100','100',{BT:true}),base+1500);
  const [f]=c.advance(base+2000);
  assert.equal(f.buy,8);assert.equal(f.sell,3);assert.equal(f.cvd,5);assert.equal(f.specialVolume,100);
  assert.deepEqual(f.bookEnd.asks[0],[100,30]);assert.equal(f.trades,2);
});
test('late trade and disconnect invalidate instead of zero-fill',()=>{
  const c=createFlowCollector({symbol:sym,startedAt:base,config:{reorderMs:0}});
  feed(c,book(base+20,1),base+20);c.advance(base+2000);
  assert.equal(feed(c,trade(base+1200,'late'),base+2100),false);
  assert.equal(c.state().reason,'LATE_EVENT');assert.deepEqual(c.advance(base+3000),[]);
  const d=createFlowCollector({symbol:sym,startedAt:base});d.advance(base+2000,{connected:false});assert.equal(d.state().reason,'DISCONNECTED');
});
test('snapshot resets L2 and no continuous attribution across snapshot',()=>{
  const c=createFlowCollector({symbol:sym,startedAt:base,config:{reorderMs:0}});
  feed(c,book(base+10,1),base+10);feed(c,book(base+1200,1),base+1200);
  assert.equal(c.advance(base+2000)[0].bookCoverage,'INSUFFICIENT_DATA');
});
test('mixed symbol / category, stale feed and wrong time invalidate',()=>{
  const c=createFlowCollector({symbol:sym,startedAt:base});
  assert.equal(c.ingest([{type:'trade',symbol:sym,exchange:'Bybit',market:'spot',time:base,id:'a'}],base),false);
  const d=createFlowCollector({symbol:sym,startedAt:base});d.advance(base+11000);assert.equal(d.state().reason,'STALE_STREAM');
});
const defaultBook={asks:[[100,100],[101,5],[102,5]],bids:[[99,100],[98,5],[97,5]]};
function frame(i,buy,sell,{price=100,startPrice=price,bookStart=defaultBook,bookEnd=bookStart,coverage='OBSERVED',level=price}={}){
  return {startMs:base+i*1000,endMs:base+(i+1)*1000,quality:'OBSERVED',bookCoverage:coverage,buy,sell,trades:buy+sell?2:0,
    specialVolume:0,delta:buy-sell,cvd:0,open:price,high:price,low:price,close:price,priceStart:startPrice,priceEnd:price,
    levels:[{price:level,buy,sell,buyCount:1,sellCount:1}],bookStart:coverage==='OBSERVED'?bookStart:null,bookEnd:coverage==='OBSERVED'?bookEnd:null};
}
const baseline=()=>[frame(0,10,10),frame(1,10,10),frame(2,10,10)];
const opts={windowSec:1};
const labels=f=>analyzeAt(f,opts).events.map(x=>x.event);
test('same snapshot totals, inverse dynamics distinguish velocity and acceleration',()=>{
  const a=[frame(0,80,10),frame(1,40,20),frame(2,20,40)],b=[frame(0,20,40),frame(1,40,20),frame(2,80,10)];
  assert.equal(summarizeWindow(a,3).delta,summarizeWindow(b,3).delta);
  assert.equal(analyzeAt(a,opts).summary.deltaAcceleration,-40);
  assert.equal(analyzeAt(b,opts).summary.deltaAcceleration,50);
});
test('ASK absorption with net visible refill and no price progression',()=>{
  const f=[...baseline(),frame(3,60,1)];
  assert.ok(labels(f).includes('BUY_ABSORPTION'));
  const e=analyzeAt(f,opts).events.find(x=>x.event==='BUY_ABSORPTION');assert.equal(e.metrics.liquidityRefillEstimate,60);
});
test('BID absorption mirrors buys',()=>assert.ok(labels([...baseline(),frame(3,1,60,{price:99,level:99})]).includes('SELL_ABSORPTION')));
test('buy/sell fading without large active cluster, and low total activity',()=>{
  const small={asks:[[100,5],[101,5],[102,5]],bids:[[99,5],[98,5],[97,5]]};
  const b=[frame(0,12,12,{bookStart:small}),frame(1,12,12,{bookStart:small}),frame(2,12,12,{bookStart:small})];
  const r=analyzeAt([...b,frame(3,2,2,{bookStart:small})],opts).events;
  assert.ok(r.some(x=>x.event==='BUY_EXHAUSTION'&&x.status==='OBSERVED'));
  assert.ok(r.some(x=>x.event==='SELL_EXHAUSTION'&&x.status==='OBSERVED'));
  assert.ok(r.some(x=>x.event==='LOW_MARKET_ACTIVITY'));
});
test('change in dominance',()=>{
  const b=[frame(0,20,5),frame(1,20,5),frame(2,20,5)];
  assert.ok(labels([...b,frame(3,3,40)]).includes('DOMINANCE_SHIFT_TO_SELL'));
});
test('no L2 means no absorption and unknown attribution, not proof of exhaustion',()=>{
  const events=analyzeAt([...baseline(),frame(3,2,10,{coverage:'INSUFFICIENT_DATA'})],opts).events;
  assert.ok(events.some(x=>x.event==='UNKNOWN'));
  assert.ok(events.some(x=>x.event==='BUY_EXHAUSTION'&&x.status==='FORMING'));
  assert.ok(!events.some(x=>x.event.endsWith('_ABSORPTION')));
});
test('net consumption vs removal distinguished within visible depth',()=>{
  const start={...defaultBook,asks:[[100,5],[101,100],[102,5]]};
  const end={...defaultBook,asks:[[100,5],[102,5]]};
  const consume=frame(3,100,0,{bookStart:start,bookEnd:end,level:101});
  const remove=frame(3,0,0,{bookStart:start,bookEnd:end,level:101});
  assert.ok(labels([...baseline(),consume]).includes('LIQUIDITY_CONSUMPTION'));
  assert.ok(labels([...baseline(),remove]).includes('LIQUIDITY_REMOVAL'));
  assert.equal(liquidityEvidence([consume],'Buy').levels.find(x=>x.price===101).netChange,0);
});
test('depth exit cannot be labelled cancellation',()=>{
  const a={...defaultBook,asks:[[100,5],[101,5],[102,100]]};
  const b={...defaultBook,asks:[[100,5],[101,5]]};
  assert.ok(!liquidityEvidence([frame(0,0,0,{bookStart:a,bookEnd:b})],'Buy').levels.some(x=>x.price===102));
});
test('replay invalidation uses only facts after initial event, no future leakage',()=>{
  const f=[...baseline(),frame(3,60,1),frame(4,30,1,{price:101})];
  const short=replayFrames(f.slice(0,4),opts),full=replayFrames(f,opts);
  assert.deepEqual(full.slice(0,4),short);
  assert.ok(full.at(-1).events.some(x=>x.event==='BUY_ABSORPTION'&&x.status==='INVALIDATED'));
});
test('missing frame and warmup do not yield fake velocity',()=>{
  assert.equal(summarizeWindow([frame(0,1,0),frame(2,1,0)],2),null);
  assert.equal(analyzeAt([frame(0,1,0)],opts).events[0].status,'INSUFFICIENT_DATA');
});
test('stacked imbalance requires explicit tick size and opposite-side adjacent volume',()=>{
  const f=frame(3,60,3);
  f.levels=[{price:100,buy:1,sell:1,buyCount:1,sellCount:1},{price:101,buy:20,sell:1,buyCount:1,sellCount:1},{price:102,buy:20,sell:1,buyCount:1,sellCount:1},{price:103,buy:20,sell:1,buyCount:1,sellCount:1}];
  const frames=[...baseline(),f];
  assert.ok(!labels(frames).includes('STACKED_IMBALANCE'));
  assert.ok(analyzeAt(frames,{...opts,config:{tickSize:1}}).events.some(e=>e.event==='STACKED_IMBALANCE'));
});
test('absorption is not observed if intrawindow price broke the candidate',()=>{
  const f=frame(3,60,1);f.high=103;
  assert.ok(!labels([...baseline(),f]).includes('BUY_ABSORPTION'));
});
test('short window rates, chronological CVD and future independence on 5s aggregates',()=>{
  const f=Array.from({length:25},(_,i)=>frame(i,10+i,3));
  assert.equal(summarizeWindow(f,5).buyVelocity,32);
  assert.deepEqual(replayFrames(f,{windowSec:5}).slice(0,4),replayFrames(f.slice(0,20),{windowSec:5}));
});
test('out-of-order L2 invalidates book independently; fresh snapshot recovers subsequent windows',()=>{
  const c=createFlowCollector({symbol:sym,startedAt:base,config:{reorderMs:0,maxGapMs:10000}});
  feed(c,book(base+10,5),base+10);
  feed(c,book(base+1100,4,'delta',[['100','30']],[]),base+1100);
  feed(c,trade(base+1200,'a','Buy','8'),base+1200);
  const [f]=c.advance(base+2000);
  assert.equal(f.buy,8);assert.equal(f.bookCoverage,'INSUFFICIENT_DATA');assert.equal(c.state().bookNeedsResync,true);
  feed(c,book(base+2100,1),base+2100);
  assert.equal(c.advance(base+3000)[0].bookCoverage,'INSUFFICIENT_DATA');
  feed(c,book(base+3100,2,'delta',[['100','35']],[]),base+3100);
  assert.equal(c.advance(base+4000)[0].bookCoverage,'OBSERVED');assert.equal(c.state().bookNeedsResync,false);
});
