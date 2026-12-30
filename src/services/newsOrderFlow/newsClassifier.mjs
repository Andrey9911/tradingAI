import { createHash } from 'node:crypto';
import { z } from 'zod';

// A deterministic pre-LLM gate, not a price forecast. No network or account access.
const MINUTE=60_000;
const MARKET_ASSETS=Object.freeze(['BTC','ETH','SOL']);
const word=pattern=>new RegExp(`(?<![\\p{L}\\p{N}_])(?:${pattern})(?![\\p{L}\\p{N}_])`,'iu');
const rx=String.raw;
const w=(...patterns)=>patterns.map(word);
const any=(patterns,text)=>patterns.some(pattern=>pattern.test(text));
const FED=w(rx`fed|fomc|federal reserve|powell|фрс|федеральн\p{L}* резерв\p{L}*|пауэлл\p{L}*`);
const ETF=w(rx`etf|биржев\p{L}* фонд\p{L}*`);
const CPI=w(rx`cpi|инфляц\p{L}*|индекс потребительских цен`);
const ABOVE=w(rx`(?:above|higher than|hotter than|exceeds?) (?:the )?(?:expectations?|forecast\p{L}*|consensus|estimates?|expected)|(?:выше|превысила?|превысил\p{L}*) (?:прогноз\p{L}*|ожидани\p{L}*|консенсус\p{L}*)`);
const BELOW=w(rx`(?:below|lower than|cooler than|misses?) (?:the )?(?:expectations?|forecast\p{L}*|consensus|estimates?|expected)|(?:ниже|не достиг\p{L}*) (?:прогноз\p{L}*|ожидани\p{L}*|консенсус\p{L}*)`);
const RATE_DOWN=w(rx`(?:cut|cuts|slashed?|slashes|lowered?|lowers|reduced?|reduces) (?:its |the |key |interest |policy |benchmark ){0,3}rates?|rate cuts?|(?:сниз\p{L}*|пониз\p{L}*|сократ\p{L}*|снижение) (?:ключев\p{L}* |процентн\p{L}* ){0,2}ставк\p{L}*`);
const RATE_UP=w(rx`(?:hike|hikes|hiked|raised?|raises|increases?|increased) (?:its |the |key |interest |policy |benchmark ){0,3}rates?|rate hikes?|(?:повыс\p{L}*|подня\p{L}*|повышение) (?:ключев\p{L}* |процентн\p{L}* ){0,2}ставк\p{L}*`);
const ETF_APPROVAL=w(rx`approv(?:e|es|ed|al|als|ing)|greenlights?|greenlit|одобр\p{L}*|разреш\p{L}*`);
const ETF_REJECTION=w(rx`reject(?:s|ed|ion|ing)?|declin(?:e|es|ed|ing)|denied|denies|отклони\p{L}*|отказ\p{L}*`);
const EXCHANGE=w(rx`exchange\p{L}*|binance|bybit|coinbase|okx|kraken|бирж\p{L}*`);
const SECURITY=w(rx`protocol\p{L}*|bridge\p{L}*|crypto\p{L}*|defi|wallet\p{L}*|exchange\p{L}*|протокол\p{L}*|мост\p{L}*|крипт\p{L}*|кошел\p{L}*|бирж\p{L}*`);
const NETWORK=w(rx`network\p{L}*|blockchain\p{L}*|mainnet|chain|сеть|сети|сетью|блокчейн\p{L}*`);
const CONFIRMED_ACTION=w(rx`announc(?:ed|es)|confirm(?:ed|s)|launch(?:ed|es)|implement(?:ed|s)|pass(?:ed|es)|adopt(?:ed|s)|publish(?:ed|es)|impos(?:ed|es)|started|begins?|signed|объяв\p{L}*|подтверд\p{L}*|запуст\p{L}*|принял\p{L}*|принят\p{L}*|вступил\p{L}*|опубликов\p{L}*|вве[лд]\p{L}*`);
const CRYPTO=w(rx`crypto\p{L}*|token\p{L}*|blockchain\p{L}*|bitcoin|ethereum|solana|defi|btc|eth|sol|usdt|exchange|крипт\p{L}*|токен\p{L}*|биткоин\p{L}*|биткойн\p{L}*|блокчейн\p{L}*|бирж\p{L}*`);
const rule=(id,category,scope,weight,direction,allOf)=>Object.freeze({id,category,scope,weight,direction,allOf:Object.freeze(allOf.map(group=>Object.freeze([...group])))});
// Ordered only to resolve equal scores; repeat hits never add weight.
export const NEWS_RULES=Object.freeze([
  rule('fed_rate_cut','MONETARY_POLICY','GLOBAL_MARKET',92,'POSITIVE',[FED,RATE_DOWN]),
  rule('fed_rate_hike','MONETARY_POLICY','GLOBAL_MARKET',92,'NEGATIVE',[FED,RATE_UP]),
  rule('fed_rate_hold','MONETARY_POLICY','GLOBAL_MARKET',72,'UNKNOWN',[FED,w(rx`(?:holds?|held|keeps?|kept|leaves?|left) (?:its |the |key |interest |policy |benchmark ){0,3}rates? (?:steady|unchanged)|(?:сохрани\p{L}*|остави\p{L}*) (?:ключев\p{L}* |процентн\p{L}* ){0,2}ставк\p{L}* (?:без изменени\p{L}*|на прежнем уровне)`) ]),
  rule('cpi_above','MACRO','GLOBAL_MARKET',88,'NEGATIVE',[CPI,ABOVE]),
  rule('cpi_below','MACRO','GLOBAL_MARKET',88,'POSITIVE',[CPI,BELOW]),
  rule('etf_approval','ETF','GLOBAL_MARKET',88,'POSITIVE',[ETF,ETF_APPROVAL]),
  rule('etf_rejection','ETF','GLOBAL_MARKET',88,'NEGATIVE',[ETF,ETF_REJECTION]),
  rule('security_exploit','SECURITY_EXPLOIT','MARKET_SECTOR',90,'NEGATIVE',[SECURITY,w(rx`hack(?:ed|s|ing)?|exploit(?:ed|s)?|security breach|stolen funds|взлом\p{L}*|эксплойт\p{L}*|украден\p{L}*`) ]),
  rule('network_outage','NETWORK_OUTAGE','MARKET_SECTOR',85,'NEGATIVE',[NETWORK,w(rx`outage\p{L}*|down|halt(?:ed|s)?|offline|stalled|сбой\p{L}*|останов\p{L}*|недоступ\p{L}*`) ]),
  rule('network_restored','NETWORK_OUTAGE','MARKET_SECTOR',65,'POSITIVE',[NETWORK,w(rx`restor(?:ed|es)|resum(?:ed|es)|back online|восстанов\p{L}*|возобнов\p{L}*`) ]),
  rule('exchange_delisting','EXCHANGE_DELISTING','EXCHANGE_SPECIFIC',81,'NEGATIVE',[EXCHANGE,w(rx`delist(?:s|ed|ing)?|делистинг\p{L}*|исключ\p{L}* из листинг\p{L}*`) ]),
  rule('exchange_listing','EXCHANGE_LISTING','EXCHANGE_SPECIFIC',76,'POSITIVE',[EXCHANGE,w(rx`list(?:s|ed|ing)?|listing\p{L}*|листинг\p{L}*|залист\p{L}*|добав\p{L}* в листинг\p{L}*`) ]),
  rule('token_unlock','TOKEN_UNLOCK','MARKET_SECTOR',72,'UNKNOWN',[w(rx`token\p{L}*|vesting|supply|токен\p{L}*|вестинг\p{L}*`),w(rx`unlock(?:s|ed|ing)?|разблокир\p{L}*|разлок\p{L}*`) ]),
  rule('crypto_regulation','REGULATION','MARKET_SECTOR',73,'UNKNOWN',[CRYPTO,w(rx`regulation\p{L}*|bill|law|ban\p{L}*|regulatory|закон\p{L}*|регулиров\p{L}*|запрет\p{L}*`),CONFIRMED_ACTION]),
  rule('geopolitical_event','GEOPOLITICS','GLOBAL_MARKET',65,'UNKNOWN',[w(rx`sanctions?|tariffs?|ceasefire|trade war|invasion|escalation|санкци\p{L}*|пошлин\p{L}*|перемир\p{L}*|эскалаци\p{L}*`),CONFIRMED_ACTION]),
  rule('institutional_adoption','INSTITUTIONAL_ADOPTION','MARKET_SECTOR',68,'UNKNOWN',[CRYPTO,w(rx`institutional|strategic reserve|treasury|институциональн\p{L}*|стратегическ\p{L}* резерв\p{L}*|казначейств\p{L}*`),CONFIRMED_ACTION]),
  rule('project_update','PROJECT_UPDATE','MARKET_SECTOR',45,'UNKNOWN',[CRYPTO,w(rx`upgrade\p{L}*|mainnet|launch\p{L}*|update\p{L}*|обновлен\p{L}*|запуск\p{L}*`),CONFIRMED_ACTION]),
  rule('macro_release','MACRO','GLOBAL_MARKET',39,'UNKNOWN',[w(rx`cpi|fomc|inflation|gdp|ppi|nfp|nonfarm payrolls|interest rates?|фрс|инфляц\p{L}*|ввп`)]),
  rule('etf_context','ETF','GLOBAL_MARKET',30,'UNKNOWN',[ETF]),
  rule('market_commentary','MARKET_COMMENTARY','UNKNOWN',15,'UNKNOWN',[CRYPTO,w(rx`analys\p{L}*|price\p{L}*|market\p{L}*|bullish|bearish|whale\p{L}*|liquidation\p{L}*|chart\p{L}*|цен\p{L}*|аналит\p{L}*|рын\p{L}*|кит\p{L}*|ликвидаци\p{L}*`)])
]);
// Ambiguous common words are not accepted as bare tickers without an explicit marker.
const ASSETS=Object.freeze([
 ['BTC',w(rx`bitcoin\p{L}*|биткоин\p{L}*|биткойн\p{L}*`),true],
 ['ETH',w(rx`ethereum\p{L}*|эфириум\p{L}*`),true],
 ['SOL',w(rx`solana\p{L}*|солан\p{L}*`),true],
 ['LINK',w(rx`chainlink\p{L}*|чейнлинк\p{L}*`),false],
 ['XRP',w(rx`ripple`),true],['BNB',[],true],
 ['AVAX',w(rx`avalanche`),false],['ADA',w(rx`cardano`),false],
 ['DOT',w(rx`polkadot`),false],['DOGE',w(rx`dogecoin`),true],
 ['TON',w(rx`toncoin`),false],['UNI',w(rx`uniswap`),false],
 ['AAVE',w(rx`aave`),true],['SUI',[],false],['TRX',w(rx`tron`),true],
 ['LTC',w(rx`litecoin`),true],['BCH',w(rx`bitcoin cash`),true],
 ['USDT',w(rx`tether`),true],['USDC',[],true]
]);
const STABLE_ASSETS=new Set(['USDT','USDC']);
export const DEFAULT_NEWS_CONFIG=Object.freeze({
  thresholds:Object.freeze({medium:25,high:50,critical:75}),
  maxTextChars:4096,maxActionableAgeMs:15*MINUTE,futureSkewMs:30_000,minSourceReliability:20,
});
const clamp=(v,lo,hi)=>Math.max(lo,Math.min(hi,v));
const hash=value=>createHash('sha256').update(value).digest('hex');
function positiveMs(value){
  if(value instanceof Date) value=value.getTime();
  if(typeof value==='string'){
    const s=value.trim();if(!s)return null;
    value=/^\d+$/.test(s)?Number(s):Date.parse(s);
  }
  if(typeof value!=='number'||!Number.isSafeInteger(value)||value<=0) return null;
  if(value>=1e9&&value<1e12)value*=1000; // Telegram Unix seconds
  return Number.isSafeInteger(value)?value:null;
}
const scalarId=value=>{
  if(typeof value==='bigint')value=String(value);
  if(typeof value==='number')value=Number.isSafeInteger(value)?String(value):'';
  return typeof value==='string'&&value.trim()&&value.length<=128?value.trim():null;
};
function configValue(config={}) {
  const thresholds={...DEFAULT_NEWS_CONFIG.thresholds,...config.thresholds};
  if(![thresholds.medium,thresholds.high,thresholds.critical].every(Number.isInteger)||thresholds.medium<1||thresholds.medium>=thresholds.high||thresholds.high>=thresholds.critical||thresholds.critical>100)throw new RangeError('Invalid news thresholds');
  function bound(key,min,max){const val=config[key]??DEFAULT_NEWS_CONFIG[key];if(!Number.isInteger(val)||val<min||val>max)throw new RangeError(`Invalid ${key}`);return val;}
  return {thresholds,maxTextChars:bound('maxTextChars',100,16_384),maxActionableAgeMs:bound('maxActionableAgeMs',MINUTE,24*60*MINUTE),futureSkewMs:bound('futureSkewMs',0,MINUTE),minSourceReliability:bound('minSourceReliability',0,100)};
}
const normalized=text=>text.normalize('NFKC').replace(/[\u200B-\u200D\uFEFF]/gu,'').replace(/ё/giu,ch=>ch==='Ё'?'Е':'е');
const withoutLinks=text=>text.replace(/https?:\/\/[^\s]+/giu,' ').replace(/(?:^|\s)t\.me\/[^\s]+/giu,' ');
export function fingerprintNews(text,maxChars=4096){
  if(typeof text!=='string') throw new TypeError('Expected news text');
  if(!Number.isInteger(maxChars)||maxChars<1||maxChars>16_384)throw new RangeError('Bad text length limit');
  // Preserve numeric decimal distinctions. Remove URL and decorative punctuation, but retain semantic words/order.
  const clean=withoutLinks(normalized(text.slice(0,maxChars)).toLowerCase())
    .replace(/[−-](?=\d)/gu,' negative ').replace(/\+(?=\d)/gu,' positive ')
    .replace(/(?<=\d)\s*%/gu,' percent ').replace(/(?<=\d)[.,](?=\d)/gu,'decimal')
    .replace(/[^\p{L}\p{N}]+/gu,' ').trim();
  return clean?hash(clean):null;
}
function extractAssets(text){
  const clean=withoutLinks(normalized(text));
  const bareCrypto=any(CRYPTO,clean.replace(/(?<![\p{L}\p{N}_])SOL(?![\p{L}\p{N}_])/gu,' '));
  const listingContext=any(EXCHANGE,clean)&&/\b(?:lists?|listed|delists?|delisted|listing|delisting)\b|листинг|делистинг/iu.test(clean);
  const known=new Set(),unresolved=new Set();
  const symbols=[...clean.matchAll(/(?<![\p{L}\p{N}_])\$([A-Z][A-Z0-9]{0,11})(?![\p{L}\p{N}_])/giu)].map(m=>m[1].toUpperCase());
  for(const m of clean.matchAll(/(?<![\p{L}\p{N}_])([A-Z][A-Z0-9]{1,11})(?:\/USDT|USDT)(?![\p{L}\p{N}_])/gu))symbols.push(m[1]);
  for(const symbol of symbols.slice(0,20)){if(ASSETS.some(([id])=>id===symbol))known.add(symbol);else unresolved.add(symbol);}
  for(const [id,names,bare] of ASSETS){
    // BTC is not Bitcoin Cash; a mention of both is separately recognized if explicit.
    const named=id==='BTC'?any(names,clean.replace(/bitcoin cash/giu,' ')):any(names,clean);
    const ticker=(bare||listingContext)&&new RegExp(`(?<![\\p{L}\\p{N}_])${id}(?![\\p{L}\\p{N}_])`,'u').test(clean);
    if(named||(ticker&&(id!=='SOL'||bareCrypto||any(NETWORK,clean)))) known.add(id);
  }
  return {explicitAssets:[...known],unresolvedAssets:[...unresolved]};
}
export function resolveNewsAssets(text){if(typeof text!=='string')return {explicitAssets:[],unresolvedAssets:[]};return extractAssets(text.slice(0,16_384));}
const RUMOR=w(rx`rumou?r\p{L}*|unconfirmed|unverified|reportedly|allegedly|speculation|fake news|hoax|false claim|misinformation|слух\p{L}*|неподтвержден\p{L}*|неподтвержд\p{L}*|якобы|предположител\p{L}*|фейк\p{L}*|ложн\p{L}* новост\p{L}*|опроверг\p{L}*`);
const EXPECTED=w(rx`expect(?:s|ed|ing|ation\p{L}*)?|forecast\p{L}*|could|may|might|would|likely|unlikely|if|unless|plans? to|planned|will consider|will decide|will approve|will reject|will cut|will hike|scheduled|potential|possible|discussion|debate|odds|chance|prevention|hypothetical|risk of|how to|guide|calendar|ожида\p{L}*|прогнозиру\p{L}*|может|возможно|вероятно|вряд ли|если|планиру\p{L}*|предстои\p{L}*|будет рассмотр\p{L}*|запланир\p{L}*|одобрит|отклонит|снизит|повысит|обсужден\p{L}*|обсужда\p{L}*|гипотетическ\p{L}*|профилактик\p{L}*|риск взлом\p{L}*`);
const HISTORICAL=w(rx`last year|in retrospect|looking back|previously|yesterday|в прошлом году|ретроспектив\p{L}*|ранее|вчера`);
const NEGATED=w(rx`not|no|never|doesn['’]t|didn['’]t|won['’]t|isn['’]t|не|нет|без`);
const comparison=/(?:above|below|higher than|lower than|hotter than|cooler than|exceeds?|misses?)\s+(?:the\s+)?(?:expected|expectations?|forecasts?|estimates?|consensus)|(?:выше|ниже|превысила?|превысил\p{L}*|не достиг\p{L}*)\s+(?:ожидан\p{L}*|прогноз\p{L}*|консенсус\p{L}*)/giu;
const eventVerb=w(rx`approved|approves|greenlit|greenlights?|rejected|rejects|declined|declines|denied|denies|listed|lists|delisted|delists|unlocked|unlocks|completed|(?:cut|cuts|hikes?) (?:its |the |key |interest |policy |benchmark ){0,3}rates?|slashed|lowers|lowered|raised|raises|hiked|increased|increases|одобри[лв]\p{L}*|одобрен\p{L}*|отклони[лв]\p{L}*|отклонен\p{L}*|разреши[лв]\p{L}*|разрешен\p{L}*|снизил\p{L}*|повысил\p{L}*|снижает|повышает|залистил\p{L}*|разблокирова[лн]\p{L}*`);
const nounSensitive=new Set(['fed_rate_cut','fed_rate_hike','etf_approval','etf_rejection','exchange_listing','exchange_delisting','token_unlock']);
function contextStatus(text,verified,def){
  if(any(RUMOR,text))return 'RUMOR';
  if(any(HISTORICAL,text))return 'HISTORICAL';
  const stripped=text.replace(comparison,' ').replace(/\bnot only\b|не только|без изменени\p{L}*/giu,' ');
  if(any(NEGATED,stripped))return 'NEGATED';
  if(any(EXPECTED,stripped)||/\?\s*$/u.test(text))return 'EXPECTED';
  // Bare event nouns can be a topic heading, not an actual event. A quantified/explicit announcement or completed verb is required.
  if(nounSensitive.has(def.id)&&!any(eventVerb,text)&&!any(CONFIRMED_ACTION,text)&&!(/\d+(?:[.,]\d+)?\s*(?:%|bps|million|billion|млн|млрд)/iu.test(text))&&!(def.id==='token_unlock'&&/\b(?:large|major|massive)\b|крупн\p{L}*|масштабн\p{L}*/iu.test(text)))return 'EXPECTED';
  return verified===true?'CONFIRMED':'UNCONFIRMED';
}
const certaintyRank={CONFIRMED:5,UNCONFIRMED:4,EXPECTED:2,RUMOR:1,NEGATED:1,HISTORICAL:1,CONTRADICTORY:0,UNKNOWN:0};
const uncertainStatuses=new Set(['RUMOR','EXPECTED','NEGATED','HISTORICAL','CONTRADICTORY']);
const hex=z.string().regex(/^[a-f0-9]{64}$/).nullable();
export const NewsEventSchema=z.object({
  eventId:hex,revisionId:hex,eventFingerprint:hex,messageStoryFingerprint:hex,channelId:z.string().nullable(),messageId:z.string().nullable(),
  publishedAt:z.number().int().nullable(),receivedAt:z.number().int(),editedAt:z.number().int().nullable(),
  category:z.enum(['MACRO','MONETARY_POLICY','REGULATION','GEOPOLITICS','EXCHANGE_LISTING','EXCHANGE_DELISTING','SECURITY_EXPLOIT','ETF','TOKEN_UNLOCK','PROJECT_UPDATE','INSTITUTIONAL_ADOPTION','NETWORK_OUTAGE','RUMOR','MARKET_COMMENTARY','UNKNOWN']),
  scope:z.enum(['GLOBAL_MARKET','MARKET_SECTOR','SINGLE_ASSET','EXCHANGE_SPECIFIC','UNKNOWN']),priority:z.enum(['LOW','MEDIUM','HIGH','CRITICAL']),
  impactScore:z.number().int().min(0).max(100),sourceReliability:z.number().int().min(0).max(100),sourceReliabilityConfigured:z.boolean(),
  matchedKeywords:z.array(z.string()),matchedRules:z.array(z.string()),affectedAssets:z.array(z.string()),explicitAssets:z.array(z.string()),unresolvedAssets:z.array(z.string()),nativeAssets:z.array(z.string()),
  potentialDirection:z.enum(['POSITIVE','NEGATIVE','UNKNOWN']),verificationStatus:z.enum(['CONFIRMED','UNCONFIRMED','EXPECTED','RUMOR','NEGATED','HISTORICAL','CONTRADICTORY','UNKNOWN']),
  duplicate:z.boolean(),duplicateReason:z.string().nullable(),reasons:z.array(z.string()),actionable:z.boolean(),text:z.string().max(16_384),
});
export function classifyNews(post,{now=Date.now(),sourceReliability,verified=false,config=DEFAULT_NEWS_CONFIG}={}){
  if(!Number.isSafeInteger(now)||now<=0)throw new RangeError('Invalid classification time');
  const c=configValue(config);
  const channelId=scalarId(post?.channelId??post?.channel);
  const messageId=scalarId(post?.messageId??post?.id);
  const publishedAt=positiveMs(post?.publishedAt??post?.date);
  const receivedAt=positiveMs(post?.receivedAt)??now;
  const editedAt=positiveMs(post?.editedAt);
  const raw=typeof post?.text==='string'?post.text:'';
  const text=withoutLinks(normalized(raw.slice(0,c.maxTextChars)));
  const eventFingerprint=fingerprintNews(raw,c.maxTextChars);
  const eventId=channelId&&messageId?hash(JSON.stringify([channelId,messageId])):null;
  const revisionId=eventId&&eventFingerprint?hash(JSON.stringify([eventId,eventFingerprint])):null;
  const sourceReliabilityConfigured=typeof sourceReliability==='number'&&Number.isFinite(sourceReliability);
  const reliability=sourceReliabilityConfigured?clamp(Math.round(sourceReliability),0,100):50;
  const reasons=[];
  const mentions=extractAssets(text);
  // Limit scope to a sentence or a contrast clause; don't let a separate negated story suppress a factual one.
  const clauses=text.split(/(?<!\d)\.(?!\d)|\.(?=\s|$)|[!;\n]+|,\s*(?:but|но)\s+/iu).map(s=>s.trim()).filter(Boolean).slice(0,100);
  const hits=[];
  for(const def of NEWS_RULES){
    let best=null;
    for(const clause of clauses){
      if(!def.allOf.every(group=>any(group,clause)))continue;
      const status=contextStatus(clause,verified,def);
      if(!best||certaintyRank[status]>certaintyRank[best.status])best={def,status,clause};
    }
    if(best)hits.push(best);
  }
  // Prefer concrete reports over commentary and prospective/negated clauses.
  const capFor=status=>uncertainStatuses.has(status)?c.thresholds.high-1:100;
  const scoreHit=hit=>Math.min(capFor(hit.status),Math.max(0,hit.def.weight+(reliability-50)*0.15-(hit.status==='UNCONFIRMED'?7:0)));
  hits.sort((a,b)=>scoreHit(b)-scoreHit(a)||b.def.weight-a.def.weight);
  const chosen=hits[0];
  let category=chosen?.def.category??'UNKNOWN',scope=chosen?.def.scope??'UNKNOWN',potentialDirection=chosen?.def.direction??'UNKNOWN';
  let verificationStatus=chosen?.status??'UNKNOWN',score=chosen?scoreHit(chosen):0;
  const activeText=chosen?.clause??'';
  // A contradictory direction for the same event family isn't a verified fact or a trade signal.
  const chosenAssets=extractAssets(activeText).explicitAssets;
  const potentiallySameAsset=h=>{const assets=extractAssets(h.clause).explicitAssets;return !assets.length||!chosenAssets.length||assets.some(asset=>chosenAssets.includes(asset));};
  if(chosen&&hits.some(h=>h!==chosen&&h.def.category===chosen.def.category&&h.def.direction!=='UNKNOWN'&&chosen.def.direction!=='UNKNOWN'&&h.def.direction!==chosen.def.direction&&certaintyRank[h.status]>=4&&certaintyRank[chosen.status]>=4&&potentiallySameAsset(h))){
    verificationStatus='CONTRADICTORY';reasons.push('CONTRADICTORY_EVENT');score=Math.min(score,c.thresholds.high-1);
  }
  if(verificationStatus==='RUMOR'){category='RUMOR';reasons.push('RUMOR');}
  if(uncertainStatuses.has(verificationStatus)){potentialDirection='UNKNOWN';reasons.push('NOT_A_CONFIRMED_ACTION');}
  const eventMentions=extractAssets(activeText);
  const nativeCandidates=eventMentions.explicitAssets.filter(id=>!STABLE_ASSETS.has(id));
  if(scope==='MARKET_SECTOR'&&nativeCandidates.length===1)scope='SINGLE_ASSET';
  // ETF can affect broader sentiment; a specified BTC/ETH/SOL ETF may still be single-asset context.
  if(chosen?.def.category==='ETF'&&nativeCandidates.length===1)scope='SINGLE_ASSET';
  const affectedAssets=scope==='GLOBAL_MARKET'?[...MARKET_ASSETS]:[...eventMentions.explicitAssets];
  const nativeAssets=['SINGLE_ASSET','EXCHANGE_SPECIFIC'].includes(scope)?nativeCandidates:[];
  if(category==='MARKET_COMMENTARY')score=Math.min(score,c.thresholds.medium-1);
  if(reliability<c.minSourceReliability){score=Math.min(score,c.thresholds.high-1);reasons.push('LOW_SOURCE_RELIABILITY');}
  const age=publishedAt==null?null:now-publishedAt;
  const invalid=!eventId||!eventFingerprint||publishedAt==null||age < -c.futureSkewMs||receivedAt>now+c.futureSkewMs||publishedAt>receivedAt+c.futureSkewMs||
    (post?.receivedAt!=null&&positiveMs(post.receivedAt)==null)||(post?.editedAt!=null&&(editedAt==null||editedAt<publishedAt||editedAt>now+c.futureSkewMs));
  if(invalid){score=0;reasons.push('INVALID_MESSAGE');}
  else if(age>c.maxActionableAgeMs){score=Math.min(score,c.thresholds.high-1);reasons.push('STALE_PUBLICATION');}
  else if(age>5*MINUTE){score=Math.max(0,score-Math.min(10,Math.floor((age-5*MINUTE)/MINUTE)));}
  // Bounded input protection: a truncated post could hide a reversal or negation.
  if(raw.length>c.maxTextChars||clauses.length===100){score=Math.min(score,c.thresholds.high-1);reasons.push('TRUNCATED_TEXT');}
  score=clamp(Math.round(score),0,100);
  const priority=score>=c.thresholds.critical?'CRITICAL':score>=c.thresholds.high?'HIGH':score>=c.thresholds.medium?'MEDIUM':'LOW';
  const actionable=!invalid&&(priority==='HIGH'||priority==='CRITICAL')&&!uncertainStatuses.has(verificationStatus)&&verificationStatus!=='UNKNOWN';
  const matchedKeywords=[...new Set(hits.flatMap(hit=>hit.def.allOf.flatMap(group=>group.map(pattern=>pattern.exec(hit.clause)?.[0]).filter(Boolean))))].slice(0,40);
  // Same-message append/edit of commentary (not a changed factual clause, scope, assets or numeric amount) should not launch twice.
  const numericContext=(text.match(/[+−-]?\d+(?:[.,]\d+)?(?:\s*%)?/gu)??[]).slice(0,30);
  const messageStoryFingerprint=eventId&&chosen?hash(JSON.stringify([eventId,fingerprintNews(activeText,c.maxTextChars),category,scope,chosen.def.direction,[...mentions.explicitAssets].sort(),numericContext])):null;
  return NewsEventSchema.parse({eventId,revisionId,eventFingerprint,messageStoryFingerprint,channelId,messageId,publishedAt,receivedAt,editedAt,category,scope,priority,impactScore:score,sourceReliability:reliability,sourceReliabilityConfigured,
    matchedKeywords,matchedRules:hits.map(h=>h.def.id),affectedAssets,explicitAssets:mentions.explicitAssets,unresolvedAssets:eventMentions.unresolvedAssets,nativeAssets,potentialDirection,verificationStatus,duplicate:false,duplicateReason:null,reasons,actionable,text:raw.slice(0,c.maxTextChars)});
}

/** Bounded in-memory duplicate gate. Cross-channel copies are normalized, not semantic guesses. */
export function createNewsDeduplicator({now=Date.now,ttlMs=4*60*MINUTE,maxEntries=2000}={}){
  if(typeof now!=='function'||!Number.isSafeInteger(ttlMs)||ttlMs<1||!Number.isInteger(maxEntries)||maxEntries<1||maxEntries>20_000)throw new RangeError('Invalid dedup configuration');
  const entries=new Map();
  const prune=at=>{for(const [key,value] of entries)if(at-value.at>=ttlMs)entries.delete(key);};
  function check(event,{remember=true}={}){
    if(!event?.eventFingerprint||!event?.eventId)return {...event,duplicate:false,duplicateReason:null};
    const at=now();prune(at);
    const copy=entries.get(event.eventFingerprint);
    const sameStory=event.messageStoryFingerprint?[...entries.values()].find(e=>e.messageStoryFingerprint===event.messageStoryFingerprint):null;
    const suppress=old=>old&&(old.actionable||!event.actionable);
    const old=[copy,sameStory].find(suppress);
    const duplicate=Boolean(old);
    if(!duplicate&&remember){entries.delete(event.eventFingerprint);entries.set(event.eventFingerprint,{at,actionable:event.actionable,revisionId:event.revisionId,messageStoryFingerprint:event.messageStoryFingerprint});while(entries.size>maxEntries)entries.delete(entries.keys().next().value);}
    return {...event,actionable:event.actionable&&!duplicate,duplicate,duplicateReason:duplicate?(old===copy?'NORMALIZED_COPY':'MESSAGE_REVISION_SAME_EVENT'):null};
  }
  function forget(event){const entry=entries.get(event?.eventFingerprint);if(entry?.revisionId===event?.revisionId)entries.delete(event.eventFingerprint);}
  return {check,remember:event=>check(event),forget,size:()=>{prune(now());return entries.size;},clear:()=>entries.clear()};
}
