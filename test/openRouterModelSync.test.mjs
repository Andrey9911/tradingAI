import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';

test('bot follows the shared extension file, order, Telegram edits and read failures on one instance',{timeout:3000},async t=>{
  const original=process.cwd();
  const dir=await mkdtemp(join(tmpdir(),'trading-model-sync-'));
  const previousEnv=process.env.OPENROUTER_FREE_MODELS;
  process.chdir(dir);
  process.env.OPENROUTER_FREE_MODELS='test/obsolete:free';
  t.after(async()=>{
    process.chdir(original);
    if (previousEnv===undefined) delete process.env.OPENROUTER_FREE_MODELS;
    else process.env.OPENROUTER_FREE_MODELS=previousEnv;
    await rm(dir,{recursive:true,force:true});
  });
  const aiModule=await import('../src/services/aiService.mjs');
  const disk=await import('../src/services/modelRouting/modelStore.mjs');
  const instance=new aiModule.AIService();
  instance.apiKey='mock';
  const file=join(dir,'data','extension-openrouter-models.json');
  const [a,b,c,d]=['test/a:free','test/b:free','test/c:free','test/d:free'];
  const catalog=[a,b,c,d].map(id=>({id,context_length:64000,pricing:{prompt:'0',completion:'0'},
    architecture:{input_modalities:['text','image'],output_modalities:['text']}}));
  const requests=[];
  let formatFailures=0;
  t.mock.method(globalThis,'fetch',async (url,opts)=>{
    if (String(url).includes('/api/v1/models')) return {ok:true,json:async()=>({data:catalog})};
    requests.push(JSON.parse(opts.body).model);
    const body={choices:[{message:{content:formatFailures-- > 0?'bad text':'{"kind":"WATCH","note":"Тест."}'}}]};
    return {status:200,ok:true,json:async()=>body,text:async()=>JSON.stringify(body)};
  });

  assert.deepEqual(await aiModule.getOpenRouterFreeModels(),['openrouter/free']);
  await disk.saveVisionModels([b,a],false);
  await instance.chatWithModelFallback({messages:[]});
  assert.equal(requests.at(-1),b);
  await disk.saveVisionModels([a,b]);
  await instance.reviewOpenPosition({kind:'WATCH'});
  assert.equal(requests.at(-1),a);

  await Promise.all([
    disk.changeVisionModels(ids=>[...ids,c]),disk.changeVisionModels(ids=>[...ids,d]),
  ]);
  assert.deepEqual((await disk.readVisionModels()).activeModels,[a,b,c,d]);
  assert.deepEqual(await aiModule.getOpenRouterFreeModels(),[a,b,c,d]);
  formatFailures=2;
  await instance.reviewOpenPosition({kind:'WATCH'});
  assert.deepEqual(requests.slice(-3),[a,b,c]); // saved order, not a hidden static fallback
  assert.deepEqual(aiModule.OPENROUTER_FREE_MODELS,[a,b,c,d]);
  await assert.rejects(disk.changeVisionModels(ids=>[...ids,'test/paid']),/формата/);

  await writeFile(file,'{bad json');
  assert.deepEqual(await aiModule.getOpenRouterFreeModels(),[a,b,c,d]);
  await disk.saveVisionModels([d]);
  assert.deepEqual(await aiModule.getOpenRouterFreeModels(),[d]);
  await disk.saveVisionModels(undefined,true);
  assert.deepEqual(await disk.getOpenRouterFreeModels(),['openrouter/free',d]);
  await disk.saveVisionModels(undefined,false);
  assert.deepEqual(await disk.getOpenRouterFreeModels(),[d]);
  await disk.saveVisionModels(undefined,true);
  await disk.changeVisionModels(()=>[]);
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')).activeModels,[]);
  assert.deepEqual(await aiModule.getOpenRouterFreeModels(),['openrouter/free']);
});

test('chat allows a slow response body without extending position or vision budgets',async t=>{
  const {AIService}=await import('../src/services/aiService.mjs');
  const ai=new AIService();
  ai.apiKey='offline-mock';
  ai.models=['test/slow:free','test/reserve:free'];
  const timers=[];
  let position=false;
  t.mock.method(AbortSignal,'timeout',ms=>{
    const timeout=new AbortController();
    timers.push(ms);
    // Simulate the old 12s budget expiring while the body is still coming in.
    if (ms===12000) setImmediate(()=>timeout.abort());
    return timeout.signal;
  });
  const attempts=[];
  t.mock.method(globalThis,'fetch',async (_url,options)=>{
    attempts.push(JSON.parse(options.body).model);
    return {ok:true,status:200,json:async()=>{
      await new Promise(resolve=>setImmediate(()=>setImmediate(resolve)));
      return {choices:[{message:{content:position?'{"kind":"WATCH","note":"Готово."}':'OK'}}]};
    }};
  });
  const response=await ai.chatWithModelFallback({messages:[{role:'user',content:'Reply with OK.'}]});
  assert.equal(response.choices[0].message.content,'OK');
  assert.deepEqual(timers,[190000,90000]);
  assert.deepEqual(attempts,['test/slow:free']);
  timers.length=0;
  position=true;
  await ai.reviewOpenPosition({kind:'WATCH'});
  assert.deepEqual(timers,[95000,30000]);

  timers.length=0;
  position=false;
  const {routeOpenRouter}=await import('../src/services/modelRouting/transport.mjs');
  await routeOpenRouter({route:'vision',apiKey:'offline-mock',models:['test/vision:free'],
    request:{messages:[{role:'user',content:[{type:'image_url',image_url:{url:'data:image/jpeg;base64,AA=='}}]}]}});
  assert.deepEqual(timers,[55000,25000]);
});
