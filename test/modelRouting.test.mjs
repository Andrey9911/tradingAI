import test from 'node:test';
import assert from 'node:assert/strict';
import {routeOpenRouter} from '../src/services/modelRouting/transport.mjs';
import {logModelRouting} from '../src/services/modelRouting/logger.mjs';

const good={choices:[{message:{content:'verdict'}}]};
const response=(status,body)=>({ok:status<400,status,json:async()=>body,headers:new Headers()});
const run=overrides=>routeOpenRouter({route:'chat',apiKey:'test-private-key',
  models:['test/old:free','test/good:free'], request:{messages:[{role:'user',content:'private prompt'}]},...overrides});

test('text transport retries a missing model and logs only allowlisted attempt data',async t=>{
  const calls=[];
  const printed=[];
  t.mock.method(console,'warn',(...args)=>{printed.push(args);});
  t.mock.method(console,'info',(...args)=>{printed.push(args);});
  t.mock.method(globalThis,'fetch',async (_url,options)=>{
    const body=JSON.parse(options.body);
    calls.push(body.model);
    assert.deepEqual(body.provider.max_price,{prompt:0,completion:0});
    return calls.length===1 ? response(404,{error:{message:'PRIVATE_PROVIDER_RESPONSE'}}) : response(200,good);
  });
  const result=await run({onStatusUpdate:async()=>{throw Error('private Telegram failure');}});
  assert.equal(result.value,'verdict');
  assert.deepEqual(calls,['test/old:free','test/good:free']);
  const logs=JSON.stringify(printed);
  assert.match(logs,/"event":"retry".*"code":"MODEL"/);
  for (const secret of ['PRIVATE_PROVIDER_RESPONSE','test-private-key','private prompt','private Telegram failure','verdict'])
    assert.equal(logs.includes(secret),false);
});

test('global 429, budget or credentials must not start the next model',async t=>{
  let code=429,calls=0;
  t.mock.method(globalThis,'fetch',async()=>{
    calls++;
    return response(code,{error:{metadata:{limit_source:'openrouter_free_tier_per_minute'}}});
  });
  for (const [http,want] of [[429,/квоты/],[402,/бюджета/],[401,/ключ/]]) {
    code=http;
    await assert.rejects(run(),want);
  }
  assert.equal(calls,3);
});

test('vision retries malformed or absent text, excludes paid models and returns actual model',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async (_url,opts)=>{
    const body=JSON.parse(opts.body);
    calls.push(body.model);
    assert.equal(body.messages[0].content[1].type,'image_url');
    return calls.length===1?response(200,{choices:[{message:{content:''}}]}):response(200,good);
  });
  const request={messages:[{role:'user',content:[{type:'text',text:'test'},{type:'image_url',image_url:{url:'data:...'}}]}]};
  const result=await run({route:'vision',request,models:['test/paid','test/old:free','test/good:free']});
  assert.deepEqual(calls,['test/old:free','test/good:free']);
  assert.deepEqual([result.model,result.value],['test/good:free','verdict']);
});

test('external cancellation prevents further attempts, even if fetch ignores the abort',async t=>{
  const control=new AbortController();
  let calls=0;
  t.mock.method(globalThis,'fetch',()=>{calls++;queueMicrotask(()=>control.abort());return new Promise(()=>{});});
  await assert.rejects(run({signal:control.signal}),/таймаут/);
  assert.equal(calls,1);
});

test('logger rejects arbitrary fields and invalid route values',t=>{
  const printed=[];
  t.mock.method(console,'warn',(...args)=>{printed.push(args);});
  logModelRouting({route:'chat',event:'failed',model:'not a model SECRET',http:502,code:'UPSTREAM',
    token:'SECRET',response:'SECRET',image:'SECRET',operation:'SECRET'});
  logModelRouting({route:'SECRET',event:'failed'});
  assert.deepEqual(printed,[['[OpenRouter]',{route:'chat',event:'failed',http:502,code:'UPSTREAM'}]]);
});

test('truncated replies log only the operation and numeric token counters',async t=>{
  const printed=[];
  let calls=0;
  t.mock.method(console,'warn',(...args)=>{printed.push(args);});
  t.mock.method(console,'info',(...args)=>{printed.push(args);});
  t.mock.method(globalThis,'fetch',async (_url,options)=>{
    const wire=JSON.parse(options.body);
    assert.equal(wire.max_tokens,512);
    assert.equal('operation' in wire,false);
    return ++calls===1 ? response(200,{
      choices:[{finish_reason:'length',message:{content:'PRIVATE_PARTIAL',reasoning:'PRIVATE_REASONING'}}],
      usage:{completion_tokens:512,completion_tokens_details:{reasoning_tokens:500}},
    }) : response(200,good);
  });
  const result=await run({operation:'entry_signal',request:{max_tokens:512}});
  assert.equal(result.value,'verdict');
  assert.equal(calls,2);
  const retry=printed[0][1];
  assert.equal(retry.code,'TRUNCATED');
  assert.equal(retry.operation,'entry_signal');
  assert.deepEqual([retry.max_tokens,retry.completion_tokens,retry.reasoning_tokens],[512,512,500]);
  assert.equal('max_tokens' in printed[1][1],false);
  assert.doesNotMatch(JSON.stringify(printed),/PRIVATE_PARTIAL|PRIVATE_REASONING|test-private-key/);
});

test('truncation logging omits missing or malformed usage and unrecognized operations',async t=>{
  const printed=[];
  t.mock.method(console,'warn',(...args)=>{printed.push(args);});
  t.mock.method(globalThis,'fetch',async()=>response(200,{
    choices:[{finish_reason:'length',message:{content:'partial'}}],
    usage:{completion_tokens:'PRIVATE_VALUE'},
  }));
  await assert.rejects(run({operation:'PRIVATE_OPERATION',
    models:['test/old:free'],request:{max_tokens:100}}),error=>error.codes[0]==='TRUNCATED');
  const logged=printed[0][1];
  assert.equal(logged.max_tokens,100);
  assert.equal('completion_tokens' in logged,false);
  assert.equal('reasoning_tokens' in logged,false);
  assert.equal('operation' in logged,false);
  assert.doesNotMatch(JSON.stringify(logged),/PRIVATE/);
});


test('provider 429 respects Retry-After and logs bounded diagnostic fields',async t=>{
  const printed=[]; let calls=0; const started=Date.now();
  t.mock.method(console,'warn',(...args)=>printed.push(args));
  t.mock.method(globalThis,'fetch',async()=>{
    if (++calls>1) return response(200,good);
    return {...response(429,{error:{metadata:{limit_source:'upstream_provider_shared_pool',provider_name:'Test Provider'}}}),headers:new Headers({'retry-after':'0.02'})};
  });
  await run();
  assert.ok(Date.now()-started>=15);
  assert.equal(printed[0][1].retryAfterMs,20);
  assert.equal(printed[0][1].provider,'Test Provider');
  assert.equal(printed[0][1].limitSource,'upstream_provider_shared_pool');
});

test('cancelling during provider cooldown prevents the next request',async t=>{
  const controller=new AbortController(); let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return {...response(429,{error:{metadata:{limit_source:'upstream_provider_shared_pool'}}}),headers:new Headers({'retry-after':'60'})};});
  const timer=setTimeout(()=>controller.abort(),20);
  try {await assert.rejects(run({signal:controller.signal}));assert.equal(calls,1);} finally {clearTimeout(timer);}
});
