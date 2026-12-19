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
  await disk.saveVisionModels([b,a]);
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
  await disk.changeVisionModels(()=>[]);
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')).activeModels,[]);
  assert.deepEqual(await aiModule.getOpenRouterFreeModels(),['openrouter/free']);
});
