import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createFlowCollector,normalizeBybitMessage} from '../extension/footprint/orderFlow/collector.mjs';
import {createOrderFlowStore,flowFrameSchema,flowEventSchema,compactFlowContext} from '../src/services/orderFlowStore.mjs';
import {replayFrames} from '../extension/footprint/orderFlow/analytics.mjs';
const symbol='BTCUSDT',start=100000;
function fixture(){
  const c=createFlowCollector({symbol,startedAt:start,config:{reorderMs:0,maxGapMs:10000}});
  const feed=(m,at)=>assert.equal(c.ingest(normalizeBybitMessage(m,symbol,at),at),true);
  feed({topic:'orderbook.50.'+symbol,cts:start+10,type:'snapshot',data:{s:symbol,u:1,seq:1,a:[['100','100'],['101','5'],['102','5']],b:[['99','100'],['98','5'],['97','5']]}},start+10);
  for(let i=1;i<=26;i++){
    const t=start+1000*i+50;
    feed({topic:'orderbook.50.'+symbol,cts:t,type:'delta',data:{s:symbol,u:i+1,seq:i+1,a:[['100','100']],b:[]}},t);
    feed({topic:'publicTrade.'+symbol,data:[{s:symbol,S:'Buy',T:t+20,i:String(i),v:i>20?'60':'5',p:'100'}]},t+20);
    c.advance(start+(i+1)*1000);
  }
  const {reason,status,frames,startedAt,exchange,market,volumeUnit}=c.state();
  return {symbol,reason,status,frames,startedAt,exchange,market,volumeUnit};
}
test('real collector frames and events validate on the server',()=>{
  const s=fixture();
  assert.ok(s.frames.length===26);
  for(const f of s.frames)assert.ok(flowFrameSchema.safeParse(f).success);
  const a=replayFrames(s.frames,{windowSec:5});
  for(const item of a)for(const e of item.events)assert.ok(flowEventSchema.safeParse(e).success);
});
test('atomic history persistence dedup, reject inconsistent row, final status and stale context',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'orderflow-'));
  try{
    let now=start+28000;
    const store=createOrderFlowStore(join(dir,'history.json'),{now:()=>now});
    const s=fixture();
    await store.append({...s,frames:s.frames.slice(0,15)});
    await store.append({...s,frames:s.frames.slice(10)});
    assert.equal((await store.read(symbol)).frames.length,26);
    assert.ok(compactFlowContext(await store.read(symbol),symbol,now));
    assert.equal(compactFlowContext(await store.read(symbol),'ETHUSDT',now),null);
    assert.equal(compactFlowContext(await store.read(symbol),symbol,now+60000),null);
    const changed={...s.frames[0],cvd:12345};
    await assert.rejects(store.append({...s,frames:[changed]}),/Conflicting/);
    assert.throws(()=>store.append({...s,frames:[{...s.frames[0],buy:999}]}));
    await store.append({...s,frames:[],status:'INSUFFICIENT_DATA',reason:'DISCONNECTED'});
    assert.equal(compactFlowContext(await store.read(symbol),symbol,now),null);
    assert.equal((await store.read(symbol)).frames.length,26);
    now+=90000000;assert.equal(await store.read(symbol),null);
  }finally{await rm(dir,{recursive:true,force:true});}
});

// Full-depth synthetic snapshots exercise the actual Zod schema and disk quota.
function denseSession(symbol,startedAt){
  const book={
    asks:Array.from({length:50},(_,i)=>[+(0.12345678+(i+1)*0.00000001).toFixed(8),+(1234.123456+i*1.234567).toFixed(6)]),
    bids:Array.from({length:50},(_,i)=>[+(0.12345678-i*0.00000001).toFixed(8),+(2345.234567+i*1.234567).toFixed(6)])
  };
  const levels=Array.from({length:20},(_,i)=>({price:+(0.12345678+i*0.00000001).toFixed(8),buy:2,sell:1,buyCount:1,sellCount:1}));
  const low=levels[0].price,high=levels.at(-1).price;
  return {symbol,startedAt,exchange:'Bybit',market:'linear',volumeUnit:'BASE',status:'OBSERVING',reason:null,
    frames:Array.from({length:900},(_,i)=>({startMs:startedAt+i*1000,endMs:startedAt+(i+1)*1000,
      buy:40,sell:20,delta:20,cvd:20*(i+1),trades:40,specialVolume:0,open:low,close:high,high,low,
      priceStart:low,priceEnd:high,levels,bookStart:book,bookEnd:book,bookCoverage:'OBSERVED',quality:'OBSERVED'}))};
}
const bytes=sessions=>Buffer.byteLength(JSON.stringify(sessions));

test('default 16 MB quota evicts oldest session, all 900 latest full-depth frames survive',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'orderflow-quota-'));
  try{
    const file=join(dir,'history.json'),now=1800000000000;
    const store=createOrderFlowStore(file,{now:()=>now});
    const sessions=['AAAUSDT','BBBUSDT','CCCUSDT'].map((symbol,i)=>denseSession(symbol,now-2910000+i*1000000));
    assert.ok(bytes(sessions.slice(0,2))<16_000_000&&bytes(sessions)>16_000_000);
    for(const s of sessions){
      for(let i=0;i<900;i+=60){
        const result=await store.append({...s,frames:s.frames.slice(i,i+60)});
        assert.equal(result.frames,i+60);
      }
    }
    const raw=await readFile(file,'utf8'),retained=JSON.parse(raw);
    assert.ok(Buffer.byteLength(raw)<=16_000_000);
    assert.deepEqual(retained.map(s=>s.symbol),['CCCUSDT','BBBUSDT']);
    assert.deepEqual((await store.read('CCCUSDT')).frames,sessions[2].frames);
    assert.ok(compactFlowContext(await store.read('CCCUSDT'),'CCCUSDT',now));
    assert.equal(await store.read('AAAUSDT'),null);
    // Retrying the final batch must not grow the file or duplicate frames.
    assert.equal((await store.append({...sessions[2],frames:sessions[2].frames.slice(-60)})).frames,900);
    assert.equal(await readFile(file,'utf8'),raw);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('single oversized session retains newest suffix with original timestamps and CVD',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'orderflow-suffix-'));
  try{
    const file=join(dir,'history.json'),s=fixture(),now=start+28000;
    const target={...s,frames:s.frames.slice(3,6)};
    const maxBytes=bytes([target]);
    const store=createOrderFlowStore(file,{maxBytes,now:()=>now});
    await store.append({...s,frames:s.frames.slice(0,3)});
    const result=await store.append({...s,frames:s.frames.slice(3,6)});
    assert.equal(result.frames,3);
    assert.deepEqual(await store.read(symbol),target);
    assert.ok(Buffer.byteLength(await readFile(file,'utf8'))<=maxBytes);
    const raw=await readFile(file,'utf8');
    // Duplicate/old frames must not displace the current suffix.
    await store.append({...s,frames:s.frames.slice(0,6)});
    assert.equal(await readFile(file,'utf8'),raw);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('late batch for old session cannot evict newer history',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'orderflow-late-'));
  try{
    const file=join(dir,'history.json'),s=fixture();
    const latest={...s,frames:s.frames.slice(0,6)};
    const old={...latest,symbol:'ETHUSDT',startedAt:latest.startedAt-1000};
    const store=createOrderFlowStore(file,{maxBytes:bytes([latest]),now:()=>start+28000});
    await store.append(latest);
    const raw=await readFile(file,'utf8');
    assert.deepEqual(await store.append(old),{accepted:true,frames:0});
    assert.equal(await readFile(file,'utf8'),raw);
    assert.equal(await store.read('ETHUSDT'),null);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('impossible newest frame rejects atomically and later valid append still succeeds',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'orderflow-atomic-'));
  try{
    const file=join(dir,'history.json'),s=fixture(),now=start+28000;
    const first={...s,frames:s.frames.slice(0,1)};
    const store=createOrderFlowStore(file,{maxBytes:bytes([first]),now:()=>now});
    await store.append(first);
    const raw=await readFile(file,'utf8');
    const impossible=denseSession('AAAUSDT',start+1000);
    await assert.rejects(store.append({...impossible,frames:impossible.frames.slice(0,1)}),/Order flow history limit/);
    assert.equal(await readFile(file,'utf8'),raw);
    assert.deepEqual(await store.read(symbol),first);
    assert.deepEqual(await store.append(first),{accepted:true,frames:1});
    assert.equal(await readFile(file,'utf8'),raw);
  }finally{await rm(dir,{recursive:true,force:true});}
});


test('UTF-8 metadata counts toward quota, terminal status survives trimming',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'orderflow-utf8-'));
  try{
    const file=join(dir,'history.json'),s=fixture();
    const terminal={...s,status:'INSUFFICIENT_DATA',reason:'Соединение потеряно',frames:s.frames.slice(3,5)};
    const maxBytes=bytes([terminal]);
    assert.ok(maxBytes>JSON.stringify([terminal]).length);
    const store=createOrderFlowStore(file,{maxBytes,now:()=>start+28000});
    await store.append({...s,frames:s.frames.slice(0,2)});
    await store.append({...terminal,frames:s.frames.slice(2,5)});
    assert.deepEqual(await store.read(symbol),terminal);
    assert.equal(Buffer.byteLength(await readFile(file,'utf8')),maxBytes);
    assert.equal(compactFlowContext(await store.read(symbol),symbol,start+6000),null);
  }finally{await rm(dir,{recursive:true,force:true});}
});
