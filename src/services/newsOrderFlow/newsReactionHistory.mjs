import {mkdir,readFile,rename,open,stat,rm} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
const time=z.number().int().nonnegative();
const category=z.enum(['MACRO','MONETARY_POLICY','REGULATION','GEOPOLITICS','EXCHANGE_LISTING','EXCHANGE_DELISTING','SECURITY_EXPLOIT','ETF','TOKEN_UNLOCK','PROJECT_UPDATE','INSTITUTIONAL_ADOPTION','NETWORK_OUTAGE','RUMOR','MARKET_COMMENTARY','UNKNOWN']);
const meta=z.object({eventId:z.string().max(200),publishedAt:time.nullable(),priority:z.enum(['HIGH','CRITICAL']).nullable(),category:category.nullable(),verificationStatus:z.enum(['CONFIRMED','UNCONFIRMED','UNKNOWN']).nullable(),affectedAssets:z.array(z.string().regex(/^[A-Z0-9]{2,12}$/)).max(20)}).strict();
const row=z.object({symbol:z.string().regex(/^[A-Z0-9]{2,20}USDT$/),startedAt:time,endedAt:time,endReason:z.string().max(80),
  eventIds:z.array(z.string().max(200)).max(20),newsEvents:z.array(meta).max(20).default([]),events:z.array(z.object({event:z.string().max(80),timestamp:time,score:z.number().min(0).max(100),dataQualityScore:z.number().min(0).max(100)})).max(20),
  baselineMinutes:z.number().nonnegative().nullable(),lastObservationAt:time.nullable(),lastAnomalyAt:time.nullable(),flowStatus:z.string().max(80).nullable(),saveError:z.boolean(),retainedFrames:z.number().int().nonnegative().nullable()}).strict();
const schema=z.array(row).max(100);
/** Store bounded market-reaction metadata only, never Telegram text, handles, sessions or model prompts. */
export function createNewsReactionHistory({file=path.join(process.env.DATA_DIR||path.join(process.cwd(),'data'),'news-reaction-history.json'),now=Date.now,maxRows=100,ttlMs=7*86400000}={}){
  if(!Number.isInteger(maxRows)||maxRows<1||maxRows>100||!Number.isFinite(ttlMs)||ttlMs<=0)throw new TypeError('Invalid news history limits');
  let queue=Promise.resolve();
  async function read(){try{if((await stat(file)).size>2_000_000)throw new Error('NEWS_HISTORY_SIZE');return schema.parse(JSON.parse(await readFile(file,'utf8')));}catch(e){if(e.code==='ENOENT')return [];throw new Error('NEWS_HISTORY_UNAVAILABLE');}}
  return {append(summary){const entry=row.parse({symbol:summary.symbol,startedAt:summary.startedAt,endedAt:summary.endedAt,endReason:summary.endReason,
    eventIds:(summary.news??[]).map(x=>x.eventId).slice(-20),newsEvents:(summary.news??[]).slice(-20).map(x=>({eventId:x.eventId,publishedAt:Number.isSafeInteger(x.publishedAt)?x.publishedAt:null,priority:['HIGH','CRITICAL'].includes(x.priority)?x.priority:null,category:category.safeParse(x.category).success?x.category:null,verificationStatus:['CONFIRMED','UNCONFIRMED','UNKNOWN'].includes(x.verificationStatus)?x.verificationStatus:null,affectedAssets:(x.affectedAssets??[]).filter(a=>/^[A-Z0-9]{2,12}$/.test(a)).slice(0,20)})),events:(summary.events??[]).slice(-20).map(({event,timestamp,score,dataQualityScore})=>({event,timestamp,score,dataQualityScore})),
    baselineMinutes:summary.preNewsBaseline?.observedMinutes??null,lastObservationAt:summary.lastObservationAt??null,lastAnomalyAt:summary.lastAnomalyAt??null,
    flowStatus:summary.flowStatus??null,saveError:!!summary.saveError,retainedFrames:summary.retainedFrames??null});
    const op=queue.then(async()=>{const existing=(await read()).filter(x=>now()-x.endedAt<=ttlMs&&!(entry.symbol===x.symbol&&entry.startedAt===x.startedAt));
      const next=[entry,...existing].sort((a,b)=>b.endedAt-a.endedAt).slice(0,maxRows),tmp=file+'.'+randomUUID()+'.tmp';
      const encoded=JSON.stringify(next);if(Buffer.byteLength(encoded)>2_000_000)throw new Error('NEWS_HISTORY_SIZE');
      await mkdir(path.dirname(file),{recursive:true});let handle;try{handle=await open(tmp,'wx',0o600);await handle.writeFile(encoded);await handle.sync();await handle.close();handle=null;await rename(tmp,file);}finally{if(handle)await handle.close().catch(()=>{});await rm(tmp,{force:true}).catch(()=>{});}
    });queue=op.catch(()=>{});return op;},async read(){await queue;return (await read()).filter(x=>now()-x.endedAt<=ttlMs);}};
}
