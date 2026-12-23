import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp,readFile,rm,writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFootprint } from '../extension/footprint/aggregate.mjs';
import { createFootprintCache,encodeFootprint,decodeFootprint } from '../src/services/extensionFootprintCache.mjs';
const minute=60000, start=Math.floor(Date.now()/minute)*minute-2*minute;
function trade(i,S,p,v,T=start+500){return {s:'BTCUSDT',i,S,p:String(p),v:String(v),T};}
function sample(){
  const x=createFootprint('BTCUSDT',1,start);
  x.add(trade('1','Buy',100,2));x.add(trade('1','Buy',100,2));
  x.add(trade('2','Sell',100,0.5,start+800));x.add(trade('3','Buy',101,1,start+900));
  return x.snapshot();
}
test('дельта по цене, дедупликация, OHLC из последовательности сделок',()=>{
  const data=sample();assert.deepEqual(data.rows,[{price:101,buy:1,sell:0,delta:1},{price:100,buy:2,sell:0.5,delta:1.5}]);
  assert.equal(data.open,100);assert.equal(data.close,101);assert.equal(data.coverage,'OBSERVED');
});
test('направление по open/close, одинаковые high/low не задают направление',()=>{
  const a=sample(); assert.equal(decodeFootprint(encodeFootprint(a)).direction,'UP');
  assert.equal(decodeFootprint(encodeFootprint({...a,open:101,close:100})).direction,'DOWN');
  assert.equal(decodeFootprint(encodeFootprint({...a,open:100,close:100})).direction,'FLAT');
});
test('середина интервала и остановка помечаются PARTIAL',()=>{
  const x=createFootprint('BTCUSDT',1,start+1);x.add(trade('A','Sell',89,2));
  assert.equal(x.snapshot().coverage,'PARTIAL');
  const y=createFootprint('BTCUSDT',1,start);y.add(trade('A','Buy',5,1));
  assert.equal(y.snapshot(false).coverage,'PARTIAL');
});
test('смена интервала, события старой свечи и чужой пары не смешиваются',()=>{
  const x=createFootprint('BTCUSDT',1,start);
  x.add(trade('a','Sell',100,1));x.add(trade('b','Buy',102,2,start+minute));
  x.add(trade('old','Sell',5,1));x.add({...trade('other','Sell',5,1,start+minute),s:'ETHUSDT'});
  assert.equal(x.snapshot().startMs,start+minute);
  assert.deepEqual(x.snapshot().rows,[{price:102,buy:2,sell:0,delta:2}]);
});
test('валидация диапазонов, дублей цены и TSV',()=>{
  const a=sample();
  assert.throws(()=>encodeFootprint({...a,symbol:'BTCUSDT\tFALSE'}),RangeError);
  assert.throws(()=>encodeFootprint({...a,rows:[...a.rows,a.rows[0]]}),RangeError);
  assert.throws(()=>decodeFootprint(encodeFootprint(a).replace(/\t1\.5\s*$/,'\t5\n')),RangeError);
  assert.ok(!encodeFootprint({...a,secret:'NO'}).includes('secret'));
});
test('асинхронный кеш: отсутствие, атомарное сохранение, очередность и ошибки',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'footprint-test-'));
  try{
    const path=join(dir,'data','demo.tsv'),cache=createFootprintCache(path),a=sample();
    assert.equal(await cache.read(),null);
    const b={...a,updatedMs:a.updatedMs+2};
    await Promise.all([cache.write(a),cache.write(b)]);
    assert.equal((await cache.read()).updatedMs,b.updatedMs);
    assert.ok((await readFile(path,'utf8')).startsWith('source\tsymbol'));
    assert.throws(()=>cache.write({...b,symbol:'NO'}),RangeError);
    assert.equal((await cache.read()).updatedMs,b.updatedMs);
    await writeFile(path,'invalid\n');
    await assert.rejects(cache.read(),RangeError);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('публичная подписка Bybit: без ключа, без второго сокета, дедупликация и отмена',async()=>{
  const Orig=globalThis.WebSocket;
  const sockets=[];
  class MockSocket {
    constructor(url){this.url=url;this.readyState=0;this.sent=[];sockets.push(this);}
    send(s){this.sent.push(JSON.parse(s));}
    close(){this.readyState=3;this.onclose?.();}
    message(value){this.onmessage?.({data:JSON.stringify(value)});}
  }
  globalThis.WebSocket=MockSocket;
  const {startFootprint,stopFootprint,footprintState}=await import('../extension/footprint/socket.mjs');
  try{
    startFootprint('BTCUSDT',5);
    const socket=sockets[0];assert.equal(socket.url,'wss://stream.bybit.com/v5/public/linear');
    socket.readyState=1;socket.onopen();
    assert.deepEqual(socket.sent,[{op:'subscribe',args:['publicTrade.BTCUSDT','orderbook.50.BTCUSDT']}]);
    socket.message({op:'subscribe',success:true});
    const t=trade('same','Buy',100,1,Date.now());
    socket.message({topic:'publicTrade.BTCUSDT',data:[t,t]});
    assert.equal(footprintState().snapshot.rows[0].buy,1);
    startFootprint('ETHUSDT',1);
    assert.equal(socket.readyState,3);
    assert.equal(footprintState().snapshot,null);
    assert.equal(sockets.length,2);
  }finally{stopFootprint();globalThis.WebSocket=Orig;}
});
test('новые API-маршруты: токен, подтверждение ID, кеш и ошибка валидации',async()=>{
  const raw=await readFile(new URL('../src/composers/extensionApi.mjs',import.meta.url),'utf8');
  const handlers=new Map();
  const router={use(fn){handlers.set('auth',fn);},get(p,f){handlers.set('GET '+p,f);},put(p,f){handlers.set('PUT '+p,f);},post(){}};
  const source=raw.replace(/^import .*;\n/gm,'').replace(/^export /gm,'');
  const create=new Function('Router','process',source+'\nreturn createExtensionApiRouter;')(()=>router,{env:{OWNER_ID:'42',EXTENSION_API_TOKEN:'fixture-token'}});
  let checks=0,data=null;
  create({api:{async getChat(id){checks++;return {id,type:'private'};}}},{
    footprintCache:{async read(){return data;},async write(x){data=decodeFootprint(encodeFootprint(x));return data;}}
  });
  async function run(verb,path,{token='fixture-token',query={},body}={}){
    const req={query,body,get:()=>token};const res={code:200,body:null,status(c){this.code=c;return this;},json(x){this.body=x;return this;}};
    await handlers.get('auth')(req,res,()=>handlers.get(verb+' '+path)(req,res));return res;
  }
  const link='/api/extension/link-status',fp='/api/extension/footprint';
  assert.equal((await run('GET',fp,{token:'invalid'})).code,401);
  assert.equal((await run('GET',link,{query:{telegramUserId:'43'}})).body.telegram,'OWNER_NOT_MATCHED');
  assert.equal(checks,0);
  assert.equal((await run('GET',link,{query:{telegramUserId:'42'}})).body.telegram,'OWNER_CHAT_OK');
  assert.equal((await run('GET',fp)).body.snapshot,null);
  assert.equal((await run('PUT',fp,{body:{symbol:'x'}})).code,400);
  const a=sample();assert.equal((await run('PUT',fp,{body:a})).body.snapshot.symbol,'BTCUSDT');
  assert.equal((await run('GET',fp)).body.snapshot.rows[1].delta,1.5);
});
