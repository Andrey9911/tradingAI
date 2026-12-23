import test from 'node:test';
import assert from 'node:assert/strict';
import {Bot,session} from 'grammy';
import {createOrderFlowEventGate} from '../src/services/orderFlowEventGate.mjs';
import {createOrderFlowTelegramNotifier,formatFlowEventCaption} from '../src/services/orderFlowTelegram.mjs';
import {createPoiFlowComposer,normalizePoiSymbol,POI_FLOW_MENU} from '../src/composers/poiFlow.mjs';
import {createPoiFlowMonitor} from '../src/services/poiFlowMonitor.mjs';
import {calculateFlowView} from '../extension/popup/flowWorker.mjs';

const event=(type,status,t,score=70)=>({event:type,status,timestamp:t,score,dataQualityScore:80,evidence:['Наблюдаемое изменение объёма'],priceZone:{low:100,high:101}});
const fixture=(t=100000,id=1000)=>({symbol:'BTCUSDT',status:'OBSERVING',startedAt:id,frames:[{endMs:t}]});
test('meaningful observed/forming/invalidation events grouped; quiet/no duplicate across polls/reconnect; rate limits',()=>{
  let found=[];
  const gate=createOrderFlowEventGate({detect:()=>found.map(e=>({summary:{endMs:e.timestamp},events:[e]}))});
  found=[event('UNKNOWN','INSUFFICIENT_DATA',100000),event('BUY_ABSORPTION','OBSERVED',100000),event('BUY_EXHAUSTION','FORMING',100000)];
  assert.deepEqual(gate.take(fixture(),100000).map(e=>e.event).sort(),['BUY_ABSORPTION','BUY_EXHAUSTION']);
  assert.deepEqual(gate.take(fixture(),100001),[]);
  found=[event('BUY_ABSORPTION','OBSERVED',130000),event('BUY_ABSORPTION','INVALIDATED',130000),event('DOMINANCE_SHIFT_TO_SELL','OBSERVED',130000)];
  assert.deepEqual(gate.take(fixture(130000),130000),[]); // batches within minute are delayed
  found.push(event('BUY_ABSORPTION','OBSERVED',160000));
  assert.deepEqual(gate.take(fixture(160000),160000).map(e=>e.status).sort(),['INVALIDATED','OBSERVED']);
  found=[event('BUY_ABSORPTION','OBSERVED',220000)];
  assert.deepEqual(gate.take(fixture(220000,2000),220000),[]); // reconnect does not repeat
  found=[event('BUY_ABSORPTION','OBSERVED',410000)];
  assert.equal(gate.take(fixture(410000,2000),410000).length,1);
  assert.deepEqual(gate.take({...fixture(410000,2000),status:'INSUFFICIENT_DATA'},450000),[]);
});
test('same real detector event types and timestamps as browser timeline',()=>{
  let cvd=0;const start=600000;
  const book={asks:[[100,100],[101,5],[102,5]],bids:[[99,100],[98,5],[97,5]]};
  const frames=Array.from({length:60},(_,i)=>{
    const buy=i<30?10:70,sell=5,price=100;cvd+=buy-sell;
    return {startMs:start+i*1000,endMs:start+(i+1)*1000,quality:'OBSERVED',buy,sell,delta:buy-sell,cvd,trades:2,specialVolume:0,
      open:price,high:price,low:price,close:price,priceStart:price,priceEnd:price,levels:[{price,buy,sell,buyCount:1,sellCount:1}],bookStart:book,bookEnd:book,bookCoverage:'OBSERVED'};
  });
  const session={...fixture(start+60000,start),frames};
  const timeline=calculateFlowView({frames,windowSec:5,timeframeSec:300,limit:6,tickSize:null}).timeline;
  const known=new Set(timeline.flatMap(x=>x.events).map(e=>e.event+':'+e.status+':'+e.timestamp));
  const delivered=createOrderFlowEventGate().take(session,start+60000);
  assert.ok(delivered.length>0);
  assert.ok(delivered.every(e=>known.has(e.event+':'+e.status+':'+e.timestamp)));
});
test('notifier sends PNG with grouped caption, falls back to self-contained HTML if renderer fails, owner only',async()=>{
  const sends=[];const api={sendPhoto(...x){sends.push(['photo',...x]);},sendDocument(...x){sends.push(['doc',...x]);},sendMessage(...x){sends.push(['msg',...x]);}};
  let render=0;const page=()=>({html:'<html>chart</html>',width:1000,height:1800});
  const html=()=>'<html>full report</html>';
  const notifier=createOrderFlowTelegramNotifier({getApi:()=>api,ownerId:()=>42,buildPage:page,buildHtml:html,renderPng:async()=>{render++;return Buffer.from('mock PNG')}});
  const s=fixture(),events=[event('SELL_EXHAUSTION','OBSERVED',100000)];
  await notifier.notifyEvents({session:s,events,timeframeSec:300});
  assert.equal(sends[0][0],'photo');assert.equal(sends[0][1],42);assert.match(sends[0][3].caption,/Затухание продаж/);
  const fallback=createOrderFlowTelegramNotifier({getApi:()=>api,ownerId:()=>42,buildPage:page,buildHtml:html,renderPng:async()=>{throw Error('Chromium missing')}});
  await fallback.notifyEvents({session:s,events});assert.equal(sends[1][0],'doc');assert.match(sends[1][2].filename,/\.html$/);
  await notifier.sendReport({session:s,htmlOnly:true});assert.equal(sends[2][0],'doc');assert.equal(render,1);
  let current=true;
  const stopped=createOrderFlowTelegramNotifier({getApi:()=>api,ownerId:()=>42,buildPage:page,buildHtml:html,renderPng:async()=>{current=false;return Buffer.from('mock')}});
  assert.equal(await stopped.notifyEvents({session:s,events,isCurrent:()=>current}),false);assert.equal(sends.length,3);
  assert.ok(formatFlowEventCaption(s,Array.from({length:10},()=>({...events[0],evidence:['x'.repeat(500)]}))).length<1024);
});
test('event monitor does not stall POI tick while report is rendering; stopping cancels pending send',async()=>{
  let t=100000,active=false,started=0,release,observed;
  const pending=new Promise(r=>release=r),entered=new Promise(r=>observed=r);
  const flow={symbol:'BTCUSDT',status:'OBSERVING',startedAt:t,frames:[{endMs:t}]};
  const stream={start(){active=true;started++;},stop(){active=false;},state:()=>({symbol:'BTCUSDT',status:active?'LIVE':'STOPPED',flow:active?flow:null})};
  let reportArgs;
  const m=createPoiFlowMonitor({schedule:false,now:()=>t,market:{levels:async()=>({atr:2,zones:[{low:108,high:110,timeframe:'4H',timeframeMs:14400000,type:'resistance'}]}),price:async()=>({price:109,priceAt:t})},
    stream,store:{async append(){},async read(){return null}},notify:async()=>{},
    notifyEvents:async args=>{reportArgs=args;observed();await pending;return args.isCurrent();},
    eventGateFactory:()=>({take:()=>[event('BUY_ABSORPTION','OBSERVED',t)]})});
  await m.arm({symbol:'BTCUSDT',intervalMin:5});await m.tick();await entered;
  assert.equal(started,1);assert.equal(reportArgs.timeframeSec,300);assert.equal(reportArgs.isCurrent(),true);
  t+=30000;await m.tick();assert.equal(m.status().status,'COLLECTING');
  await m.stop();assert.equal(reportArgs.isCurrent(),false);release();await Promise.resolve();
});
test('Telegram composer menu: owner chooses ticker/timeframe then confirms, status/report/stop, foreign chat cannot arm',async()=>{
  const apiCalls=[],arm=[],reports=[];let stops=0,watch=null;
  const monitor={status:()=>({status:watch?'ARMED':'IDLE',watch}),async arm(spec){arm.push(spec);watch=spec;return this.status()},async stop(){stops++;watch=null;return this.status()},async reportSession(){return fixture()}};
  const bot=new Bot('123:fixture',{botInfo:{id:123,is_bot:true,first_name:'Test',username:'test_bot',can_join_groups:true,can_read_all_group_messages:false,supports_inline_queries:false}});
  bot.api.config.use(async(_prev,method,payload)=>{apiCalls.push({method,payload});return {ok:true,result:method==='answerCallbackQuery'?true:{message_id:1,date:1,chat:{id:42,type:'private'},text:payload.text}}});
  bot.use(session({initial:()=>({})}));bot.use(createPoiFlowComposer(monitor,{ownerId:()=>42,sendReport:async r=>reports.push(r)}));
  let id=0;const from=(id=42)=>({id,is_bot:false,first_name:'Owner'});
  async function text(text,who=42,type='private'){await bot.handleUpdate({update_id:++id,message:{message_id:id,date:1,from:from(who),chat:{id:type==='private'?who:-9,type},text}});}
  async function cb(data,who=42,type='private'){await bot.handleUpdate({update_id:++id,callback_query:{id:String(id),from:from(who),chat_instance:'x',data,message:{message_id:1,date:1,chat:{id:type==='private'?who:-9,type},text:'menu'}}});}
  await text(POI_FLOW_MENU);assert.ok(apiCalls.some(x=>x.payload.text?.includes('Order Flow')));
  const button=prefix=>apiCalls.slice().reverse().flatMap(c=>c.payload.reply_markup?.inline_keyboard?.flat()??[]).find(b=>b.callback_data?.startsWith(prefix)).callback_data;
  await cb('poi_flow_start');await text('BTC');await cb(button('poi_flow_tf_5_'));await cb(button('poi_flow_atr_25_'));
  const confirm=button('poi_flow_confirm_');
  assert.equal(arm.length,0);await cb(confirm);assert.deepEqual(arm[0],{symbol:'BTCUSDT',intervalMin:5,approachAtr:.25});
  await cb('poi_flow_html');assert.equal(reports[0].htmlOnly,true);
  await cb('poi_flow_photo');assert.equal(reports[1].htmlOnly,false);assert.equal(reports[1].layer,'heatmap');
  await cb('poi_flow_footprint');assert.equal(reports[2].layer,'footprint');
  await cb('poi_flow_stop',43);assert.equal(stops,0);
  await cb('poi_flow_stop',42,'group');assert.equal(stops,0);
  await cb('poi_flow_stop');assert.equal(stops,1);
  await cb('poi_flow_start');await text('ETH');await cb(button('poi_flow_tf_15_'));
  await cb(confirm);assert.equal(arm.length,1); // previous confirmation cannot arm new draft
  await cb('poi_flow_cancel');
  assert.equal(normalizePoiSymbol('BTC/USDT'),'BTCUSDT');
  assert.equal(normalizePoiSymbol('xxx https://evil'),null);
});
