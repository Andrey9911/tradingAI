import test from 'node:test';
import assert from 'node:assert/strict';
import {aggregateFlowBuckets,chartMetrics,calculateFlowView} from '../extension/popup/flowWorker.mjs';

const book={asks:[[101,100],[102,5]],bids:[[99,100],[98,5]]};
const fixture=(n,{start=0,buy=2,sell=1,price=100}={})=>{
 let cvd=0;
 return Array.from({length:n},(_,i)=>{
  const t=(start+i)*1000,b=typeof buy==='function'?buy(i):buy,p=typeof price==='function'?price(i):price;
  cvd+=b-sell;
  return {startMs:t,endMs:t+1000,buy:b,sell,delta:b-sell,cvd,open:p,high:p+.25,low:p-.25,close:p,
    priceStart:p,priceEnd:p,trades:2,specialVolume:0,levels:[{price:p,buy:b,sell}],bookStart:book,bookEnd:book,bookCoverage:'OBSERVED',quality:'OBSERVED'};
 });
};
test('display 1m/5m/15m independently of second-level detector replay',()=>{
 const frames=fixture(900,{buy:i=>i<400?2:8});
 const opts={frames,windowSec:15,tickSize:null,limit:24};
 const a=calculateFlowView({...opts,timeframeSec:60}),b=calculateFlowView({...opts,timeframeSec:300}),c=calculateFlowView({...opts,timeframeSec:900});
 assert.equal(a.view.length,15);assert.equal(b.view.length,3);assert.equal(c.view.length,1);
 assert.ok([...a.view,...b.view,...c.view].every(f=>f.quality==='OBSERVED'));
 assert.deepEqual(a.timeline,b.timeline);assert.deepEqual(a.timeline,c.timeline);
 assert.ok(a.timeline.length>0);
 assert.equal(c.view[0].buy,400*2+500*8);
});
test('UTC-aligned partial buckets show only captured prices and volumes',()=>{
 const frames=fixture(60,{start:30,price:i=>100+i});
 const a=aggregateFlowBuckets(frames,{timeframeSec:60});
 assert.deepEqual(a.map(f=>[f.startMs,f.endMs,f.actualStartMs,f.actualEndMs,f.observedSec,f.quality]),[
  [0,60000,30000,60000,30,'PARTIAL'],[60000,120000,60000,90000,30,'PARTIAL']]);
 assert.equal(a[0].open,100);assert.equal(a[0].high,129.25);assert.equal(a[0].close,129);assert.equal(a[1].open,130);
 assert.equal(a[0].buy,60);assert.equal(a[0].sell,30);assert.equal(chartMetrics(a)[0].buyVelocity,2);
 assert.equal(chartMetrics(a)[1].buyAcceleration,0);
 assert.equal(chartMetrics(a)[1].accelerationSeconds,30);
 assert.equal(chartMetrics(a)[1].accelerationKind,'INTER_SLICE_ESTIMATE');
});
test('a hole inside a candle is not treated as an OHLC or velocity sample',()=>{
 const frames=fixture(60).filter(f=>f.startMs!==15000);
 const a=aggregateFlowBuckets(frames,{timeframeSec:60});
 assert.equal(a[0].quality,'GAP');assert.equal(a[0].observedSec,59);
 assert.equal(a[0].open,null);assert.equal(a[0].buy,null);assert.deepEqual(a[0].levels,[]);
 assert.equal(chartMetrics(a)[0],null);
});
test('entirely absent candle remains a separate blank UTC slot, not zero volume',()=>{
 const frames=fixture(180).filter(f=>f.startMs<60000||f.startMs>=120000);
 const a=aggregateFlowBuckets(frames,{timeframeSec:60});
 assert.deepEqual(a.map(f=>f.quality),['OBSERVED','MISSING','OBSERVED']);
 assert.equal(a[1].cvd,null);
 assert.equal(chartMetrics(a)[1],null);
 assert.equal(chartMetrics(a)[2].buyAcceleration,null);
});
test('velocities and complete adjacent candle acceleration use correct dimensional units',()=>{
 const frames=fixture(180,{buy:i=>i<60?2:i<120?8:4});
 const a=aggregateFlowBuckets(frames,{timeframeSec:60}),m=chartMetrics(a);
 assert.equal(m[0].buyVelocity,2);assert.equal(m[1].buyVelocity,8);assert.equal(m[1].deltaVelocity,7);
 assert.equal(m[1].buyAcceleration,6/60);assert.equal(m[2].buyAcceleration,-4/60);
 assert.deepEqual(a.map(f=>f.cvd),[60,480,660]);
 // Appending seconds later in time cannot change prior complete candle rates.
 const prev=aggregateFlowBuckets(frames.slice(0,120),{timeframeSec:60});
 assert.deepEqual(chartMetrics(prev),m.slice(0,2));
});
test('L2 snapshot and complete zero-trade second are distinct from missing data',()=>{
 const frames=fixture(60,{buy:0,sell:0}).map(f=>({...f,levels:[],trades:0,open:null,high:null,low:null,close:null}));
 frames[10]={...frames[10],bookCoverage:'INSUFFICIENT_DATA',bookStart:null,bookEnd:null};
 const a=aggregateFlowBuckets(frames,{timeframeSec:60});
 assert.equal(a[0].quality,'OBSERVED');assert.equal(a[0].buy,0);assert.equal(chartMetrics(a)[0].buyVelocity,0);
 assert.equal(a[0].open,null);assert.equal(a[0].bookCoverage,'INSUFFICIENT_DATA');assert.deepEqual(a[0].bookEnd,book);
 frames[59]={...frames[59],bookCoverage:'INSUFFICIENT_DATA',bookStart:null,bookEnd:null};
 assert.equal(aggregateFlowBuckets(frames,{timeframeSec:60})[0].bookEnd,null);
});
test('raw chart and display bounds cannot be exceeded; level truncation is explicit',()=>{
 const frames=fixture(1000,{price:i=>100+i,buy:i=>i+1});
 const a=calculateFlowView({frames,windowSec:60,timeframeSec:900,limit:24});
 assert.equal(a.view.reduce((s,f)=>s+f.observedSec,0),900);
 assert.ok(a.view.every(f=>f.levels.length<=512));
 assert.ok(a.view.some(f=>f.levelsOmitted>0));
 const b=aggregateFlowBuckets(fixture(900),{timeframeSec:60,limit:3});
 assert.equal(b.length,3);assert.equal(b[0].startMs,720000);
 const prior=aggregateFlowBuckets(fixture(900),{timeframeSec:60,limit:3,centerMs:90000});
 assert.ok(prior.some(f=>f.startMs===60000));assert.equal(prior.length,3);
});
test('detector timeline does not borrow baseline across a gap',()=>{
 const frames=[...fixture(25),...fixture(5,{start:40,buy:100})];
 const v=calculateFlowView({frames,windowSec:5,timeframeSec:60,limit:6});
 assert.equal(v.timeline.at(-1).summary.endMs,45000);
 assert.ok(v.timeline.at(-1).events.every(e=>e.status==='INSUFFICIENT_DATA'));
});

test('screenshot: two adjacent partial five-minute buckets have real rate and acceleration samples',()=>{
 const frames=fixture(90,{start:270,buy:i=>i<15?2:i<30?6:12});
 const {view,metrics}=calculateFlowView({frames,windowSec:15,timeframeSec:300});
 assert.deepEqual(view.map(f=>[f.quality,f.observedSec,f.actualStartMs,f.actualEndMs]),[
  ['PARTIAL',30,270000,300000],['PARTIAL',60,300000,360000]]);
 assert.deepEqual(metrics.map(m=>m.buyVelocity),[4,12]);
 assert.equal(metrics[0].accelerationKind,'INTRA_SLICE_ESTIMATE');
 assert.equal(metrics[0].buyAcceleration,4/15);
 assert.equal(metrics[0].accelerationSeconds,15);
 assert.equal(metrics[1].accelerationKind,'INTER_SLICE_ESTIMATE');
 assert.equal(metrics[1].buyAcceleration,8/45);
 assert.equal(metrics[1].accelerationSeconds,45);
});
test('partial slices separated by a boundary gap must not have cross-slice acceleration',()=>{
 const frames=[...fixture(20,{start:270,buy:2}),...fixture(60,{start:310,buy:12})];
 const v=calculateFlowView({frames,windowSec:15,timeframeSec:300});
 assert.deepEqual(v.view.map(f=>f.quality),['PARTIAL','PARTIAL']);
 assert.notEqual(v.view[0].actualEndMs,v.view[1].actualStartMs);
 assert.equal(v.metrics[1].accelerationKind,'INTRA_SLICE_ESTIMATE');
 assert.equal(v.metrics[1].buyAcceleration,0); // both observed halves equal
 const one=calculateFlowView({frames:fixture(1,{start:310,buy:12}),windowSec:5,timeframeSec:300});
 assert.equal(one.metrics[0].accelerationKind,null);
 assert.equal(one.metrics[0].buyAcceleration,null);
});
