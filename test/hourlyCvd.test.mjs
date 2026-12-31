import {test} from 'node:test';
import assert from 'node:assert/strict';
import {lastClosedHour,reconcileBybitHour,parseBinanceHour,makeHourlyCvdService,HOUR_MS} from '../src/services/hourlyCvdService.mjs';
import {BybitService} from '../src/services/bybitService.mjs';
import {AIService} from '../src/services/aiService.mjs';
import {createNativeNewsAnalyzer} from '../src/services/newsOrderFlow/nativeNewsAnalysis.mjs';
const symbol='SOLUSDT';
const now=1800000000000+123456;
const window=lastClosedHour(now);
const instrument=(category,s=symbol)=>({symbol:s,baseCoin:s.slice(0,-4),quoteCoin:'USDT',status:'Trading',...(category==='linear'?{contractType:'LinearPerpetual'}:{})});
const candle=(volume='10')=>({...window,open:'100',close:'102',volume});
const trade=(execId,side,size,time=window.startMs+10)=>({execId,side,size,time:String(time),symbol});
const trades=[trade('a','Buy','7'),trade('b','Sell','3')];
const reconcile=(over={})=>reconcileBybitHour({symbol,category:'spot',window,candle:candle(),trades,...over});
const binanceRow=(total='12',buy='9')=>[window.startMs,'100','103','99','102',total,window.endMs-1,'1200',2,buy,'900','0'];
const stubBybit=(vol='10', rows=trades)=>({getCvdHourCandle:async()=>candle(vol),getRecentTrades:async()=>rows});
const context=(over={})=>({bybit:stubBybit(),symbol,analysisRoute:'CEX_ONLY',spotInstrument:instrument('spot'),linearInstrument:instrument('linear'),spotTrades:trades,window,...over});

test('one closed UTC hour, half-open boundaries',()=>{
  assert.equal(window.endMs-window.startMs,HOUR_MS);assert.equal(window.endMs%HOUR_MS,0);assert.ok(window.endMs<=now);
  assert.deepEqual(lastClosedHour(window.endMs),window);
  const a=reconcile({trades:[...trades,trade('outside','Sell','999',window.endMs),trade('before','Buy','999',window.startMs-1)]});
  assert.equal(a.cvd,4);assert.equal(a.deltaRatio,.4);assert.equal(a.priceChangePct,2);assert.equal(a.status,'COMPLETE');
});
test('linear and spot independent CVD, actual zeros preserved',()=>{
  const a=reconcile({category:'linear',trades:[trade('x','Buy','1'),trade('y','Sell','9')]});
  assert.equal(a.cvd,-8);assert.equal(a.market,'linear');
  assert.equal(reconcile({trades:[trade('a','Buy','5'),trade('b','Sell','5')]}).cvd,0);
  const zero=reconcile({candle:candle('0'),trades:[]});assert.equal(zero.cvd,0);assert.equal(zero.deltaRatio,null);assert.equal(zero.status,'COMPLETE');
});
test('recent page cannot be extrapolated to hour',()=>{
  const a=reconcile({candle:candle('1000')});assert.equal(a.status,'UNAVAILABLE');assert.equal(a.cvd,null);assert.equal(a.reason,'INCOMPLETE_TRADE_HISTORY');
  const empty=reconcile({trades:[]});assert.equal(empty.cvd,null);
});
test('decimal equality not floating point rounding; duplicates are deduped',()=>{
  assert.equal(reconcile({candle:candle('0.3'),trades:[trade('a','Buy','0.1'),trade('b','Sell','0.2')]}).cvd,-.1);
  assert.equal(reconcile({trades:[...trades,trades[0]]}).cvd,4);
  assert.equal(reconcile({trades:[...trades,trade('a','Sell','7')]}).reason,'CONFLICTING_TRADE_ID');
  assert.equal(reconcile({candle:candle('10000000000.0000001'),trades:[trade('a','Buy','10000000000')]}).status,'UNAVAILABLE');
});
test('invalid candle, wrong symbol, malformed size or time fail closed',()=>{
  assert.equal(reconcile({candle:{...candle(),startMs:window.startMs-1}}).reason,'NO_CLOSED_CANDLE');
  assert.equal(reconcile({trades:[{...trades[0],symbol:'BTCUSDT'},trades[1]]}).reason,'INVALID_TRADE_PAGE');
  assert.equal(reconcile({trades:[trade('a','Buy','7xyz'),trades[1]]}).reason,'INVALID_TRADE');
  assert.equal(reconcile({trades:[{...trades[0],time:'bad'},trades[1]]}).reason,'INVALID_TRADE_PAGE');
  assert.equal(reconcile({candle:candle('NaN')}).status,'UNAVAILABLE');
});
test('Binance exact hour uses taker-buy base volume, not OHLC direction',()=>{
  const a=parseBinanceHour([binanceRow('12','9')],'spot',window);
  assert.equal(a.exchange,'Binance');assert.equal(a.cvd,6);assert.equal(a.sell,3);assert.equal(a.deltaRatio,.5);
  assert.equal(parseBinanceHour([binanceRow('12','1')],'linear',window).cvd,-10);
  assert.equal(parseBinanceHour([binanceRow('12','13')],'spot',window).status,'UNAVAILABLE');
  assert.equal(parseBinanceHour([[...binanceRow().slice(0,6),window.endMs,...binanceRow().slice(7)]],'spot',window).reason,'WRONG_CANDLE_WINDOW');
  assert.equal(parseBinanceHour([binanceRow(),binanceRow()],'spot',window).status,'UNAVAILABLE');
});
test('Bybit adapter exact hour and envelope, no trades/orders/auth endpoints',async()=>{
  const real=Date.now(),w=lastClosedHour(real),calls=[];
  const bybit=Object.create(BybitService.prototype);
  bybit.client={getKline:async args=>{calls.push(args);return {retCode:0,time:real,result:{category:'linear',symbol,list:[[String(w.startMs),'100','103','99','102','12','1200']]}};}};
  assert.equal((await bybit.getCvdHourCandle(symbol,'linear',w)).volume,'12');
  assert.deepEqual(calls,[{category:'linear',symbol,interval:'60',start:w.startMs,end:w.endMs-1,limit:1}]);
  assert.equal(await bybit.getCvdHourCandle(symbol,'linear',{startMs:w.endMs,endMs:w.endMs+HOUR_MS}),null);
  assert.equal(await bybit.getCvdHourCandle(symbol,'spot',w),null);
});
test('both complete Bybit: reuse supplied spot trades, no Binance request',async()=>{
  let tradeCalls=[];const bybit={...stubBybit(),getRecentTrades:async(...a)=>{tradeCalls.push(a);return [trade('x','Buy','2'),trade('y','Sell','8')]}};
  const get=makeHourlyCvdService({now:()=>now,fetchImpl:()=>assert.fail('unnecessary fallback')});
  const out=await get(context({bybit}));assert.equal(out.spot.cvd,4);assert.equal(out.futures.cvd,-6);assert.equal(out.reference,null);
  assert.deepEqual(tradeCalls,[[symbol,'linear',1000]]);
});
test('fallback preserves source and both same-hour reference values; cache and in-flight dedup',async()=>{
  const calls=[];const fetchImpl=async url=>{calls.push(String(url));return {ok:true,json:async()=>[binanceRow()]};};
  const get=makeHourlyCvdService({now:()=>now,fetchImpl});
  const arg=context({bybit:stubBybit('1000')});
  const [a,b]=await Promise.all([get(arg),get(arg)]);
  assert.equal(a.spot.cvd,null);assert.equal(a.futures.cvd,null);
  assert.equal(a.reference.spot.exchange,'Binance');assert.equal(a.reference.futures.exchange,'Binance');
  assert.equal(a.reference.spot.cvd,6);assert.equal(a.reference.futures.cvd,6);assert.deepEqual(a.reference,b.reference);
  assert.equal(calls.length,2);
  assert.ok(calls.every(s=>s.includes('interval=1h')&&s.includes('limit=1')&&s.includes('symbol=SOLUSDT')));
  assert.equal((await get(arg)).reference.spot.cvd,6);assert.equal(calls.length,2);
});
test('reference not used for unverified instrument, DEX contract, or ambiguous ticker; opt-out works',async()=>{
  const get=makeHourlyCvdService({now:()=>now,fetchImpl:()=>assert.fail('reference forbidden')});
  const bybit=stubBybit('1000');
  assert.equal((await get(context({bybit,analysisRoute:'DEX_ONLY'}))).spot.reason,'ASSET_IDENTITY_NOT_VERIFIED');
  assert.equal((await get(context({bybit,referenceEnabled:false}))).reference,null);
  assert.equal((await get(context({bybit,linearInstrument:null}))).reference,null);
  assert.equal((await get(context({bybit,symbol:'ANTUSDT',spotInstrument:instrument('spot','ANTUSDT'),linearInstrument:instrument('linear','ANTUSDT')}))).reference,null);
});
test('reference failure is null data not 0; successful other venue leg stays labeled',async()=>{
  const get=makeHourlyCvdService({now:()=>now,fetchImpl:async url=>String(url).includes('fapi')?{ok:false,status:429}:{ok:true,json:async()=>[binanceRow()]}});
  const a=await get(context({bybit:stubBybit('999')}));
  assert.equal(a.reference.spot.cvd,6);assert.equal(a.reference.futures.cvd,null);assert.equal(a.reference.futures.reason,'REFERENCE_REQUEST_FAILED');
});
test('cancelled analysis cannot advance to reference or report',async()=>{
  const ctrl=new AbortController();const get=makeHourlyCvdService({now:()=>now,fetchImpl:()=>assert.fail('cancelled')});
  const job=get(context({signal:ctrl.signal,bybit:{getCvdHourCandle:()=>new Promise(()=>{}),getRecentTrades:async()=>trades}}));
  ctrl.abort(new Error('STOPPED'));await assert.rejects(job,/STOPPED/);
});
const verdict={verdict:'ЖДАТЬ',riskLevel:'MEDIUM',reason:'Недостаточно подтверждений',trendStructure:[],sentimentRisks:[],keyLevels:{support:[],resistance:[],critical:[]},actionPlan:{long:'нет',short:'нет'},dataLimitations:[]};
test('real AIService: metrics and CVD present, response schema and compact output cap unchanged in strict news',async()=>{
  const ai=new AIService();const prompts=[];ai.chatWithModelFallback=async opts=>{prompts.push(opts);return {choices:[{message:{content:JSON.stringify(verdict)}}]};};
  const hourlyCvd=await makeHourlyCvdService({now:()=>now})(context());
  const input={ticker:'SOL',market:{price:102,rsi14:55,volumeSpike:1.2},technical_analysis:{ema20:100},derivatives:{oiChangePct:2,fundingRate:0,lsRatio:1},cex_analysis:{route:'CEX_ONLY'},hourlyCvd};
  const output=await ai.evaluateDiscoveredToken(input,null,[],{strict:false});
  assert.deepEqual(output,verdict);assert.equal(prompts[0].max_tokens,8192);assert.deepEqual(prompts[0].response_format,{type:'json_object'});
  const p=prompts[0].messages[0].content;
  assert.match(p,/"rsi14": 55/);assert.match(p,/"oiChangePct": 2/);assert.match(p,/"hourlyCvd"|CVD за последний закрытый час/);
  assert.match(p,/"cvd":4/);assert.match(p,/status=COMPLETE/);assert.match(p,/reference Binance/);assert.match(p,/ФОРМАТ ОТВЕТА/);
  await ai.evaluateDiscoveredToken(input,null,[],{strict:true});assert.equal(prompts[1].max_tokens,4096);assert.equal(prompts[1].maxAttempts,2);
});
test('real native analyzer -> signal composer -> AIService -> Telegram, spot and linear CVD included without extra LLM',async()=>{
  process.env.SUPABASE_ANON_KEY='offline-mock';process.env.ENCRYPTION_KEY='00000000000000000000000000000000';
  const w=lastClosedHour(Date.now()),spotT=[trade('a','Buy','7',w.startMs+10),trade('b','Sell','3',w.startMs+20)];
  const calls=[],prompts=[],messages=[];
  const bybit={
    getInstrumentInfo:async(s,c)=>instrument(c,s),getTicker:async()=>({lastPrice:102,volume24h:100,price24hPcnt:0}),
    getKlineHourlyData:async()=>({closes:Array.from({length:30},(_,i)=>100+i/10),volumeSpike:1}),
    getBidAskSpreadPct:async()=>.1,getDerivativesContext:async()=>({fundingRate:0,oiChangePct:2,lsRatio:1}),
    getRecentTrades:async(s,c,limit)=>{calls.push([s,c,limit]);return c==='spot'?spotT:[trade('x','Sell','8',w.startMs+20),trade('y','Buy','2',w.startMs+30)]},
    getCvdHourCandle:async(s,c,window)=>({...window,open:'100',close:'102',volume:'10'}),
    getFundingRateHistory:async()=>[]
  };
  const ai=new AIService();ai.chatWithModelFallback=async opts=>{prompts.push(opts);return {choices:[{message:{content:JSON.stringify(verdict)}}]};};
  const analyze=createNativeNewsAnalyzer({getApi:()=>({sendMessage:async(id,text)=>{messages.push(text);return {message_id:1}}}),ownerId:123,bybit,
    authorizeModelContent:()=>true,analysisOverrides:{ai,technical:async()=>({trend:'Neutral',support:95,resistance:110}),liquidity:async()=>null,correlation:async()=>null}});
  const t=Date.now();
  const out=await analyze({event:{eventId:'test',publishedAt:t,priority:'HIGH',verificationStatus:'UNCONFIRMED',category:'TEST'},post:{text:'synthetic authorized context'},asset:'SOL',signal:new AbortController().signal});
  assert.equal(out.status,'ANALYZED');assert.equal(prompts.length,1);assert.equal(messages.length,1);
  assert.match(prompts[0].messages[0].content,/"cvd":4/);assert.match(prompts[0].messages[0].content,/"cvd":-6/);
  assert.deepEqual(calls,[[symbol,'spot',60],[symbol,'linear',1000]]);
});
