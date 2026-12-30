import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {performance,monitorEventLoopDelay} from 'node:perf_hooks';
import {createTelegramNewsIngestion,normalizeTelegramNewsMessage} from '../src/services/newsOrderFlow/telegramIngestion.mjs';
import {createTelegramNewsStateStore} from '../src/services/newsOrderFlow/telegramStateStore.mjs';

const NOW=1798600000000;
const channel=(id='101')=>({channelId:id,handle:'@news'+id,username:'news'+id});
const msg=(id,text='news '+id,c='101',extra={})=>({id,date:NOW/1000-1,peerId:{channelId:c},message:text,...extra});
const empty=()=>({version:1,channels:{}});
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};};
const tick=()=>new Promise(resolve=>setImmediate(resolve));

class FakeClient{
  constructor(history={}){
    this.history=history;this.listeners=new Map();this.connected=true;this.calls=[];this.added=0;this.removed=0;this.failure=null;
  }
  addEventHandler(fn,ev){this.listeners.set(ev,fn);this.added++;}
  removeEventHandler(fn,ev){assert.equal(this.listeners.get(ev),fn);this.listeners.delete(ev);this.removed++;}
  async getMessages(entity,options){
    this.calls.push({channel:entity.id,...options});
    if(this.failure){const err=this.failure;this.failure=null;throw err;}
    const source=[...(this.history[entity.id]||[])].sort((a,b)=>a.id-b.id);
    return options.reverse?source.filter(x=>x.id>options.minId).slice(0,options.limit):source.reverse().slice(0,options.limit);
  }
  emit(kind,message){for(const [ev,fn] of this.listeners)if(ev.kind===kind)fn({message});}
}
function fixture({history={},channels=[channel()],checkpoint=empty(),sink,options={}}={}){
  const env={now:NOW,channels,client:new FakeClient(history),checkpoint:structuredClone(checkpoint),
    delivered:[],errors:[],timers:new Map(),managerCalls:0,saveCalls:0,failSave:false,session:true};
  const manager={async runPersistentAction(fn,opts){
    assert.equal(opts.retryFloodWait,false);env.managerCalls++;return fn(env.client);
  }};
  const store={async read(){return structuredClone(env.checkpoint)},async save(next){
    env.saveCalls++;
    if(env.failSave){env.failSave=false;throw new Error('disk failed');}
    env.checkpoint=structuredClone(next);
  }};
  function create(){
    return createTelegramNewsIngestion({
      manager,listChannels:async()=>env.channels,resolveChannel:async(_,c)=>({id:c.channelId,className:'Channel'}),
      createNewMessageEvent:()=>({kind:'NEW'}),createEditedMessageEvent:()=>({kind:'EDIT'}),
      canRun:async()=>env.session,store,onPost:async(p,meta)=>{if(sink)await sink(p,meta);env.delivered.push(p)},
      clock:()=>env.now,schedule:(fn,delay)=>{const key={};env.timers.set(key,{fn,delay});return key},
      cancel:key=>env.timers.delete(key),onError:e=>env.errors.push(e),
      ...options,
    });
  }
  return {...env,env,create,get client(){return env.client}};
}

test('normalizer accepts only selected channel identity, bounds text and rejects future or malformed timestamps',()=>{
  const base=msg(1,'x'.repeat(10000));
  const p=normalizeTelegramNewsMessage(base,channel(),{receivedAt:NOW});
  assert.equal(p.text.length,8192);assert.equal(p.channelId,'101');
  assert.equal(p.sourceUrl,'https://t.me/news101/1');assert.equal(p.publishedAt,NOW-1000);
  assert.match(p.idempotencyKey,/^101:1:[a-f0-9]{64}$/);
  for(const candidate of [msg(2,'x','999'),{...msg(2),peerId:{userId:'101'}},
    msg(2,'x','101',{out:true}),msg(2,'x','101',{date:NOW/1000+100}),
    msg(2,'x','101',{editDate:NOW/1000-2}),msg(-1)])assert.equal(normalizeTelegramNewsMessage(candidate,channel(),{receivedAt:NOW}),null);
});

test('missing session does not connect, subscribe, or initiate authentication',async()=>{
  const f=fixture();f.env.session=false;const a=f.create();await a.start();
  assert.equal(f.env.managerCalls,0);assert.equal(a.status().lastError,'NO_EXISTING_SESSION');
  assert.equal(f.env.timers.size,1);await a.stop();assert.equal(f.env.timers.size,0);
});

test('startup registers one pair of listeners; events only from selected channels; no duplicates on reconnect sweep',async()=>{
  const f=fixture({history:{101:[msg(1)]}});const a=f.create();await a.start();
  assert.deepEqual(f.env.delivered.map(x=>x.messageId),[1]);
  assert.equal(f.client.listeners.size,2);
  f.client.emit('NEW',msg(2));f.client.emit('NEW',msg(2));f.client.emit('NEW',msg(3,'private','999'));
  await a.waitForIdle();
  assert.deepEqual(f.env.delivered.map(x=>x.messageId),[1,2]);
  f.client.history[101].push(msg(2));await a.reconcile();
  assert.equal(f.client.added,2);assert.equal(f.env.checkpoint.channels[101].cursor,2);
  assert.equal(f.env.delivered.length,2);
  await a.stop();assert.equal(f.client.listeners.size,0);assert.equal(f.env.timers.size,0);
});

test('out-of-order event does not advance cursor over missing history',async()=>{
  const f=fixture({history:{101:[msg(10)]}});const a=f.create();await a.start();
  f.client.emit('NEW',msg(13));await a.waitForIdle();
  assert.equal(f.env.checkpoint.channels[101].cursor,10);
  f.client.history[101].push(msg(11),msg(12),msg(13));
  await a.reconcile();
  assert.deepEqual(f.env.delivered.map(x=>x.messageId),[10,13,11,12]);
  assert.equal(f.env.checkpoint.channels[101].cursor,13);await a.stop();
});

test('reconciliation paginates oldest-first and does not skip past failed sink',async()=>{
  let failed=false;
  const f=fixture({history:{101:[msg(10)]},options:{pageSize:2},sink:async p=>{if(p.messageId===11&&!failed){failed=true;throw new Error('sink failed')}}});
  const a=f.create();await a.start();f.client.history[101].push(msg(11),msg(12),msg(13));
  await a.reconcile();assert.equal(f.env.checkpoint.channels[101].cursor,10);
  await a.reconcile();assert.equal(f.env.checkpoint.channels[101].cursor,12);
  await a.reconcile();assert.equal(f.env.checkpoint.channels[101].cursor,13);
  assert.deepEqual(f.env.delivered.map(x=>x.messageId),[10,11,12,13]);await a.stop();
});

test('checkpoint write failure preserves cursor and retry uses exact same idempotency key',async()=>{
  const f=fixture({history:{101:[msg(10)]}});const a=f.create();await a.start();
  f.client.history[101].push(msg(11));f.env.failSave=true;await a.reconcile();
  assert.equal(f.env.checkpoint.channels[101].cursor,10);
  await a.reconcile();
  assert.equal(f.env.checkpoint.channels[101].cursor,11);
  const copies=f.env.delivered.filter(p=>p.messageId===11);
  assert.equal(copies.length,2);assert.equal(copies[0].idempotencyKey,copies[1].idempotencyKey);
  await a.stop();
});

test('editing a known publication is revision-aware including restart and old edits',async()=>{
  const f=fixture({history:{101:[msg(10)]}});let a=f.create();await a.start();
  const edit=msg(10,'correction','101',{editDate:NOW/1000});
  f.client.emit('EDIT',edit);f.client.emit('EDIT',edit);f.client.emit('NEW',msg(10));
  await a.waitForIdle();
  assert.deepEqual(f.env.delivered.map(p=>p.kind),['NEW','EDIT']);
  await a.stop();a=f.create();await a.start();f.client.emit('EDIT',edit);await a.waitForIdle();
  assert.equal(f.env.delivered.length,2);
  const edit2=msg(10,'second correction','101',{editDate:NOW/1000+1});
  f.env.now+=1000;f.client.history[101]=[edit2];f.env.now+=600000;
  await a.reconcile();
  assert.equal(f.env.delivered.at(-1).text,'second correction');assert.equal(f.env.delivered.length,3);await a.stop();
});

test('initial snapshot is bounded; stale news and outgoing/service/empty messages advance history without dispatch',async()=>{
  const f=fixture({history:{101:[
    msg(10,'old','101',{date:NOW/1000-86400}),msg(11,'my own post','101',{out:true}),
    {id:12,className:'MessageService',date:NOW/1000-1,peerId:{channelId:'101'}},
    {id:13,className:'MessageEmpty'},msg(14),
  ]}});
  const a=f.create();await a.start();assert.deepEqual(f.env.delivered.map(x=>x.messageId),[14]);
  assert.equal(f.env.checkpoint.channels[101].cursor,14);await a.stop();
});

test('invalid history payload fails closed rather than advancing over malformed row',async()=>{
  const f=fixture({history:{101:[msg(10)]}});const a=f.create();await a.start();
  f.client.history[101].push(msg(11,'bad','101',{date:0}),msg(12));
  await a.reconcile();assert.equal(f.env.checkpoint.channels[101].cursor,10);
  assert.equal(a.status().lastError,'HISTORY_INVALID_MESSAGE');await a.stop();
});

test('channel settings update without restart; removed channel cannot pass sink; resolved ID mismatch is rejected',async()=>{
  const f=fixture({history:{101:[msg(10)],102:[msg(20,'other','102')]}});
  const a=f.create();await a.start();f.env.channels=[channel('102')];
  f.client.emit('NEW',msg(11));await a.waitForIdle();
  assert.equal(f.env.delivered.length,1);await a.reconcile();
  assert.deepEqual(f.env.delivered.map(p=>p.channelId),['101','102']);
  f.client.emit('NEW',msg(21,'new','102'));await a.waitForIdle();assert.equal(f.env.delivered.at(-1).messageId,21);
  await a.stop();
  const mismatch=fixture({history:{101:[msg(10)]},options:{resolveChannel:async()=>({className:'Channel',id:'999'})}});
  const b=mismatch.create();await b.start();assert.equal(mismatch.client.calls.length,0);
  assert.equal(b.status().lastError,'CHANNEL_ID_MISMATCH');await b.stop();
});

test('FloodWait backoff is observed, then a replacement shared client attaches exactly one pair of handlers',async()=>{
  const f=fixture({history:{101:[msg(10)]},options:{reconcileEveryMs:1000}});
  const a=f.create();await a.start();
  const error=new Error('FLOOD_WAIT');error.seconds=90;f.client.failure=error;
  await a.reconcile();assert.equal(a.status().lastError,'FLOOD_WAIT');
  const calls=f.env.managerCalls;await a.reconcile();assert.equal(f.env.managerCalls,calls);
  f.env.now+=91000;
  f.client.failure=new Error('socket disconnected');await a.reconcile();
  assert.equal(f.client.listeners.size,0);assert.equal(a.status().lastError,'RECONCILE_FAILURE');
  const old=f.client;f.env.client=new FakeClient({101:[msg(10),msg(11)]});
  f.env.now+=2000;await a.reconcile();assert.equal(old.listeners.size,0);assert.equal(f.client.listeners.size,2);
  assert.equal(f.env.checkpoint.channels[101].cursor,11);await a.stop();
});

test('bounded live queue overflow is recovered from history; stop removes owned resources',async()=>{
  const gate=deferred();let blocked=false;
  const f=fixture({history:{101:[msg(1)]},options:{maxQueue:2,pageSize:2},sink:async p=>{
    if(p.messageId===2&&!blocked){blocked=true;await gate.promise;}
  }});
  const a=f.create();await a.start();
  for(let id=2;id<=7;id++){const p=msg(id);f.client.history[101].push(p);f.client.emit('NEW',p);}
  await tick();assert.equal(a.status().queueSize,2);assert.equal(a.status().overflow,3);
  gate.resolve();await a.waitForIdle();
  for(let i=0;i<4;i++)await a.reconcile();
  assert.equal(f.env.checkpoint.channels[101].cursor,7);
  assert.deepEqual(f.env.delivered.map(p=>p.messageId).sort((a,b)=>a-b),[1,2,3,4,5,6,7]);
  const timer=[...f.env.timers.values()][0];await a.stop();const calls=f.env.managerCalls;
  await timer.fn();assert.equal(f.env.managerCalls,calls);assert.equal(f.env.timers.size,0);assert.equal(f.client.listeners.size,0);
});

test('stop aborts in-flight sink and prevents later checkpoint or event callbacks',async()=>{
  let seenSignal;const gate=deferred();
  const f=fixture({history:{101:[msg(1)]},sink:async (p,{signal})=>{
    if(p.messageId===2){seenSignal=signal;await gate.promise;}
  }});
  const a=f.create();await a.start();f.client.emit('NEW',msg(2));await tick();
  await a.stop();assert.equal(seenSignal.aborted,true);assert.equal(f.client.listeners.size,0);
  gate.resolve();await a.waitForIdle();assert.equal(f.env.checkpoint.channels[101].recent[2],undefined);
});

test('real local checkpoint is atomic, bounded, private and corrupt state fails closed',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'news-telegram-'));
  try{
    const file=path.join(dir,'state.json'),store=createTelegramNewsStateStore(file,{maxBytes:1024});
    assert.deepEqual(await store.read(),empty());
    const state={version:1,channels:{101:{cursor:12,recent:{12:{changedAt:NOW,hashes:['a'.repeat(64)],text:'private forbidden'}}}}};
    await store.save(state);const raw=await readFile(file,'utf8');
    assert.equal(raw.includes('private forbidden'),false);assert.equal((await stat(file)).mode&0o777,0o600);
    const huge=structuredClone(state);huge.channels[101].recent=Object.fromEntries(Array.from({length:20},(_,i)=>[i+1,{changedAt:NOW,hashes:['a'.repeat(64)]}]));
    await assert.rejects(store.save(huge),/too large/);assert.equal(await readFile(file,'utf8'),raw);
    await writeFile(file,'{broken','utf8');await assert.rejects(store.read(),SyntaxError);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('burst simulation 10/50/100/500 keeps two listeners and one timer, processes unique messages',async t=>{
  for(const count of [10,50,100,500]){
    const f=fixture({history:{101:[]},options:{maxQueue:1000}});
    const a=f.create();await a.start();
    const histogram=monitorEventLoopDelay({resolution:10});histogram.enable();
    const cpu=process.cpuUsage(),mem=process.memoryUsage().heapUsed,begin=performance.now();
    for(let i=1;i<=count;i++){const m=msg(i);f.client.emit('NEW',m);if(i%5===0)f.client.emit('NEW',m);}
    await a.waitForIdle();histogram.disable();
    const elapsed=performance.now()-begin,deltaCpu=process.cpuUsage(cpu);
    assert.equal(f.env.delivered.length,count);assert.equal(f.client.listeners.size,2);
    assert.equal(f.env.timers.size,1);assert.equal(a.status().overflow,0);
    t.diagnostic(JSON.stringify({count,elapsedMs:+elapsed.toFixed(2),cpuMs:(deltaCpu.user+deltaCpu.system)/1000,
      heapDeltaBytes:process.memoryUsage().heapUsed-mem,eventLoopLagMaxMs:Number(histogram.max)/1e6,
      historyCalls:f.client.calls.length,checkpointWrites:f.env.saveCalls,activeListeners:f.client.listeners.size,activeTimers:f.env.timers.size}));
    await a.stop();assert.equal(f.client.listeners.size,0);assert.equal(f.env.timers.size,0);
  }
});

test('first bounded page anchors its lower cursor before sink failure, even when newer publications arrive',async()=>{
  let failed=false;
  const f=fixture({history:{101:[msg(10),msg(11)]},options:{pageSize:2},sink:async p=>{
    if(p.messageId===10&&!failed){failed=true;throw new Error('initial sink failure');}
  }});
  const a=f.create();await a.start();assert.equal(f.env.checkpoint.channels[101].cursor,9);
  assert.equal(f.env.checkpoint.channels[101].bootstrap.untilId,11);
  f.client.history[101].push(msg(12),msg(13),msg(14));await a.reconcile();
  assert.equal(f.env.checkpoint.channels[101].cursor,11);
  assert.equal(f.env.checkpoint.channels[101].bootstrap,undefined);
  await a.reconcile();await a.reconcile();assert.equal(f.env.checkpoint.channels[101].cursor,14);
  assert.deepEqual(f.env.delivered.map(p=>p.messageId),[10,11,12,13,14]);await a.stop();
});

test('missing session and malformed history never report successful reconciliation',async()=>{
  const f=fixture();f.env.session=false;const a=f.create();await a.start();
  assert.equal(a.status().lastSuccessfulReconcileAt,null);f.env.session=true;
  f.client.history[101]=[msg(1,'bad','101',{date:0})];await a.reconcile();
  assert.equal(a.status().lastSuccessfulReconcileAt,null);
  f.client.history[101]=[msg(1)];await a.reconcile();
  assert.equal(a.status().lastSuccessfulReconcileAt,NOW);await a.stop();
});
