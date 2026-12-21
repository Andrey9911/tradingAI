import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const { AIService } = await import(pathToFileURL(resolve('src/services/aiService.mjs')).href);
const print = value => console.log(JSON.stringify(value));
const primary = '~z-ai/glm-latest:free';
const prime = 'prime-intellect/intellect-4:free';
const glm = 'z-ai/glm-5.3:free';
const nvidia = 'nvidia/nemotron-3-ultra-550b-a55b:free';
const gemma = 'google/gemma-4-31b-it:free';
const prompt = {messages:[{role:'user',content:'Reply with just OK.'}],max_tokens:512,temperature:0.1};
const good = { choices:[{message:{content:'OK'},finish_reason:'stop'}] };
const rate = provider_name => ({ error:{code:429,message:'Upstream provider is rate-limited',metadata:{limit_source:'upstream_provider_shared_pool',provider_name}} });
const quota = {error:{code:429,message:'Account limit',metadata:{limit_source:'openrouter_free_tier_per_minute'}}};
const unknown400 = {error:{code:400,message:'Upstream rejected input',metadata:{provider_name:'Nvidia'}}};
const model400 = {error:{code:400,message:'Model does not support response_format'}};
const scenarios = [
  {name:'replay-429-429-429-400',models:[primary,prime,glm,nvidia,gemma],replies:[[429,rate('Decart')],[429,rate('PrimeIntellect')],[429,rate('Decart')],[400,unknown400]],codes:['PROVIDER','PROVIDER','PROVIDER','HTTP']},
  {name:'upstream-429-then-200',models:[primary,gemma],replies:[[429,rate('Decart')],[200,good]],codes:[]},
  {name:'account-429-no-fallback',models:[primary,gemma],replies:[[429,quota]],codes:['QUOTA']},
  {name:'model-specific-400-then-200',models:[nvidia,gemma],replies:[[400,model400],[200,good]],codes:[],extra:{response_format:{type:'json_object'}}},
  {name:'invalid-request-400-no-fallback',models:[nvidia,gemma],replies:[[400,unknown400]],codes:['HTTP']},
];
const realFetch=globalThis.fetch;
const info=console.info, warn=console.warn;
const api=new AIService();
const base='https://openrouter.ai/api/v1';
function safe(value) {
  if (typeof value!=='string') return null;
  return value.replaceAll(api.apiKey || '__NO_KEY__','[redacted]')
    .replace(/\b(?:sk-or|sb_secret)[-_][\w-]+/gi,'[redacted]')
    .replace(/Bearer +[^\s"']+/gi,'Bearer [redacted]').slice(0,300);
}
function summary(res,body) {
  const e=body?.error, meta=e?.metadata;
  let upstream=null;
  if (typeof meta?.raw==='string') {
    try {
      const parsed=JSON.parse(meta.raw);
      upstream=safe(parsed.error?.message ?? parsed.message ?? parsed.error);
    } catch {}
  }
  return {http:res.status,errorCode:e?.code??null,limitSource:safe(meta?.limit_source),
    provider:safe(meta?.provider_name),retryAfter:safe(res.headers.get('retry-after')),
    message:safe(e?.message),upstream,finishReason:safe(body?.choices?.[0]?.finish_reason),
    content:safe(body?.choices?.[0]?.message?.content)};
}
try {
  console.info=()=>{};
  console.warn=()=>{};
  if (!process.argv.includes('--live')) {
    api.apiKey='offline-test';
    process.env.OPENROUTER_REQUEST_INTERVAL_MS='25';
    for (const s of scenarios) {
      const wire=[];
      api.models=s.models;
      globalThis.fetch=async (_url,init)=>{
        const pair=s.replies[wire.length]; 
        assert.ok(pair,'unexpected extra request');
        const [status,body]=pair;
        wire.push({request:JSON.parse(init.body),response:{status,body}});
        return Response.json(body,{status});
      };
      let codes=[], result;
      try { result=await api.chatWithModelFallback({...prompt,...s.extra}); }
      catch (e) { codes=e.codes ?? [e.name]; }
      assert.deepEqual(codes,s.codes);
      assert.equal(wire.length,s.replies.length);
      if (!codes.length) assert.deepEqual(result,good);
      print({case:s.name,wire,result:result?.choices?.[0]?.message?.content??codes});
    }
  } else {
    const catalog=await realFetch(base+'/models',{signal:AbortSignal.timeout(12000)});
    const data=(await catalog.json()).data;
    print({step:'catalog',http:catalog.status,count:data?.length});
    if (!catalog.ok || !Array.isArray(data)) throw Error('CATALOG_UNAVAILABLE');
    if (!api.apiKey?.trim()) {
      api.models=[gemma];
      try { await api.chatWithModelFallback(prompt); } 
      catch(e) { print({step:'chatWithModelFallback',result:e.codes}); }
      process.exitCode=2;
    } else {
      let last;
      const zero = x => (typeof x==='number' || typeof x==='string' && x.trim()) && Number(x)===0;
      const ids=process.argv.slice(process.argv.indexOf('--live')+1);
      for (const id of [...new Set(ids.length?ids:[nvidia,gemma])].slice(0,5)) {
        const m=data.find(x=>x.id===id), p=m?.pricing;
        if (!id.endsWith(':free') || !zero(p?.prompt) || !zero(p?.completion) ||
          [p?.request,p?.internal_reasoning].some(v=>v!=null&&!zero(v)) ||
          !m.architecture?.input_modalities?.includes('text') || !m.architecture?.output_modalities?.includes('text')) {
          print({step:'skipped',model:id,reason:'not verified free text model'});
          continue;
        }
        api.models=[id];
        last=null;
        globalThis.fetch=async (url,init)=>{
          const res=await realFetch(url,init);
          const body=await res.clone().json().catch(()=>null);
          last=summary(res,body);
          print({step:'wire',request:JSON.parse(init.body),response:last});
          return res;
        };
        let codes=[];
        try { await api.chatWithModelFallback(prompt); } catch(e) { codes=e.codes??[e.name]; }
        print({step:'result',model:id,codes});
        if (codes.some(code=>['KEY','QUOTA','BUDGET'].includes(code))) break;
        if (codes.includes('PROVIDER')) {
          const seconds=Number(last?.retryAfter);
          const wait=Number.isFinite(seconds)?Math.max(3.2,seconds):3.2;
          if (wait>10) break;
          await delay(wait*1000);
        } else await delay(3200);
      }
    }
  }
} finally {
  globalThis.fetch=realFetch;
  console.info=info;
  console.warn=warn;
}
