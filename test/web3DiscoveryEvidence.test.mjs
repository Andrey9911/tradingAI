import test from 'node:test';
import assert from 'node:assert/strict';
import {rankDiscoveryTokens} from '../src/services/tokenDiscoveryService.mjs';
import {closedDexCandles,completeDexBuckets,MONDAY_UTC} from '../src/services/dexCandles.mjs';
import {GeckoOhlcvService} from '../src/services/geckoOhlcvService.mjs';
import {buildDexWalletEvidence} from '../src/services/dexWalletEvidence.mjs';
import {compactWalletGraph,makeWalletGraphUrl} from '../src/services/walletGraphView.mjs';
import {decodeGraphFragment,isInference} from '../схема/graph-data.mjs';
import {TonService} from '../src/services/tonService.mjs';

const filters={holders:[500,10000],liquidityUsd:[10000,150000],volume24h:[25000,500000],ageMinutes:[10,1440]};
const token=(address,more={})=>({address,chain:'sol',symbol:'TEST',liquidityUsd:20000,volume24h:75000,
  ageMinutes:90,buys24h:390,sells24h:300,tradeCount24h:690,...more});

test('число сделок не заменяет holders; неизвестное помечается и не проходит строгий режим',()=>{
  const results=rankDiscoveryTokens([token('no500',{holderCount:30}),token('unknown',{liquidityUsd:149000}),token('known',{holderCount:890})],filters);
  assert.deepEqual(results.map(x=>[x.address,x.holderFilter]),[['known','MATCHED'],['unknown','UNVERIFIED']]);
  assert.equal(results[1].holderCount,null);
  assert.deepEqual(rankDiscoveryTokens([token('unknown')],{...filters,allowUnknownHolders:false}),[]);
});
test('пулы фильтруются до дедупа; Solana case-sensitive; адрес пула не становится mint',()=>{
  const a=token('MintR',{pairAddress:'bad',liquidityUsd:100,holderCount:600});
  const b=token('MintR',{pairAddress:'good',holderCount:600});
  const lower=token('mintr',{pairAddress:'other',holderCount:600});
  const all=[a,b,lower,token('',{pairAddress:'no-mint',holderCount:500})];
  assert.deepEqual(rankDiscoveryTokens(all,filters).map(x=>x.pairAddress),['good','other']);
  assert.deepEqual(rankDiscoveryTokens(all.reverse(),filters).map(x=>x.pairAddress),['good','other']);
});
test('EVM адреса эквивалентны без учёта регистра',()=>{
  const id='0x'+'ab'.repeat(20);
  assert.equal(rankDiscoveryTokens([token(id,{chain:'ethereum',holderCount:500}),token(id.toUpperCase(),{chain:'eth',holderCount:500})],filters).length,1);
});
const bar=(t,o=1,h=3,l=1,c=2)=>[t,o,h,l,c,7];
test('UTC: ни соседние строки с дыркой, ни текущий бар не образуют 30m',()=>{
  const t=3600*100, input=[bar(t+900),bar(t+2700),bar(t+3600),bar(t+4500,2,4,1,3),bar(t+5400)];
  assert.deepEqual(completeDexBuckets(input,900,2,t+6300),[[t+3600,1,4,1,3,14]]);
});
test('дубликат с конфликтом исключается; недельный бар требует полную закрытую неделю с понедельника',()=>{
  const d=86400,t=MONDAY_UTC+20*7*d;
  const rows=Array.from({length:7},(_,i)=>bar(t+i*d));
  assert.equal(completeDexBuckets(rows,d,7,t+7*d-1,MONDAY_UTC).length,0);
  assert.equal(completeDexBuckets(rows.slice(1),d,7,t+7*d,MONDAY_UTC).length,0);
  assert.equal(completeDexBuckets(rows,d,7,t+7*d,MONDAY_UTC)[0][0],t);
  assert.equal(closedDexCandles([...rows,bar(t,2,3,1,2)],d,t+7*d).length,6);
});
test('все четыре таймфрейма запрашивают один контракт; metadata другого base отбрасывается',async()=>{
  const orig=globalThis.fetch, seen=[], service=new GeckoOhlcvService();
  const id='MintR';
  try {
    globalThis.fetch=async input=>{
      const url=new URL(input);seen.push(url);
      return {ok:true,json:async()=>({data:{attributes:{ohlcv_list:[]}},meta:{base:{address:'OtherMint'},quote:{address:id}}})};
    };
    await assert.rejects(service.fetchOhlcvCandles('solana','Pool','hour',1,50,id),/Пул не подтверждён/);
    globalThis.fetch=async input=>{
      const url=new URL(input);seen.push(url);
      return {ok:true,json:async()=>({data:{attributes:{ohlcv_list:[]}},meta:{base:{address:id}}})};
    };
    const ta=await service.analyzeTokenTechnicalAnalysis('sol',id,'Pool');
    assert.deepEqual(Object.keys(ta.timeframes),[]);assert.ok(ta.error);
    assert.deepEqual(seen.slice(1).map(u=>[u.pathname.split('/').slice(-2).join('/'),u.searchParams.get('token')]),
      [['ohlcv/minute',id],['ohlcv/hour',id],['ohlcv/hour',id],['ohlcv/day',id]]);
  }finally{globalThis.fetch=orig;}
});
const evidence={kind:'indexed_swap',provider:'geckoterminal',network:'solana',tokenAddress:'MintR',
  actor:'Sender',side:'buy',txId:'tx1',atSec:90,actorRole:'transaction_sender'};
test('единственный валидный своп связывает с токеном, но не даёт ярлык Smart Money',()=>{
  const rows=[evidence,evidence,{...evidence,txId:'x',tokenAddress:'mintr'},{...evidence,txId:'x',kind:'token_transfer'},
    {...evidence,txId:'x',atSec:101},{...evidence,txId:'x',network:'eth'}].map(evidence=>({evidence}));
  const r=buildDexWalletEvidence(token('MintR'),null,rows,100);
  assert.equal(r.graph.edges.length,1);
  assert.deepEqual(r.graph.edges.map(x=>[x.source,x.target,x.evidence.actorRole]),[['Sender','MintR','transaction_sender']]);
  assert.equal(r.summary.smartMoney,'INSUFFICIENT_DATA');
  assert.equal(r.summary.indexedSwaps,1);
});
function graphToken(){
  return {chain:'sol',symbol:'Тест <img>',walletIntel:{secret:'do-not-export',holderCoverage:{status:'PARTIAL'},
    knowledgeGraph:{nodes:[{address:'Funder',roles:['funding_source']},{address:'Holder',pct:8,roles:['holder']},{address:'Wallet',roles:['holder']}],
      edges:[
        {source:'Funder',target:'Holder',type:'native_transfer',evidence:{kind:'native_transfer',provider:'solana_rpc',atSec:10,txId:'tx-1'}},
        {source:'Funder',target:'Holder',type:'shared_funding_source',evidence:{kind:'shared_source',provider:'solana_rpc',atSec:10,txId:'tx-1'}},
        {source:'Holder',target:'Wallet',type:'native_transfer',evidence:{kind:'fabricated',atSec:10,txId:'x'}},
        {source:'Missing',target:'Holder',type:'native_transfer',evidence:{kind:'native_transfer',atSec:10,txId:'x'}},
      ]}}};
}
test('граф не превращает пополнение в контроль, не допускает выдуманные и висячие связи',()=>{
  const out=compactWalletGraph(graphToken(),30);
  assert.deepEqual(out.edges.map(x=>[x.type,x.inference]),[['native_transfer',false],['shared_funding_source',true]]);
  assert.equal(out.nodes.find(x=>x.address==='Funder').pct,null);
});
test('Telegram Serverless URL: разрешён только tgcloud, граф во fragment, секретов нет',()=>{
  const input=graphToken();
  for(const url of ['http://app12.tgcloud.ai/','https://app12.tgcloud.ai.evil.test/','https://u@app12.tgcloud.ai/','https://app12.tgcloud.ai/a'])
    assert.equal(makeWalletGraphUrl(url,input),null);
  const u=new URL(makeWalletGraphUrl('https://app12.tgcloud.ai/',input));
  assert.equal(u.search,'');const data=decodeGraphFragment(u.hash);
  assert.equal(data.symbol,input.symbol);
  assert.ok(isInference(data.edges[1][2]));
  assert.ok(!JSON.stringify(data).includes('do-not-export'));
  assert.equal(decodeGraphFragment(''),null);
  assert.equal(decodeGraphFragment('#g=broken'),null);
  assert.equal(makeWalletGraphUrl('https://app12.tgcloud.ai/',{}),null);
});
test('большой граф сокращается с сохранением счётчика; пустая доля не заменяется нулём',()=>{
  const input=graphToken(),g=input.walletIntel.knowledgeGraph;
  g.nodes=Array.from({length:50},(_,i)=>({address:'Q'.repeat(70)+i,roles:['holder'],pct:5}));
  g.edges=g.nodes.slice(1).map(n=>({source:g.nodes[0].address,target:n.address,type:'native_transfer',
    evidence:{kind:'native_transfer',provider:'solana_rpc',atSec:20,txId:'A'.repeat(100)+n.address.slice(-2)}}));
  const link=makeWalletGraphUrl('https://app12.tgcloud.ai/',input);
  assert.ok(link.length<=3300);
  const decoded=decodeGraphFragment(new URL(link).hash);
  assert.equal(decoded.totalNodes,50);
  assert.ok(decoded.nodes.length<50);
  assert.ok(decoded.edges.every(([a,b])=>decoded.nodes[a]&&decoded.nodes[b]));
});
test('TON не объявляет пустую выборку безопасной, а при наличии показывает держателей без вымышленных связей',async()=>{
  const service=new TonService({apiKey:''});
  service.getJettonInfo=async()=>({total_supply:'1000',metadata:{decimals:'0'}});
  service.getJettonHolders=async()=>({addresses:[]});
  const input={address:'0:'+'a'.repeat(64)};
  assert.equal((await service.analyzeTonToken(input)).riskLevel,'UNKNOWN');
  service.getJettonHolders=async()=>({addresses:[{owner:{address:'0:'+'b'.repeat(64)},balance:'100'}]});
  const success=await service.analyzeTonToken(input);
  assert.equal(success.knowledgeGraph.nodes[0].pct,10);assert.deepEqual(success.knowledgeGraph.edges,[]);
});
test('шаблон Mini App рендерит связи и пустое состояние, адреса только как текст',async()=>{
  class Element {
    constructor(tag){this.tagName=tag;this.textContent='';this.children=[];this.attrs={};this.handlers={};
      this.classList={add(){},remove(){},toggle(){}};}
    set innerHTML(_){assert.fail('Graph must not inject HTML');}
    append(...children){this.children.push(...children);}
    replaceChildren(...children){this.children=children;}
    addEventListener(name,fn){this.handlers[name]=fn;}
    setAttribute(k,v){this.attrs[k]=v;}
  }
  const install=hash=>{
    const nodes=new Map();
    globalThis.document={
      getElementById(id){if(!nodes.has(id))nodes.set(id,new Element(id));return nodes.get(id);},
      createElement(tag){return new Element(tag);},
      createElementNS(_,tag){return new Element(tag);}
    };
    globalThis.location={hash};return nodes;
  };
  try{
    const full=install(new URL(makeWalletGraphUrl('https://app123.tgcloud.ai/',graphToken())).hash);
    await import('../схема/script.js?fixture=full');
    assert.equal(full.get('tokenSymbol').textContent,'Тест <img>');
    assert.equal(full.get('network').children[0].tagName,'svg');
    assert.equal(full.get('graphEdges').children.length,2);
    assert.ok(full.get('graphEdges').children.some(x=>x.textContent.includes('косвенно')));
    full.get('graphNodes').children[0].handlers.click();
    assert.ok(full.get('widgetAddress').textContent);
    const empty=install('');
    await import('../схема/script.js?fixture=empty');
    assert.match(empty.get('graphStatus').textContent,/Граф не передан/);
    assert.equal(empty.has('network'),false);
  }finally{delete globalThis.document;delete globalThis.location;}
});
