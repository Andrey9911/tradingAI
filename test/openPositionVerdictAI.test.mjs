import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewPositionWithFreeModels } from '../src/services/openPositionVerdictAI.mjs';

const payload={kind:'ENTRY_WARNING',market:{price1h:2,oi1h:3,relativeVolume:2}};
const run=(args={})=>reviewPositionWithFreeModels({
  apiUrl:'https://test.invalid/completions',apiKey:'secret-for-mock',models:['demo/first:free','demo/second:free'],
  payload,log:()=>{},...args,
});
const api=(status,body)=>({status,ok:status<400,json:async()=>body,headers:new Headers()});
const valid={choices:[{finish_reason:'stop',message:{content:'```json\n{"kind":"ENTRY_WARNING","assessment":"RISK_PERSISTS","note":"Тест."}\n```'}}]};

test('missing model and fenced valid response: routes only free models and applies zero price cap',async t=>{
  const calls=[];
  const logs=[];
  t.mock.method(globalThis,'fetch',async (_url,init)=>{
    const body=JSON.parse(init.body);
    calls.push(body.model);
    assert.deepEqual(body.provider.max_price,{prompt:0,completion:0});
    return calls.length===1?api(404,{error:{message:'not available'}}):api(200,valid);
  });
  assert.match(await run({models:['paid/model','demo/first:free','scaledown/toolcall:free','demo/second:free'],
    log: x=>logs.push(x)}),/Давление сохраняется/);
  assert.deepEqual(calls,['demo/first:free','demo/second:free']);
  assert.deepEqual(logs,[{model:'demo/first:free',code:'MODEL',http:404}]);
});

test('401, 402 and global 429 are explicit terminal conditions, no retry',async t=>{
  let status=401,calls=0;
  t.mock.method(globalThis,'fetch',async()=>{
    calls++;
    return api(status,{error:{metadata:{limit_source:'openrouter_free_tier_per_minute'}}});
  });
  await assert.rejects(run(),/ключ \(401\/403\)/);status=402;
  await assert.rejects(run(),/бюджета \(402\)/);status=429;
  await assert.rejects(run(),/квоты OpenRouter \(429\)/);
  assert.equal(calls,3);
});

test('upstream 429 and truncated response rotate to a third free route',async t=>{
  const models=[];
  t.mock.method(globalThis,'fetch',async (_,init)=>{
    models.push(JSON.parse(init.body).model);
    if (models.length===1) return api(429,{error:{metadata:{limit_source:'upstream_provider_shared_pool'}}});
    if (models.length===2) return api(200,{choices:[{finish_reason:'length'}]});
    return api(200,valid);
  });
  assert.match(await run({models:['openrouter/free','demo/first:free','demo/second:free']}),/Давление сохраняется/);
  assert.deepEqual(models,['openrouter/free','demo/first:free','demo/second:free']);
});

test('cancellation and missing key do not send traffic',async t=>{
  t.mock.method(globalThis,'fetch',async()=>assert.fail('no HTTP call expected'));
  await assert.rejects(run({apiKey:''}),/OPENROUTER_API_KEY/);
  await assert.rejects(run({signal:AbortSignal.abort()}),/таймаут/);
});
