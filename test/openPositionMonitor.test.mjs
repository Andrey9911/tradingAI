import test from 'node:test';
import assert from 'node:assert/strict';
import { BybitPositionWatcher } from '../src/services/bybitPositionWatcher.mjs';
import { AIService } from '../src/services/aiService.mjs';
import { normalizePosition,summarizeBehavior } from '../src/db/openPositionStore.mjs';
import { evaluateOpenPosition,positionMarketContext } from '../src/services/openPositionRules.mjs';
import { makePositionAlertWorker } from '../src/services/openPositionWorker.mjs';

const raw={symbol:'BTCUSDT',positionIdx:0,side:'Sell',size:'1',avgPrice:'100',stopLoss:'0',takeProfit:'92',updatedTime:'123'};
const hour=3600000;
const stamp=30*hour+1000;
const position={id:'p',...normalizePosition(raw)};

test('zero SL means absent and missing TP means unknown',()=>{
  assert.deepEqual([position.stop_loss,position.stop_loss_known,position.take_profit],[null,true,92]);
  assert.equal(normalizePosition({...raw,takeProfit:undefined}).take_profit_known,false);
});

test('strict 5% threshold, LONG mirror, stale and invalid prices',()=>{
  for (const [side,mark,at,kind] of [
    ['SHORT',105,stamp,'QUIET'],['SHORT',105.01,stamp,'ENTRY_WARNING'],
    ['LONG',95,stamp,'QUIET'],['LONG',94.99,stamp,'ENTRY_WARNING'],
    ['SHORT',106,stamp-121000,'NO_DATA'],['SHORT',null,stamp,'NO_DATA'],
  ]) assert.equal(evaluateOpenPosition({...position,side},mark,at,null,stamp).kind,kind);
});

test('closed candle and exact OI endpoints must align; missing volume baseline cannot fire',()=>{
  const t=30*hour;
  const candles=Array.from({length:21},(_,i)=>({t:t-(i+1)*hour,o:100,c:i?100:103,v:i?10:20,l:98,h:104}));
  const oi=[{timestamp:t,openInterest:104},{timestamp:t-hour,openInterest:100}];
  const get=(k=candles,o=oi)=>positionMarketContext(k,o,stamp);
  assert.equal(get().relativeVolume,2);
  assert.equal(evaluateOpenPosition(position,103,stamp,get(),stamp).kind,'EARLY_WARNING');
  assert.equal(evaluateOpenPosition(position,103,stamp,get(candles,[oi[0],{...oi[1],timestamp:t-2*hour}]),stamp).kind,'QUIET');
  assert.equal(evaluateOpenPosition(position,103,stamp,get(candles.slice(0,20)),stamp).kind,'QUIET');
  assert.equal(evaluateOpenPosition(position,100,stamp,{...get(),price1h:0},stamp).kind,'QUIET');
});

test('support break requires a closed candle and mark still beyond support',()=>{
  const market={end:30*hour,support:98,breakout:'DOWN',price1h:-2,relativeVolume:2};
  assert.equal(evaluateOpenPosition(position,97,stamp,market,stamp).kind,'WATCH');
  assert.equal(evaluateOpenPosition(position,99,stamp,market,stamp).kind,'QUIET');
});

test('all REST pages reconcile atomically; a failed second page never replaces snapshot',async()=>{
  let seen=0;
  const instance=new BybitPositionWatcher({apiKey:'x',apiSecret:'y',restClient:{
    getPositionInfo:async ({cursor})=>cursor?{retCode:9}:{retCode:0,result:{list:[raw],nextPageCursor:'x'}},
  },onSnapshot:()=>seen++});
  await assert.rejects(instance.syncPositions());
  assert.equal(seen,0);
  instance.restClient.getPositionInfo=async ({cursor})=>({retCode:0,result:cursor
    ?{list:[{...raw,symbol:'ETHUSDT'}]}:{list:[raw],nextPageCursor:'x'}});
  assert.equal(await instance.syncPositions(),2);
  assert.equal(seen,1);
});

test('open is persisted before AI; TP, entry correction, flip and close are visible; stale event ignored',async()=>{
  const events=[];
  const instance=new BybitPositionWatcher({apiKey:'x',apiSecret:'y',restClient:{},
    onPersist:async e=>events.push('db:'+e),onOpen:async ()=>events.push('ai')});
  assert.equal(await instance.handlePositionEvent(raw),'OPEN');
  assert.equal(await instance.handlePositionEvent({...raw,takeProfit:'90',updatedTime:'124'}),'TP_UPDATED');
  assert.equal(await instance.handlePositionEvent({...raw,takeProfit:'90',avgPrice:'102',updatedTime:'125'}),'ENTRY_UPDATED');
  assert.equal(await instance.handlePositionEvent(raw),null);
  assert.equal(await instance.handlePositionEvent({...raw,side:'Buy',updatedTime:'126'}),'FLIP');
  assert.equal(await instance.handlePositionEvent({...raw,size:'0',updatedTime:'127'}),'CLOSE');
  assert.deepEqual(events,['db:OPEN','ai','db:TP_UPDATED','db:ENTRY_UPDATED','db:FLIP','ai','db:CLOSE']);
});

test('failed persistence must not launch AI or advance cache',async()=>{
  let opens=0, first=true;
  const instance=new BybitPositionWatcher({apiKey:'x',apiSecret:'y',restClient:{},onOpen:()=>opens++,
    onPersist:async()=>{if(first) {first=false;throw new Error('db unavailable');}}});
  await assert.rejects(instance.handlePositionEvent(raw));
  assert.equal(opens,0);
  assert.equal(instance.positions.size,0);
  assert.equal(await instance.handlePositionEvent(raw),'OPEN');
});

test('worker deduplicates, remembers threshold across restart, and re-arms below 4%',async()=>{
  let mark=106;
  const messages=[];
  let state=null;
  const config={list:async()=>[{...position,alert_kind:state}],sync:async()=>{},
    quote:async()=>({mark,at:stamp}),context:async()=>null,pause:async()=>{},now:()=>stamp,
    notify:async v=>messages.push(v),setAlert:async(_id,k)=>{state=k;},onError:e=>assert.fail(e.message)};
  const a=makePositionAlertWorker(config);
  await a.run();await a.run();
  const b=makePositionAlertWorker(config);
  await b.run();
  mark=103;await b.run();
  mark=106;await b.run();
  assert.equal(messages.length,2);
  assert.match(messages[0],/SL: не задан/);
});

test('hedged positions share market read; full hourly context cached',async()=>{
  let quotes=0,contexts=0;
  const worker=makePositionAlertWorker({list:async()=>[position,{...position,id:'other',side:'LONG'}],
    sync:async()=>{},quote:async()=>{quotes++;return {mark:100,at:stamp};},
    context:async()=>{contexts++;return {end:30*hour,price1h:0,oi1h:1};},
    notify:async()=>assert.fail('unexpected alert'),pause:async()=>{},now:()=>stamp});
  await worker.run();await worker.run();
  assert.equal(quotes,2);
  assert.equal(contexts,1);
});

test('history DTO excludes individual trades and AI rejects mismatched conclusions or paid-only routing',async t=>{
  const patterns=summarizeBehavior({patterns:[{pattern_id:'pattern',name:'test',status:'hypothesis',evidence_trade_ids:['private-id']}]});
  assert.equal(JSON.stringify(patterns).includes('private-id'),false);
  let calls=0;
  t.mock.method(globalThis,'fetch',async (_url,req)=>{
    calls++;
    const body=JSON.parse(req.body);
    assert.equal(body.model,calls===1?'demo/known:free':'openrouter/free');
    assert.match(body.messages[1].content,/behaviorPatterns/);
    const response={kind:calls===1?'EARLY_WARNING':'WATCH',note:'Тест'};
    return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify(response)}}]})};
  });
  const ai=new AIService();ai.apiKey='fake';ai.models=['demo/known:free'];
  assert.equal(await ai.reviewOpenPosition({kind:'WATCH',behaviorPatterns:patterns}),'Тест');
  ai.models=['paid/model'];
  await assert.rejects(ai.reviewOpenPosition({kind:'WATCH',behaviorPatterns:patterns}),/бесплатная текстовая модель/);
  assert.equal(calls,2);
});

test('the existing signal prompt receives historical patterns only when supplied', async ()=>{
  const ai=new AIService();
  const prompts=[];
  ai.chatWithModelFallback=async req=>{
    prompts.push(req.messages.map(x=>x.content).join(' '));
    return {choices:[{message:{content:'{"verdict":"ЖДАТЬ","riskLevel":"LOW","reason":"Нет подтверждения"}'}}]};
  };
  await ai.evaluateDiscoveredToken({ticker:'BTC',behaviorPatterns:[{id:'sentinel-historical-test'}]});
  await ai.evaluateDiscoveredToken({ticker:'BTC'});
  assert.match(prompts[0],/sentinel-historical-test/);
  assert.doesNotMatch(prompts[1],/Исторические гипотезы о поведении/);
});

test('position store uses the shared Supabase project and never falls back to a public key',async ()=>{
  const originalKey=process.env.SUPABASE_ANON_KEY;
  process.env.SUPABASE_ANON_KEY ||= 'offline-test-anon';
  let db;
  try { db=await import('../src/db/supabaseClient.mjs'); }
  finally {
    if (originalKey===undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY=originalKey;
  }
  const {supabase,createOpenPositionStore}=db;
  let calls=0;
  const fake=(url,key,options)=>{
    calls++;
    assert.equal(url,supabase.supabaseUrl);
    assert.equal(key,'offline-test-server-key');
    assert.equal(options.auth.persistSession,false);
    return {rpc:async (name,params)=>{
      assert.equal(name,'reconcile_open_positions');
      assert.equal(params.p_owner,'owner');
      assert.equal(params.p_rows[0].take_profit,92);
      return {data:null,error:null};
    }};
  };
  assert.equal(createOpenPositionStore({},fake),null);
  for (const key of [undefined,'anon-test','sb_publishable_test'])
    assert.throws(()=>createOpenPositionStore({POSITION_MONITOR_ENABLED:'true',
      SUPABASE_ANON_KEY:'anon-test',SUPABASE_SERVICE_ROLE_KEY:key},fake),/SUPABASE_SERVICE_ROLE_KEY/);
  assert.equal(calls,0);
  const store=createOpenPositionStore({POSITION_MONITOR_ENABLED:'true',
    SUPABASE_SERVICE_ROLE_KEY:'offline-test-server-key'},fake);
  await store.reconcile('owner','account',[raw]);
  assert.equal(calls,1);
});

test('existing server client writes snapshots and opens without a second key',async t=>{
  const originalKey=process.env.SUPABASE_ANON_KEY;
  process.env.SUPABASE_ANON_KEY='sb_secret_offline-test';
  let db;
  try { db=await import('../src/db/supabaseClient.mjs?existing-server-key'); }
  finally {
    if (originalKey===undefined) delete process.env.SUPABASE_ANON_KEY;
    else process.env.SUPABASE_ANON_KEY=originalKey;
  }
  const writes=[];
  t.mock.method(db.supabase,'rpc',async (name,params)=>{
    writes.push([name,params.p_owner,params.p_account,params.p_rows[0].symbol]);
    return {data:null,error:null};
  });
  t.mock.method(db.supabase,'from',name=>({upsert:async (row,options)=>{
    writes.push([name,row.owner_id,row.account_ref,row.symbol,options.onConflict]);
    return {data:null,error:null};
  }}));
  const env={POSITION_MONITOR_ENABLED:'true'};
  const store=db.createOpenPositionStore(env,()=>assert.fail('must reuse existing client'));
  await store.reconcile('owner','account',[raw]);
  await store.upsert('owner','account',raw);
  assert.deepEqual(writes,[
    ['reconcile_open_positions','owner','account','BTCUSDT'],
    ['open_positions','owner','account','BTCUSDT','owner_id,account_ref,symbol,position_idx,side'],
  ]);
});

test('ENTRY_WARNING publishes immediately, even if alert-state storage or market reads fail',async()=>{
  const steps=[];
  const worker=makePositionAlertWorker({
    list:async()=>[position],sync:async()=>{},quote:async()=>({mark:106,at:stamp}),
    context:async()=>{steps.push('market');throw new Error('Bybit timeout');},
    loadBehavior:async()=>{throw new Error('DB timeout');},
    pause:async()=>{},now:()=>stamp,notify:async text=>{steps.push('alert');assert.match(text,/больше 5%/);},
    setAlert:async()=>{throw new Error('DB write');},onError:()=>steps.push('write failed'),
    reportVerdict:async ({run})=>{steps.push('progress');assert.equal(await run(),'Недостаточно данных');},
    explain:async (payload)=>{
      assert.equal(payload.kind,'ENTRY_WARNING');
      assert.equal(payload.market.mark,106);
      assert.equal(payload.market.oi1h,undefined);
      assert.equal(payload.behaviorPatterns,null);
      assert.equal(payload.position.takeProfit,92);
      steps.push('model');
      return 'Недостаточно данных';
    },
  });
  await worker.run();await worker.drainVerdicts();
  assert.equal(steps[0],'alert');
  assert.ok(steps.indexOf('progress')<steps.indexOf('market'));
  assert.ok(steps.includes('model'));
  assert.ok(steps.includes('write failed'));
});

test('one hanging verdict times out without blocking the next alert or verdict',async()=>{
  const first={...position,symbol:'BTCUSDT'};
  const second={...position,symbol:'ETHUSDT',id:'q'};
  const alerts=[],reports=[];
  const worker=makePositionAlertWorker({
    list:async()=>[first,second],sync:async()=>{},quote:async()=>({mark:106,at:stamp}),context:async()=>null,
    pause:async()=>{},now:()=>stamp,notify:async text=>{alerts.push(text);},
    verdictTimeoutMs:25,reportVerdict:async ({symbol,run})=>{reports.push([symbol,await run()]);},
    explain:async (payload)=>payload.symbol==='BTCUSDT'?new Promise(()=>{}):'Вердикт готов',
  });
  await worker.run();
  assert.equal(alerts.length,2);
  await worker.drainVerdicts();
  assert.match(reports[0][1],/вовремя/);
  assert.deepEqual(reports[1],['ETHUSDT','Вердикт готов']);
});

test('stop cancels an active verdict and drops the queue',async()=>{
  let started,release;
  const beginning=new Promise(r=>{started=r;});
  const reports=[];
  const worker=makePositionAlertWorker({
    list:async()=>[position,{...position,symbol:'ETHUSDT',id:'q'}],sync:async()=>{},
    quote:async()=>({mark:106,at:stamp}),context:async()=>null,pause:async()=>{},now:()=>stamp,notify:async()=>{},
    reportVerdict:async ({symbol,run})=>{reports.push([symbol,await run()]);},
    explain:async ()=>new Promise(r=>{release=r;started();}),
  });
  await worker.run();await beginning;
  worker.stop();
  release('late verdict');
  await worker.drainVerdicts();
  assert.equal(reports.length,1);
  assert.match(reports[0][1],/отменён/);
});

test('ENTRY_WARNING validates the distinct structured verdict, rejecting fabricated confidence or truncated JSON',async t=>{
  const ai=new AIService();ai.apiKey='fake';ai.models=['demo/entry:free'];
  let choice={finish_reason:'stop',message:{content:JSON.stringify({
    kind:'ENTRY_WARNING',assessment:'RISK_PERSISTS',note:'Давление подтверждено.'})}};
  t.mock.method(globalThis,'fetch',async ()=>({ok:true,json:async()=>({choices:[choice]})}));
  const market={oi1h:3,price1h:2,relativeVolume:2};
  assert.match(await ai.reviewOpenPosition({kind:'ENTRY_WARNING',market}),/Давление сохраняется/);
  await assert.rejects(ai.reviewOpenPosition({kind:'ENTRY_WARNING',market:{...market,oi1h:null}}),/неполных метриках/);
  choice={...choice,finish_reason:'length'};
  await assert.rejects(ai.reviewOpenPosition({kind:'ENTRY_WARNING',market}),/ответ модели обрезан/);
  choice={finish_reason:'stop',message:{content:'not json'}};
  await assert.rejects(ai.reviewOpenPosition({kind:'ENTRY_WARNING',market}),/проверку формата/);
});

test('a saved active ENTRY_WARNING gets a verdict on startup without a repeat alert or duplicate work',async()=>{
  const purposes=[];
  const worker=makePositionAlertWorker({
    list:async()=>[{...position,alert_kind:'ENTRY_WARNING'}],sync:async()=>{},
    quote:async()=>({mark:106,at:stamp}),context:async()=>null,now:()=>stamp,pause:async()=>{},
    notify:async()=>assert.fail('saved price alert must not be repeated'),
    reportVerdict:async({run})=>{purposes.push(await run());},
    explain:async({kind})=>kind,
  });
  await worker.run();await worker.drainVerdicts();
  await worker.run();await worker.drainVerdicts();
  assert.deepEqual(purposes,['ENTRY_WARNING']);
});

test('a saved alert does not produce catch-up advice when price is below the trigger',async()=>{
  const worker=makePositionAlertWorker({
    list:async()=>[{...position,alert_kind:'ENTRY_WARNING'}],sync:async()=>{},
    quote:async()=>({mark:104.5,at:stamp}),context:async()=>null,now:()=>stamp,pause:async()=>{},
    notify:async()=>assert.fail('quiet catch-up'),
    reportVerdict:async()=>assert.fail('alert no longer meets threshold'),
    explain:async()=>assert.fail('no verdict needed'),
  });
  await worker.run();await worker.drainVerdicts();
});

test('startup preview sends all saved positions and differentiates empty from database failure',async()=>{
  const {sendOpenPositionSummary,formatOpenPositionSummary}=await import('../src/services/openPositionSummary.mjs');
  const entries=[position,{...position,side:'LONG',stop_loss_known:false,take_profit_known:true,take_profit:null}];
  const messages=[];
  const send=async text=>{messages.push(text);};
  assert.equal(await sendOpenPositionSummary({list:async()=>entries,send}),true);
  assert.match(messages[0],/Открытые позиции Bybit: 2/);
  assert.match(messages[0],/BTCUSDT LONG.*SL: не проверен.*TP: не задан/);
  assert.match(messages[0],/BTCUSDT SHORT.*вход 100.*SL: не задан.*TP: 92/);
  assert.equal(await sendOpenPositionSummary({list:async()=>[],send}),true);
  assert.match(messages[1],/позиций нет/);
  assert.equal(await sendOpenPositionSummary({list:async()=>{throw new Error('database down');},send}),false);
  assert.match(messages[2],/Не удалось прочитать/);
  const lots=formatOpenPositionSummary(Array.from({length:200},()=>position));
  assert.ok(lots.every(x=>x.length<=3500));
  assert.equal(lots.join('\n').match(/BTCUSDT SHORT/g).length,200);
});

test('Telegram verdict receives the specific OpenRouter failure instead of generic wording',async()=>{
  const {PositionVerdictError}=await import('../src/services/openPositionVerdictAI.mjs');
  let result;
  const worker=makePositionAlertWorker({
    list:async()=>[position],sync:async()=>{},quote:async()=>({mark:106,at:stamp}),context:async()=>null,
    now:()=>stamp,pause:async()=>{},notify:async()=>{},
    reportVerdict:async({run})=>{result=await run();},
    explain:async()=>{throw new PositionVerdictError(['QUOTA']);},
  });
  await worker.run();await worker.drainVerdicts();
  assert.match(result,/квоты OpenRouter \(429\)/);
  assert.match(result,/Предупреждение остаётся в силе/);
});
