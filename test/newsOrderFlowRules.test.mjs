import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyNews, createNewsDeduplicator, resolveNewsAssets, fingerprintNews } from '../src/services/newsOrderFlow/newsClassifier.mjs';
const NOW=Date.parse('2026-12-29T22:00:00Z');
let id=0;
const post=(text,extra={})=>({channelId:'-100111',messageId:++id,text,publishedAt:NOW-10_000,receivedAt:NOW,...extra});
const classify=(text,options={},extra={})=>classifyNews(post(text,extra),{now:NOW,...options});
const impactful=e=>assert.ok(['HIGH','CRITICAL'].includes(e.priority),`${e.category}: ${e.impactScore}, ${e.verificationStatus}`);
const weak=e=>assert.ok(!e.actionable,`${e.category}: ${e.impactScore}, ${e.verificationStatus}`);

const cases=[
 ['unexpected Fed cut','Fed unexpectedly cuts interest rates by 50 bps','MONETARY_POLICY','POSITIVE','GLOBAL_MARKET',true],
 ['Russian Fed hike','ФРС повысила ключевую ставку на 0,25%','MONETARY_POLICY','NEGATIVE','GLOBAL_MARKET',true],
 ['CPI above forecast','US CPI above expectations at 3.2%','MACRO','NEGATIVE','GLOBAL_MARKET',true],
 ['CPI below forecast (RU)','Инфляция оказалась ниже ожиданий, CPI 2,7%','MACRO','POSITIVE','GLOBAL_MARKET',true],
 ['ETF approval','SEC approved the Bitcoin ETF','ETF','POSITIVE','SINGLE_ASSET',true],
 ['ETF rejection','SEC отклонила ETF на Ethereum','ETF','NEGATIVE','SINGLE_ASSET',true],
 ['ETF rumor','Слухи: SEC одобрила ETF на Bitcoin','RUMOR','UNKNOWN','SINGLE_ASSET',false],
 ['ETF expectation','Аналитик ожидает одобрения ETF','ETF','UNKNOWN','GLOBAL_MARKET',false],
 ['ETF negation','SEC не планирует одобрять ETF','ETF','UNKNOWN','GLOBAL_MARKET',false],
 ['ETF rejection negated','SEC did not reject the ETF','ETF','UNKNOWN','GLOBAL_MARKET',false],
 ['exploit','Взлом протокола Chainlink: сообщается об атаке','SECURITY_EXPLOIT','NEGATIVE','SINGLE_ASSET',true],
 ['outage','Solana network outage: validators halted','NETWORK_OUTAGE','NEGATIVE','SINGLE_ASSET',true],
 ['listing','Bybit lists $LINK','EXCHANGE_LISTING','POSITIVE','EXCHANGE_SPECIFIC',true],
 ['delisting','Биржа Binance объявила делистинг $XRP','EXCHANGE_DELISTING','NEGATIVE','EXCHANGE_SPECIFIC',true],
 ['unlock','Large token unlock of $SOL completed','TOKEN_UNLOCK','UNKNOWN','SINGLE_ASSET',true],
 ['small commentary','Bitcoin price analysis today','MARKET_COMMENTARY','UNKNOWN','UNKNOWN',false],
 ['unrelated','A beautiful day at the beach, we were fed lunch','UNKNOWN','UNKNOWN','UNKNOWN',false],
 ['unknown ticker','Bybit lists $ABCX','EXCHANGE_LISTING','POSITIVE','EXCHANGE_SPECIFIC',true],
 ['future rumor','The analyst expects the Fed to cut interest rates next week','MONETARY_POLICY','UNKNOWN','GLOBAL_MARKET',false],
 ['sanctions','US announced sanctions on Iran','GEOPOLITICS','UNKNOWN','GLOBAL_MARKET',true],
 ['regulation','Congress passed a crypto bill','REGULATION','UNKNOWN','MARKET_SECTOR',true],
 ['project update','Bitcoin launched a software update','PROJECT_UPDATE','UNKNOWN','SINGLE_ASSET',false],
 ['institutional adoption','An institutional fund announced Bitcoin strategic reserve','INSTITUTIONAL_ADOPTION','UNKNOWN','SINGLE_ASSET',true],
 ['market question','Did the SEC approve the Ethereum ETF?','ETF','UNKNOWN','SINGLE_ASSET',false],
];
for(const [name,text,category,direction,scope,actionable] of cases)test(name,()=>{
 const e=classify(text);
 assert.equal(e.category,category);assert.equal(e.potentialDirection,direction);assert.equal(e.scope,scope);
 assert.equal(e.actionable,actionable);if(actionable)impactful(e);else weak(e);
 assert.ok(e.impactScore>=0&&e.impactScore<=100);
});
test('current facts stay distinct from stale or future posts',()=>{
 const old=classify('Fed cuts rates',{},{publishedAt:NOW-60*60_000});weak(old);assert.ok(old.reasons.includes('STALE_PUBLICATION'));
 const future=classify('Fed cuts rates',{},{publishedAt:NOW+60*60_000});weak(future);assert.equal(future.impactScore,0);assert.ok(future.reasons.includes('INVALID_MESSAGE'));
 const invalid=classify('Fed cuts rates',{},{publishedAt:'nonsense'});weak(invalid);assert.equal(invalid.impactScore,0);
 const invalidId=classify('Fed cuts rates',{},{channelId:null});weak(invalidId);
});
test('case, Cyrillic forms and whole-word boundaries',()=>{
 assert.equal(classify('SEC APPROVED THE BITCOIN ETF').category,'ETF');
 assert.ok(classify('Взломы криптопротокола вызвали тревогу').impactScore>0);
 for(const t of ['theory food fedora second','The network is shutdownish','Hackathon crypto project'])weak(classify(t));
 assert.deepEqual(resolveNewsAssets('LINK to our website; a dot, a ton of fun').explicitAssets,[]);
 assert.deepEqual(resolveNewsAssets('Chainlink (LINK), ETH and $TON').explicitAssets.sort(),['ETH','LINK','TON']);
});
test('canonical asset scope and unresolved cashtags never become native analysis',()=>{
 const global=classify('Fed cuts rates. Bitcoin is in focus');assert.deepEqual(global.affectedAssets,['BTC','ETH','SOL']);assert.deepEqual(global.nativeAssets,[]);
 const asset=classify('Solana network outage');assert.deepEqual(asset.nativeAssets,['SOL']);
 const explicit=classify('Bybit lists $UNKNOWN');assert.deepEqual(explicit.nativeAssets,[]);assert.deepEqual(explicit.unresolvedAssets,['UNKNOWN']);
 const stable=classify('Bybit lists $USDT');assert.deepEqual(stable.nativeAssets,[]);
 assert.deepEqual(resolveNewsAssets('Bitcoin Cash').explicitAssets,['BCH']);
});
test('repetitions do not inflate score; independent contradictory news is capped',()=>{
 const base=classify('SEC approved the ETF');
 const repeat=classify('SEC approved the ETF. SEC approved the ETF. SEC approved the ETF.');
 assert.equal(base.impactScore,repeat.impactScore);
 const conflict=classify('SEC approved the ETF. SEC rejected the ETF.');weak(conflict);assert.equal(conflict.verificationStatus,'CONTRADICTORY');
});
test('verification never inferred from post body',()=>{
 assert.equal(classify('SEC confirmed and approved the ETF').verificationStatus,'UNCONFIRMED');
 assert.equal(classify('SEC approved the ETF',{verified:true}).verificationStatus,'CONFIRMED');
 const rumored=classify('Rumor: SEC approved the ETF',{verified:true});assert.equal(rumored.verificationStatus,'RUMOR');weak(rumored);
 weak(classify('SEC approved the ETF',{sourceReliability:0}));
});
test('negation in unrelated sentence does not change factual event',()=>{
 const event=classify('Fed cuts rates. We do not give financial advice.');impactful(event);assert.equal(event.potentialDirection,'POSITIVE');
});
test('deduplicate normalized cross-channel copies, preserve directional revisions',()=>{
 let clock=NOW;const gate=createNewsDeduplicator({now:()=>clock,ttlMs:1000,maxEntries:4});
 const p=post('SEC approved the Bitcoin ETF! https://t.me/news/1');const a=classifyNews(p,{now:NOW});
 assert.equal(gate.check(a,{remember:false}).duplicate,false);assert.equal(gate.size(),0);
 assert.equal(gate.check(a).duplicate,false);
 const b=classify('SEC APPROVED the Bitcoin ETF. https://t.me/news/2',{}, {channelId:'-100222'});
 assert.equal(a.eventFingerprint,b.eventFingerprint);assert.equal(gate.check(b).duplicate,true);
 const edited=classifyNews({...p,text:'SEC rejected the Bitcoin ETF',editedAt:NOW},{now:NOW});
 assert.equal(a.eventId,edited.eventId);assert.notEqual(a.revisionId,edited.revisionId);assert.equal(gate.check(edited).duplicate,false);
 clock+=1001;assert.equal(gate.check(a).duplicate,false);
});
test('dedup bounded, failed activation can be retried; numeric content not erased',()=>{
 const gate=createNewsDeduplicator({now:()=>NOW,maxEntries:2});
 const a=classify('Fed cuts rates 0.25%');const b=classify('Fed cuts rates 0.50%');const c=classify('Fed cuts rates 0.75%');
 assert.notEqual(fingerprintNews(a.text),fingerprintNews(b.text));
 gate.check(a);gate.check(b);gate.check(c);assert.equal(gate.size(),2);assert.equal(gate.check(a).duplicate,false);
 gate.forget(a);assert.equal(gate.check(a).duplicate,false);
});
test('bounded oversized/malformed content is not actionable',()=>{
 const long=classify('Fed cuts rates '+ 'x'.repeat(5000));weak(long);assert.ok(long.reasons.includes('TRUNCATED_TEXT'));assert.equal(long.text.length,4096);
 weak(classify(null));assert.throws(()=>classify('Fed cuts rates',{config:{thresholds:{medium:55,high:50,critical:75}}}),RangeError);
});

test('comparative CPI reports are factual context, not forecasts; Russian rate holds',()=>{
 for(const t of ['CPI above forecast','US CPI misses estimates','Инфляция не достигла ожиданий']){const e=classify(t);impactful(e);assert.equal(e.verificationStatus,'UNCONFIRMED');}
 const hold=classify('ФРС сохранила ключевую ставку без изменений');impactful(hold);assert.equal(hold.category,'MONETARY_POLICY');assert.equal(hold.potentialDirection,'UNKNOWN');
});
test('generic context and false/retrospective claims remain below action threshold',()=>{
 for(const t of ['SEC вряд ли одобрит ETF','ETF approval odds rise','Exchange listing guide','SEC approved ETF yesterday','Fake news: SEC approved ETF','Security exploit prevention for crypto protocol'])weak(classify(t));
 assert.equal(classify('SEC approved ETF yesterday').verificationStatus,'HISTORICAL');
});
test('a different asset direction is not an internal contradiction',()=>{
 const e=classify('SEC approved BTC ETF. SEC rejected ETH ETF.');impactful(e);assert.notEqual(e.verificationStatus,'CONTRADICTORY');assert.deepEqual(e.nativeAssets,['BTC']);
});
test('same message edit of unrelated commentary and confirmation upgrade do not relaunch',()=>{
 const gate=createNewsDeduplicator({now:()=>NOW});const p=post('SEC approved the ETF.');
 const a=classifyNews(p,{now:NOW});assert.equal(gate.check(a).duplicate,false);
 const b=classifyNews({...p,text:'SEC approved the ETF. Follow us.',editedAt:NOW},{now:NOW});
 assert.notEqual(a.revisionId,b.revisionId);assert.equal(a.messageStoryFingerprint,b.messageStoryFingerprint);
 const duplicate=gate.check(b);assert.equal(duplicate.duplicateReason,'MESSAGE_REVISION_SAME_EVENT');assert.equal(duplicate.actionable,false);
 const confirmed=classifyNews(p,{now:NOW,verified:true});assert.equal(gate.check(confirmed).duplicate,true);
 const revision=classifyNews({...p,text:'SEC rejected the ETF.',editedAt:NOW},{now:NOW});assert.equal(gate.check(revision).duplicate,false);
});
test('previous low reliability observation can escalate; duplicate check separates probe and commit',()=>{
 const gate=createNewsDeduplicator({now:()=>NOW});const p=post('SEC approved the ETF');
 assert.equal(gate.check(classifyNews(p,{now:NOW,sourceReliability:0})).actionable,false);
 const e=classifyNews({...p,channelId:'a-second'},{now:NOW,sourceReliability:90});
 const probe=gate.check(e,{remember:false});assert.equal(probe.duplicate,false);assert.equal(gate.check(e,{remember:false}).duplicate,false);
 gate.remember(e);assert.equal(gate.check(e).duplicate,true);
});
test('positive and negative change signs, numeric percent units survive fingerprinting',()=>{
 assert.notEqual(fingerprintNews('BTC +5%'),fingerprintNews('BTC -5%'));
 assert.notEqual(fingerprintNews('BTC 5%'),fingerprintNews('BTC 5'));
 assert.equal(fingerprintNews('BTC -5%'),fingerprintNews('BTC −5%'));
});

test('isolated event nouns are not treated as an actual announcement',()=>{
 for(const t of ['ETF approval','Fed rate cut','Exchange listing','Token unlock'])weak(classify(t));
 impactful(classify('Fed announced a rate cut by 25 bps'));
 impactful(classify('Bybit announced listing of Chainlink'));
 impactful(classify('SEC одобрено ETF на BTC'));
});
