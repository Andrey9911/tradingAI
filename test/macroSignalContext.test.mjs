import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm';

const sources = await Promise.all(['macroService','macroSessionManager','macroSignalContext','aiService'].map(async name =>
  [name, await readFile(new URL('../src/services/' + name + '.mjs', import.meta.url), 'utf8')]));
const context = createContext({ URLSearchParams, AbortSignal, process:{env:{}}, console:{log(){},warn(){},error(){}} });
const modules = Object.fromEntries(sources.map(([name, code]) => [name, new SourceTextModule(code, { identifier:name, context })]));
const chain = new Proxy(() => chain, {get:()=>chain});
const external = { 'yahoo-finance2': { default: class {} }, './bybitService.mjs': { BybitService: class {
  constructor() { assert.fail('Unexpected Bybit client for lightweight context'); }
} }, zod:{z:chain} };
const imports = new Map();
async function linker(spec) {
  const source = spec.match(/^\.\/(.+)\.mjs$/)?.[1];
  if (modules[source]) return modules[source];
  if (imports.has(spec)) return imports.get(spec);
  assert.ok(external[spec], 'Missing mock: ' + spec);
  const mod = new SyntheticModule(Object.keys(external[spec]), function evaluate() {
    for (const [key,val] of Object.entries(external[spec])) this.setExport(key,val);
  }, {context});
  imports.set(spec,mod);
  return mod;
}
await modules.aiService.link(linker);
await modules.aiService.evaluate();
const { MacroService, FRED_SERIES, normalizeYahooCandles }=modules.macroService.namespace;
const { MacroSessionManager }=modules.macroSessionManager.namespace;
const { buildMacroSignalContext, getSignalMacroContext, renderMacroQuote }=modules.macroSignalContext.namespace;
const { AIService }=modules.aiService.namespace;
const T=Date.parse('2026-12-17T17:00:00Z');
const full = Object.fromEntries(Object.keys(FRED_SERIES).map(key=>[key,[{date:'2026-12-01',value:3}]]));
const event={date:'2026-12-17T18:00:00Z',event:'US CPI <test> & update',country:'US',impact:'High'};
const reply=body=>({ok:true,json:async()=>body});

test('Finnhub network error triggers existing fallback and retains source and safe diagnostic', async()=>{
  const request=[];
  const svc=new MacroService({ finnhubApiKey:'not-a-secret', fetchImpl:async(url,opts)=>{
    request.push(new URL(url).hostname);
    assert.ok(opts.signal instanceof AbortSignal);
    if (url.includes('finnhub.io')) throw Object.assign(new TypeError('fetch failed'),{cause:{code:'ECONNRESET'}});
    return reply([event]);
  } });
  const r=await svc.getCalendarResult();
  assert.deepEqual(request,['finnhub.io','nfs.faireconomy.media']);
  assert.equal(r.source,'Forex Factory');
  assert.equal(r.events[0].source,'Forex Factory');
  assert.equal(r.fallbackReason,'Finnhub: ECONNRESET');
  assert.doesNotMatch(r.fallbackReason,/not-a-secret/);
});

test('valid empty Finnhub calendar does not use fallback; malformed JSON does',async()=>{
  for(const invalid of [false,true]){
    let calls=0;
    const svc=new MacroService({ finnhubApiKey:'dummy', fetchImpl:async()=> {
      calls++;
      if(calls>1) return reply([]);
      if(invalid) return {ok:true,json:async()=>{throw new SyntaxError('broken')}};
      return reply({economicCalendar:[]});
    } });
    const r=await svc.getCalendarResult();
    assert.equal(r.events.length,0);
    assert.equal(calls,invalid?2:1);
    assert.equal(r.source,invalid?'Forex Factory':'Finnhub');
  }
});

test('all FRED failures cannot masquerade as a successful empty fetch',async()=>{
  const svc=new MacroService({fredApiKey:'dummy',fetchImpl:async()=>({ok:false,status:429})});
  await assert.rejects(()=>svc.getKeyMacroIndicators({daysBack:730}),/FRED request failed: 429/);
});

test('partial refresh preserves previous series and failed refresh does not update the successful timestamps',async()=>{
  let now=T, round=0;
  const manager=new MacroSessionManager({now:()=>now,macroService:{getKeyMacroIndicators:async()=>{
    if(round===0)return full;
    if(round===1)return {cpi:[{value:5,date:'2026-12-02'}]};
    throw new Error('FRED: ECONNRESET');
  }}});
  await manager.refreshFredSnapshot();
  now+=7*3600e3;round=1;
  await manager.refreshFredSnapshot();
  assert.equal(manager.fredSnapshot.cpi.value,5);
  assert.equal(manager.fredSnapshot.fedFundsRate.value,3);
  assert.equal(manager.fredSeriesUpdatedAt.fedFundsRate,T);
  assert.equal(manager.sourceStatus.FRED.status,'partial');
  const updated=manager.fredUpdatedAt;
  now+=3*60000;round=2;
  await assert.rejects(()=>manager.refreshFredSnapshot(),/ECONNRESET/);
  assert.equal(manager.fredSnapshot.cpi.value,5);
  assert.equal(manager.fredUpdatedAt,updated);
});

test('concurrent CEX calls share one refresh per provider without pulling market histories',async()=>{
  let fred=0, cal=0, now=T;
  const manager=new MacroSessionManager({now:()=>now,macroService:{
    getCalendarResult:async()=>{cal++;return {events:[{...event,source:'Finnhub'}],source:'Finnhub'}},
    getKeyMacroIndicators:async()=>{fred++;return full;},
    getIntradayCandles:()=>assert.fail('Unexpected Yahoo request'),
    getFredReleaseDates:()=>assert.fail('Unexpected history request'),
  }});
  const [a,b]=await Promise.all([getSignalMacroContext(manager),getSignalMacroContext(manager)]);
  assert.equal(cal,1);assert.equal(fred,1);
  assert.equal(a.event.within2h,true);assert.equal(b.indicators.length,4);
  now+=31*60000;
  await getSignalMacroContext(manager);
  assert.equal(cal,2);assert.equal(fred,1);
});

test('failed refresh is bounded by cooldown without destroying a previous calendar',async()=>{
  let cal=0, now=T;
  const manager=new MacroSessionManager({now:()=>now,macroService:{
    getCalendarResult: async()=> { if(++cal>1)throw new Error('calendar unreachable');return {events:[event],source:'Finnhub'}; },
    getKeyMacroIndicators: async()=> full,
  }});
  await getSignalMacroContext(manager);
  now+=31*60000;
  const next=await getSignalMacroContext(manager);
  await getSignalMacroContext(manager);
  assert.equal(cal,2);
  assert.equal(next.event.stale,true);
  assert.equal(next.event.within2h,false);
});

test('does not guess calendar timezone, reports gaps, and escapes quote HTML',()=>{
  const snapshot={generatedAt:new Date(T).toISOString(), calendarFetchedAt:T,calendarTtlMs:1800000,
    fredTtlMs:21600000,fredSeriesUpdatedAt:{cpi:T},fred:{cpi:{date:'2026-12-01',value:301.5}},
    calendar:[{...event,date:'2026-12-17 18:00:00'}]};
  const limited=buildMacroSignalContext(snapshot);
  assert.equal(limited.event,null);assert.equal(limited.calendarStatus,'limited');
  const valid=buildMacroSignalContext({...snapshot,calendar:[event]});
  assert.match(renderMacroQuote(valid),/^<blockquote>[\s\S]*CPI США \(индекс\)[\s\S]*&lt;test&gt; &amp; update[\s\S]*<\/blockquote>$/);
  assert.doesNotMatch(renderMacroQuote(valid),/<test>/);
});

test('malformed Yahoo rows do not discard valid candles from the same response',()=>{
  const rows=normalizeYahooCandles([{date:'oops'},null,{timestamp:T,open:10,high:12,low:9,close:11}]);
  assert.equal(rows.length,1);assert.equal(rows[0].close,11);
});

test('both model entry points receive the same macro facts and no live request',async()=>{
  const macroContext=buildMacroSignalContext({generatedAt:new Date(T).toISOString(),
    calendar:[event],calendarFetchedAt:T,calendarTtlMs:1800000,fred:{},fredSeriesUpdatedAt:{}});
  const prompts=[];
  const fake={async chatWithModelFallback(args){
    prompts.push(args.messages[0].content);
    return {choices:[{message:{content:'no result'}}]};
  }};
  await AIService.prototype.evaluateEntrySignal.call(fake,{symbol:'BTCUSDT',change24h:0,macroContext});
  await AIService.prototype.evaluateDiscoveredToken.call(fake,{ticker:'BTCUSDT',macroContext});
  assert.equal(prompts.length,2);
  for(const prompt of prompts) {
    assert.match(prompt,/МАКРОКОНТЕКСТ/);
    assert.match(prompt,/US CPI <test>/);
    assert.match(prompt,/не как самостоятельный сигнал направления/);
  }
});


test('Telegram market scan and one-symbol composer actually render one independent quote each',async()=>{
  const path='../src/composers/signals.mjs';
  const source=await readFile(new URL(path,import.meta.url),'utf8');
  const state={macroLoads:0,inputs:[],sent:[]};
  const macro=buildMacroSignalContext({generatedAt:new Date(T).toISOString(),
    calendar:[event],calendarFetchedAt:T,calendarTtlMs:1800000,fred:{},fredSeriesUpdatedAt:{}});
  const deps={
    '../services/authService.mjs':{AuthService:class{async getUserKeys(){return {apiKey:'dummy',apiSecret:'dummy'}}}},
    '../services/bybitService.mjs':{BybitService:class{
      constructor(){ return new Proxy(this,{get:(target,key)=>target[key]??(async()=>null)})}
      async getSpotBalances(){return []}
      async getSpotUsdtTickers(){return [{symbol:'BTCUSDT', price24hPcnt:'0',lastPrice:'100',turnover24h:'1'},
          {symbol:'ETHUSDT', price24hPcnt:'0',lastPrice:'100',turnover24h:'1'}]}
      async getKlineHourlyData(){return {closes:[],volumeSpike:0}}
      async getDerivativesContext(){return {}}
      async getCurrentPrice(){return 100}
      async getRecentTrades(){return []}
    },getLiquidityLine:async()=>null},
    '../services/aiService.mjs':{AIService:class{
      async evaluateEntrySignal(input){state.inputs.push(input);return {verdict:'WAIT',reason:'test'}}
      async evaluateDiscoveredToken(input){state.inputs.push(input);return {verdict:'ЖДАТЬ',reason:'test'}}
      async analyzeSignalNews(){return null}
    }},
    '../services/telegramScraperService.mjs':{TelegramScraperService:class{async fetchRecentKeywordPosts(){return []}}},
    grammy:{InlineKeyboard:class{text(){return this}row(){return this}}},
    '../services/searchNews/searchNews.mjs':{getNewsSentiment:async()=>null},
    '../services/tokenDiscoveryService.mjs':{TokenDiscoveryService:class{}},
    '../services/walletIntelService.mjs':{WalletIntelService:class{}},
    '../services/geckoOhlcvService.mjs':{GeckoOhlcvService:class{}},
    '../services/topTradesService.mjs':{getTopTrades:async()=>[]},
    ccxt:{default:{bybit:class{async fetchOHLCV(){return []}}}},
    technicalindicators:{RSI:{calculate:()=>[]},EMA:{calculate:()=>[]}},
    '../db/supabaseClient.mjs':{getWaitingSignals:async()=>[],ensureSignalDatabaseConnection:async()=>{},createSignal:async()=>{},updateSignalStatus:async()=>{}},
    '../services/telegramSignalIngestionService.mjs':{runTelegramSignalIngestion:async()=>[]},
    '../services/macroSignalContext.mjs':{getSignalMacroContext:async()=>{state.macroLoads++;return macro},renderMacroQuote},
  };
  const mod = new SourceTextModule(source+'\nexport { chunkHtmlMessage };',{context});
  await mod.link(spec=>{
    const exports=deps[spec];assert.ok(exports,'Unexpected dependency: '+spec);
    return new SyntheticModule(Object.keys(exports),function(){
      for(const [key,value] of Object.entries(exports)) this.setExport(key,value);
    },{context});
  });
  await mod.evaluate();
  const ctx={from:{id:1},chat:{id:1},session:{},api:{editMessageText:async()=>{},deleteMessage:async()=>{}},
    reply:async(text,opts)=>{state.sent.push({text,opts});return {chat:{id:1},message_id:1}}};
  await mod.namespace.runSignalSearch(ctx);
  assert.equal(state.macroLoads,1);
  assert.equal(state.inputs.length,2);
  assert.ok(state.inputs.every(input=>input.macroContext===macro));
  assert.equal(state.sent.filter(msg=>msg.text.includes('<b>🌐 Макроэкономика</b>')).length,1);
  state.sent.length=0;
  await mod.namespace.runUserSignalAnalysis(ctx,'BTC','test');
  assert.equal(state.macroLoads,2);
  assert.equal(state.inputs.length,3);
  assert.equal(state.inputs[2].macroContext,macro);
  const quote=state.sent.find(msg=>msg.text.includes('🧾')||msg.text.includes('<b>🌐 Макроэкономика</b>'));
  assert.equal(quote?.opts.parse_mode,'HTML');
  assert.match(quote.text,/<blockquote><b>🌐 Макроэкономика<\/b>[\s\S]*<\/blockquote>/);
  const sample='x'.repeat(3950)+'\n'+renderMacroQuote(macro)+'\n'+'y'.repeat(4200);
  const chunks=[...mod.namespace.chunkHtmlMessage(sample,4000)];
  assert.ok(chunks.every(part=>part.length<=4000));
  assert.equal(chunks.filter(part=>part.includes('<blockquote>')&&part.includes('</blockquote>')).length,1);
});
