import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createNewsCoordinator} from '../src/services/newsOrderFlow/newsCoordinator.mjs';
import {createNewsEventJournal} from '../src/services/newsOrderFlow/newsEventJournal.mjs';
import {classifyNews} from '../src/services/newsOrderFlow/newsClassifier.mjs';
import {createNativeNewsAnalyzer} from '../src/services/newsOrderFlow/nativeNewsAnalysis.mjs';
import {formatNewsReaction} from '../src/services/newsOrderFlow/newsTelegramNotifier.mjs';
import {AIService} from '../src/services/aiService.mjs';
const time=1798600000000;
const post=(text='Solana network outage confirmed',id=1,channelId='111')=>({channelId,messageId:id,text,publishedAt:time,receivedAt:time,sourceUrl:'https://t.me/example/'+id});
const mockClassification=p=>({eventId:'id:'+p.messageId,eventFingerprint:p.text.toLowerCase(),nativeAssets:['SOL'],affectedAssets:['SOL'],publishedAt:p.publishedAt,actionable:p.text!=='ordinary',priority:'HIGH',verificationStatus:'UNCONFIRMED'});
const memoryJournal=()=>{const keys=new Set();return {async reserve(k){if(keys.has(k))return false;keys.add(k);return true;}}};

test('local news admission deduplicates cross-channel messages, denies model use by default and always starts observation',async()=>{
  const activated=[],analyzed=[];
  const c=createNewsCoordinator({classify:classifyNews,monitor:{activate:e=>activated.push(e),stop:async()=>{}},now:()=>time,journal:memoryJournal(),analyze:async x=>analyzed.push(x)});
  const first=await c.onPost(post('Solana network outage confirmed',1));
  assert.equal(first.status,'ACCEPTED');
  assert.equal((await c.onPost(post('Solana network outage confirmed!',2,'222'))).status,'DUPLICATE');
  assert.equal((await c.onPost(post('Rumor: SEC will approve Bitcoin ETF',3))).status,'IGNORED');
  await c.drain();assert.equal(activated.length,1);assert.equal(analyzed.length,0);assert.equal(c.status().duplicates,1);await c.stop();
});

test('authorized synthetic input, queue caps and concurrency one; duplicate never starts another model',async()=>{
  let active=0,peak=0,calls=0,release;const hold=new Promise(r=>release=r);const statuses=[];
  const c=createNewsCoordinator({classify:mockClassification,monitor:{activate:()=>({accepted:true}),stop:async()=>{}},now:()=>time,
    journal:memoryJournal(),authorizeModelContent:()=>true,maxPending:4,maxPerHour:3,
    analyze:async()=>{calls++;active++;peak=Math.max(peak,active);await hold;active--;return {status:'ANALYZED'};},onResult:r=>statuses.push(r.status)});
  for(let i=1;i<=10;i++)await c.onPost(post('event-'+i,i));
  assert.equal((await c.onPost(post('event-1',11,'222'))).status,'DUPLICATE');
  assert.ok(c.status().queued<=4);assert.equal(calls,1);release();await c.drain();assert.equal(peak,1);assert.equal(calls,3);assert.ok(statuses.includes('SKIPPED_QUEUE_LIMIT'));assert.ok(statuses.includes('SKIPPED_AGE_OR_BUDGET'));await c.stop();
});

test('durable admission is atomic across concurrent attempts, rejects corrupt store without overwriting',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'news-journal-'));try{
    const file=path.join(dir,'state.json');const journal=createNewsEventJournal({file,now:()=>time});
    const x=await Promise.all([journal.reserve('a'),journal.reserve('a'),journal.reserve('b')]);assert.deepEqual(x,[true,false,true]);
    assert.equal(await createNewsEventJournal({file,now:()=>time}).reserve('a'),false);
    await writeFile(file,'bad');await assert.rejects(createNewsEventJournal({file,now:()=>time}).reserve('c'),/UNAVAILABLE/);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('runtime failure does not start AI and stop cancels in-flight licensed mock without a late result',async()=>{
  const f=createNewsCoordinator({classify:mockClassification,monitor:{activate:()=>{throw new Error('socket');},stop:async()=>{}},journal:memoryJournal(),now:()=>time,authorizeModelContent:()=>true,analyze:()=>{throw Error('must not run');}});
  assert.equal((await f.onPost(post('one'))).status,'FLOW_FAILED');assert.equal(f.status().analysisStarts,0);await f.stop();
  let canceled=false;const c=createNewsCoordinator({classify:mockClassification,monitor:{activate:()=>({accepted:true}),stop:async()=>{}},journal:memoryJournal(),now:()=>time,authorizeModelContent:()=>true,
    analyze:({signal})=>new Promise(resolve=>signal.addEventListener('abort',()=>{canceled=true;resolve({status:'CANCELLED'});},{once:true}))});
  await c.onPost(post('one'));await c.stop();assert.equal(canceled,true);assert.equal(c.status().analysisActive,false);await assert.rejects(c.onPost(post('two')),/STOPPED/);
});

const validAI={verdict:'ЖДАТЬ',riskLevel:'MEDIUM',reason:'Условия не подтверждены',trendStructure:[],sentimentRisks:[],keyLevels:{support:[],resistance:[],critical:[]},actionPlan:{long:'нет',short:'нет'},dataLimitations:[]};
function nativeFixtures({reply=validAI}={}){
  const calls=[],messages=[],prompts=[];const listed={symbol:'SOLUSDT',status:'Trading',baseCoin:'SOL',quoteCoin:'USDT'};
  const bybit={getInstrumentInfo:async(symbol,category)=>{calls.push('instrument:'+category);return category==='spot'?listed:null;},getTicker:async()=>{calls.push('ticker');return {lastPrice:106,price24hPcnt:0,volume24h:100};},getKlineHourlyData:async()=>({closes:Array.from({length:30},(_,i)=>100+i/10),volumeSpike:1}),getBidAskSpreadPct:async()=>.1,getDerivativesContext:async()=>({fundingRate:0,oiChangePct:0,lsRatio:1}),getRecentTrades:async()=>[],getFundingRateHistory:async()=>[]};
  const ai=new AIService();ai.chatWithModelFallback=async opts=>{prompts.push(opts);return {choices:[{message:{content:JSON.stringify(reply)}}]};};ai.analyzeSignalNews=()=>{throw Error('legacy news prohibited');};
  const args={getApi:()=>({sendMessage:async(id,text)=>{messages.push({id,text});return {message_id:1};}}),ownerId:123,bybit,authorizeModelContent:()=>true,
    analysisOverrides:{ai,technical:async()=>({trend:'Neutral',support:95,resistance:110}),liquidity:async()=>null,correlation:async()=>null},getFlowContext:async()=>({observedAt:time,events:[{event:'BUY_ABSORPTION'}]})};
  return {calls,messages,prompts,bybit,args};
}

test('actual native signal entrypoint -> existing AIService prompt -> Zod -> owner Telegram output, zero extra news call',async()=>{
  process.env.SUPABASE_ANON_KEY='offline-mock';process.env.ENCRYPTION_KEY='00000000000000000000000000000000';const f=nativeFixtures();const event={...mockClassification(post('Solana incident example')),impactScore:80,category:'NETWORK_OUTAGE'};
  const result=await createNativeNewsAnalyzer(f.args)({event,post:post('Solana incident example'),asset:'SOL',signal:new AbortController().signal});
  assert.equal(result.status,'ANALYZED');assert.equal(f.prompts.length,1);assert.match(f.prompts[0].messages[0].content,/Solana incident example/);assert.match(f.prompts[0].messages[0].content,/BUY_ABSORPTION/);assert.match(f.prompts[0].messages[0].content,/"change24h": 0/);assert.equal(f.prompts[0].max_tokens,4096);assert.equal(f.calls.filter(c=>c==='ticker').length,1);assert.equal(f.messages.length,1);assert.equal(f.messages[0].id,123);assert.match(f.messages[0].text,/Новостное событие/);
});

test('no model call for unauthorized source or unlisted/ambiguous spot, failed schema not fabricated as WAIT',async()=>{
  const f=nativeFixtures({reply:{...validAI,verdict:'INVALID'}});const event=mockClassification(post('test'));
  const input={event,post:post('test'),asset:'SOL',signal:new AbortController().signal};
  assert.equal((await createNativeNewsAnalyzer({...f.args,authorizeModelContent:()=>false})(input)).status,'MODEL_CONTENT_NOT_AUTHORIZED');
  assert.equal(f.calls.length,0);assert.equal((await createNativeNewsAnalyzer({...f.args,bybit:{getInstrumentInfo:async()=>({symbol:'OTHERUSDT'})}})(input)).status,'UNSUPPORTED');
  assert.equal(f.prompts.length,0);assert.equal((await createNativeNewsAnalyzer(f.args)(input)).status,'UNAVAILABLE');assert.equal(f.prompts.length,1);assert.equal(f.messages.length,0);
});

test('notification is bounded and labels uncertainty, prior source text is inert plain text',()=>{
  const text=formatNewsReaction({symbol:'BTCUSDT',state:'ACTIVE',news:[{title:'<script>test</script>',priority:'CRITICAL',verificationStatus:'UNCONFIRMED',publishedAt:time}],events:[{event:'SELL_ABSORPTION',status:'OBSERVED',score:85,dataQualityScore:90,evidence:['observed']} ]},time+60000);
  assert.match(text,/1 мин/);assert.match(text,/не доказанная причина/);assert.ok(text.length<3600);
});

test('end-to-end selected Telegram update -> real rule -> shared flow -> observed event -> owner notification -> bounded stop',async()=>{
  const {createTelegramNewsIngestion}=await import('../src/services/newsOrderFlow/telegramIngestion.mjs');
  const {createSharedFlowPool}=await import('../src/services/newsOrderFlow/flowPool.mjs');
  const {createNewsFlowMonitor}=await import('../src/services/newsOrderFlow/flowMonitor.mjs');
  const {createOrderFlowStore}=await import('../src/services/orderFlowStore.mjs');
  const {createNewsReactionNotifier}=await import('../src/services/newsOrderFlow/newsTelegramNotifier.mjs');
  const dir=await mkdtemp(path.join(tmpdir(),'news-flow-e2e-'));let t=time,started=0,stopped=0,checkpoint={version:1,channels:{}},frames=[],sent=[];
  const handlers=new Map(),timers=new Set();
  const client={connected:true,addEventHandler:(fn,e)=>handlers.set(e,fn),removeEventHandler:(fn,e)=>handlers.delete(e),getMessages:async()=>[]};
  const store=createOrderFlowStore(path.join(dir,'flow.json'),{now:()=>t});
  const pool=createSharedFlowPool({store,streamFactory:()=>{
    let symbol=null,open=false,startedAt=null;
    return {start(s){symbol=s;startedAt=t;open=true;started++;},stop(){if(open){stopped++;open=false;}},addInterval(){},removeInterval(){},state:()=>({symbol,status:open?'LIVE':'STOPPED',flow:symbol?{symbol,exchange:'Bybit',market:'linear',volumeUnit:'BASE',startedAt,status:open?'OBSERVING':'INSUFFICIENT_DATA',reason:open?null:'DISCONNECTED',frames}:null})};
  }});
  const poi=pool.forOwner('poi');poi.start('BTCUSDT',15);
  const monitor=createNewsFlowMonitor({pool,now:()=>t,schedule:false,config:{minimumMonitoringMinutes:1,maximumMonitoringMinutes:1},levels:async()=>({zones:[],coverage:[]}),
    notify:createNewsReactionNotifier({ownerId:123,now:()=>t,getApi:()=>({sendMessage:async(id,text)=>{sent.push({id,text});}})})});
  const coordinator=createNewsCoordinator({classify:classifyNews,monitor,journal:createNewsEventJournal({file:path.join(dir,'journal.json'),now:()=>t}),now:()=>t});
  const ingestion=createTelegramNewsIngestion({manager:{runPersistentAction:fn=>fn(client)},listChannels:async()=>[{channelId:'101',username:'news101'}],resolveChannel:async(_,c)=>({id:c.channelId,className:'Channel'}),
    createNewMessageEvent:()=>({kind:'NEW'}),createEditedMessageEvent:()=>({kind:'EDIT'}),store:{read:async()=>checkpoint,save:async x=>{checkpoint=x;}},
    onPost:coordinator.onPost,clock:()=>t,schedule:(fn,delay)=>{const a={fn,delay};timers.add(a);return a;},cancel:h=>timers.delete(h)});
  try{
    await ingestion.start();assert.equal(handlers.size,2);
    const emit=(id,text,c='101')=>{for(const [e,fn] of handlers)if(e.kind==='NEW')fn({message:{id,date:time/1000,peerId:{channelId:c},message:text}});};
    emit(1,'Solana network outage confirmed');emit(2,'Solana network outage confirmed!');emit(3,'SEC ETF rumor', '999');await ingestion.waitForIdle();
    assert.equal(coordinator.status().accepted,1);assert.equal(coordinator.status().duplicates,1);assert.equal(started,3);assert.equal(pool.status().find(x=>x.symbol==='BTCUSDT').owners.length,2);
    const book={asks:[[100,100],[101,5],[102,5]],bids:[[99,100],[98,5],[97,5]]};let cvd=0;
    frames=Array.from({length:35},(_,i)=>{const buy=i<15?10:i<20?60:180,sell=i<15?10:1;cvd+=buy-sell;return {startMs:time+i*1000,endMs:time+(i+1)*1000,quality:'OBSERVED',bookCoverage:'OBSERVED',buy,sell,trades:2,specialVolume:0,delta:buy-sell,cvd,open:100,high:100,low:100,close:100,priceStart:100,priceEnd:100,levels:[{price:100,buy,sell,buyCount:1,sellCount:1}],bookStart:book,bookEnd:book};});
    t=time+35000;await monitor.tick();await Promise.resolve();assert.equal(sent.length,3);assert.ok(sent.every(x=>x.id===123&&x.text.includes('NEWS REACTION ALERT')));assert.equal((await store.read('BTCUSDT')).frames.length,35);
    await monitor.tick();assert.equal(sent.length,3);t=time+61000;await monitor.tick();assert.equal(monitor.status().sessions.length,0);assert.equal(stopped,2);assert.deepEqual(pool.status().map(x=>x.symbol),['BTCUSDT']);
    await ingestion.stop();await coordinator.stop();poi.stop();await poi.persist();assert.equal(pool.status().length,0);assert.equal(stopped,3);assert.equal(handlers.size,0);assert.equal(timers.size,0);assert.equal(coordinator.status().analysisStarts,0);
  }finally{await ingestion.stop();await coordinator.stop();poi.stop();await poi.persist();await rm(dir,{recursive:true,force:true});}
});

test('terminal reaction history persists hashes and bounded metrics, never original Telegram text',async()=>{
  const {createNewsReactionHistory}=await import('../src/services/newsOrderFlow/newsReactionHistory.mjs');
  const dir=await mkdtemp(path.join(tmpdir(),'news-history-'));try{
    const file=path.join(dir,'summary.json');const history=createNewsReactionHistory({file,now:()=>time,maxRows:2});
    const fixture={symbol:'SOLUSDT',startedAt:time-2000,endedAt:time,endReason:'MAX_DURATION',news:[{eventId:'digest',title:'private post',sourceUrl:'secret',publishedAt:time-2000,priority:'HIGH',category:'ETF',verificationStatus:'UNCONFIRMED',affectedAssets:['SOL']}],events:[{event:'BUY_ABSORPTION',timestamp:time,score:80,dataQualityScore:90,evidence:['raw']}],preNewsBaseline:null};
    await history.append(fixture);await history.append({...fixture,symbol:'BTCUSDT'});await history.append({...fixture,symbol:'ETHUSDT',endedAt:time+1});
    const rows=await createNewsReactionHistory({file,now:()=>time+1}).read();assert.equal(rows.length,2);assert.equal(rows[0].symbol,'ETHUSDT');assert.ok(rows.every(x=>x.eventIds[0]==='digest'&&x.newsEvents[0].category==='ETF'&&x.newsEvents[0].verificationStatus==='UNCONFIRMED'));
    assert.doesNotMatch(JSON.stringify(rows),/private post|secret|raw/);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('pending admission is retried after transient fault or crash, committed admission stays deduplicated',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'news-claim-'));try{
    const file=path.join(dir,'state.json');let attempts=0;
    const journal=createNewsEventJournal({file,now:()=>time});
    const c=createNewsCoordinator({classify:mockClassification,monitor:{activate(){if(++attempts===1)throw Error('transient');return {accepted:true};},stop:async()=>{}},journal,now:()=>time});
    await assert.rejects(c.onPost(post('retry once')),/RETRY_REQUIRED/);assert.equal((await c.onPost(post('retry once'))).status,'ACCEPTED');assert.equal(attempts,2);
    assert.equal((await c.onPost(post('retry once'))).status,'DUPLICATE');await c.stop();
    assert.equal(await journal.claim(['crash-pending']),true);
    const rebooted=createNewsEventJournal({file,now:()=>time});assert.equal(await rebooted.claim(['crash-pending']),true);await rebooted.commit(['crash-pending']);
    assert.equal(await createNewsEventJournal({file,now:()=>time}).claim(['crash-pending']),false);
  }finally{await rm(dir,{recursive:true,force:true});}
});

test('process terminal shutdown rejects queued persistent actions without a new client, session-reset path remains reversible',async()=>{
  const {TelegramClientManager:m}=await import('../src/services/TelegramClientManager.mjs');
  const old={ensure:m.ensurePersistentClient,client:m.persistentClient,queue:m.persistentQueue,closing:m.persistentClosing};
  let connections=0,release,entered;const firstEntered=new Promise(r=>entered=r),hold=new Promise(r=>release=r);
  m.persistentQueue=Promise.resolve();m.persistentClient=null;m.persistentClosing=false;
  m.ensurePersistentClient=async()=>{if(!m.persistentClient?.connected){connections++;m.persistentClient={connected:true,async disconnect(){this.connected=false;}};}return m.persistentClient;};
  try{
    await m.runPersistentAction(async()=>{});await m.shutdownPersistent();assert.equal(m.persistentClosing,false);
    const first=m.runPersistentAction(async()=>{entered();await hold;});await firstEntered;
    const second=m.runPersistentAction(async()=>{throw Error('must not execute');});const rejected=assert.rejects(second,/shutting down/);
    await m.shutdownPersistent({terminal:true});release();await first;await rejected;
    await assert.rejects(m.runPersistentAction(async()=>{}),/shutting down/);assert.equal(connections,2);assert.equal(m.isPersistentConnected(),false);
  }finally{release();m.ensurePersistentClient=old.ensure;m.persistentQueue=old.queue;m.persistentClient=old.client;m.persistentClosing=old.closing;}
});

test('stop waits for terminal writes already started by hard-cap tick',async()=>{
  const {createNewsFlowMonitor}=await import('../src/services/newsOrderFlow/flowMonitor.mjs');let t=time,flushStarted=0,finished=0,release;
  const gate=new Promise(r=>release=r);const pool={forOwner:()=>({start(){},stop(){},state:()=>({status:'IDLE'}),persist:async()=>{flushStarted++;await gate;}})};
  const monitor=createNewsFlowMonitor({pool,now:()=>t,schedule:false,config:{minimumMonitoringMinutes:1,maximumMonitoringMinutes:1},levels:null,onEnd:()=>{finished++;}});
  monitor.activate({eventId:'hard-cap',priority:'HIGH',publishedAt:t});t+=60001;const tick=monitor.tick();for(let i=0;i<20&&flushStarted<3;i++)await Promise.resolve();assert.equal(flushStarted,3);
  let stopped=false;const completion=monitor.stop().then(()=>{stopped=true;});await Promise.resolve();assert.equal(stopped,false);release();await tick;await completion;assert.equal(finished,3);
});


test('valid maximum-length AI report fits one Telegram message with news provenance',async()=>{
  const filled={...validAI,reason:'x'.repeat(500),trendStructure:Array(4).fill('x'.repeat(240)),sentimentRisks:Array(3).fill('x'.repeat(240)),keyLevels:{support:Array(3).fill('x'.repeat(80)),resistance:Array(3).fill('x'.repeat(80)),critical:Array(3).fill('x'.repeat(180))},actionPlan:{long:'x'.repeat(240),short:'x'.repeat(240)},dataLimitations:Array(3).fill('x'.repeat(180))};
  const f=nativeFixtures({reply:filled});const result=await createNativeNewsAnalyzer({...f.args,getApi:()=>({sendMessage:async(id,text)=>{assert.ok(text.length<=3500);assert.match(text,/Новостное событие/);assert.match(text,/сокращена/);return {message_id:1};}})})({event:mockClassification(post('test')),post:post('licensed sample'),asset:'SOL',signal:new AbortController().signal});assert.equal(result.status,'ANALYZED');
});

test('shutdown waits a bounded time for a noncooperative licensed adapter and suppresses late results',async()=>{
  let release,late=0;const stuck=new Promise(r=>release=r);const errors=[];
  const c=createNewsCoordinator({classify:mockClassification,monitor:{activate:()=>({accepted:true}),stop:async()=>{}},now:()=>time,journal:memoryJournal(),authorizeModelContent:()=>true,
    shutdownWaitMs:15,analyze:()=>stuck,onResult:()=>late++,onError:x=>errors.push(x)});
  await c.onPost(post('test'));assert.equal((await c.stop()).analysisSettled,false);assert.ok(errors.includes('NEWS_ANALYSIS_SHUTDOWN_PENDING'));release({status:'ANALYZED'});await c.drain();assert.equal(late,0);
});

test('market completeness guard skips authorized model invocation when only spot price is known',async()=>{
  const f=nativeFixtures();const bybit={...f.bybit,getKlineHourlyData:async()=>({closes:[],volumeSpike:null}),getBidAskSpreadPct:async()=>null,getDerivativesContext:async()=>({fundingRate:null,oiChangePct:null}),getRecentTrades:async()=>[]};
  const r=await createNativeNewsAnalyzer({...f.args,bybit})({event:mockClassification(post('test')),post:post('licensed sample'),asset:'SOL',signal:new AbortController().signal});assert.equal(r.status,'MARKET_INSUFFICIENT');assert.equal(f.prompts.length,0);assert.equal(f.messages.length,0);
});

test('closed hourly native-market context excludes incomplete candles and refuses to bridge gaps',async()=>{
  const {BybitService}=await import('../src/services/bybitService.mjs');const {closedNewsTaCandles}=await import('../src/composers/signals.mjs');
  const hour=3600000,now=Date.now(),end=Math.floor(now/hour)*hour;
  const raw=Array.from({length:10},(_,i)=>[end-(9-i)*hour,100,101,99,100+i/10,i===9?10000:10]);
  const fake={client:{getKline:async()=>({retCode:0,time:now,result:{list:raw}})}};
  const res=await BybitService.prototype.getKlineHourlyData.call(fake,'SOLUSDT',30,{closedOnly:true});assert.equal(res.closes.length,9);assert.equal(res.volumeSpike,1);
  assert.equal(closedNewsTaCandles(raw,hour,now).length,9);const gap=raw.filter(r=>r[0]!==end-2*hour);assert.equal(closedNewsTaCandles(gap,hour,now).length,1);
});

test('monitor admits a fresh next-day event with same normalized text after previous dedup horizon',async()=>{
  const {createNewsFlowMonitor}=await import('../src/services/newsOrderFlow/flowMonitor.mjs');let t=time,started=0;
  const monitor=createNewsFlowMonitor({pool:{forOwner:()=>({start(){started++;},stop(){},state:()=>({status:'IDLE'}),persist:async()=>{}})},now:()=>t,schedule:false,levels:null,config:{minimumMonitoringMinutes:1,maximumMonitoringMinutes:1}});
  const event={eventId:'same',priority:'HIGH',publishedAt:t};assert.equal(monitor.activate(event).accepted,true);t+=61000;await monitor.tick();assert.equal(monitor.status().sessions.length,0);t+=25*3600000;assert.equal(monitor.activate({...event,publishedAt:t}).accepted,true);assert.equal(started,6);await monitor.stop();
});
