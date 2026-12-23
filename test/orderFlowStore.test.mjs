import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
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
