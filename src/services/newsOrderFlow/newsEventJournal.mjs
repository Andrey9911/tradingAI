import {mkdir,readFile,rename,open,stat,rm} from 'node:fs/promises';
import path from 'node:path';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
const record=z.object({key:z.string().min(1).max(256),at:z.number().int().nonnegative(),state:z.enum(['PENDING','ADMITTED']).default('ADMITTED')}).strict();
const schema=z.object({version:z.literal(1),records:z.array(record).max(5000)}).strict();
/** Durable bounded admission ledger. Fail closed on corruption; never log source text or keys. */
export function createNewsEventJournal({file=path.join(process.env.DATA_DIR||path.join(process.cwd(),'data'),'news-event-admission.json'),now=Date.now,ttlMs=24*3600000,maxEntries=2000}={}) {
  if(!Number.isSafeInteger(maxEntries)||maxEntries<1||maxEntries>5000||!Number.isFinite(ttlMs)||ttlMs<=0)throw new TypeError('Invalid journal limits');
  let cache=null,writeQueue=Promise.resolve();const claimed=new Set();
  const serial=fn=>{const job=writeQueue.then(fn);writeQueue=job.catch(()=>{});return job;};
  async function load(){
    if(cache)return cache;
    try{if((await stat(file)).size>2_000_000)throw new Error('NEWS_JOURNAL_SIZE');cache=schema.parse(JSON.parse(await readFile(file,'utf8'))).records;}
    catch(e){if(e.code!=='ENOENT')throw new Error('NEWS_JOURNAL_UNAVAILABLE');cache=[];}
    return cache;
  }
  async function save(records){
    const tmp=file+'.'+randomUUID()+'.tmp';
    await mkdir(path.dirname(file),{recursive:true});
    const encoded=JSON.stringify({version:1,records});if(Buffer.byteLength(encoded)>2_000_000)throw new Error('NEWS_JOURNAL_SIZE');
    let handle;try{handle=await open(tmp,'wx',0o600);await handle.writeFile(encoded);await handle.sync();await handle.close();handle=null;
      await rename(tmp,file);cache=records;}
    finally{if(handle)await handle.close().catch(()=>{});await rm(tmp,{force:true}).catch(()=>{});}
  }
  const prune=(records,at)=>records.filter(r=>r.at<=at&&at-r.at<ttlMs);
  function valid(keys,at){const unique=[...new Set(keys)];if(!unique.length||unique.length>3)throw new Error('NEWS_JOURNAL_INVALID_KEYS');unique.forEach(key=>record.parse({key,at}));return unique;}
  function merge(records,keys,state,at){const set=new Set(keys);const next=[...records.filter(r=>!set.has(r.key)),...keys.map(key=>({key,at,state}))];if(next.length>maxEntries)throw new Error('NEWS_JOURNAL_CAPACITY');return next;}
  /** Persist pending admission before side effects. Pending rows from a prior process can safely be retried while fresh. */
  function claim(keys){return serial(async()=>{
    const at=now(),unique=valid(keys,at),records=prune(await load(),at);
    if(unique.some(key=>claimed.has(key)))throw new Error('NEWS_EVENT_IN_FLIGHT');
    const admitted=records.some(r=>unique.includes(r.key)&&r.state==='ADMITTED');
    if(admitted){const missing=unique.filter(key=>!records.some(r=>r.key===key&&r.state==='ADMITTED'));if(missing.length)await save(merge(records,missing,'ADMITTED',at));return false;}
    await save(merge(records,unique,'PENDING',at));unique.forEach(key=>claimed.add(key));return true;
  });}
  /** Commit only after the idempotent monitor accepted activation (or rejected it conclusively). */
  function commit(keys){return serial(async()=>{
    const at=now(),unique=valid(keys,at);
    if(!unique.every(key=>claimed.has(key)))throw new Error('NEWS_EVENT_NOT_CLAIMED');
    try{await save(merge(prune(await load(),at),unique,'ADMITTED',at));}finally{unique.forEach(key=>claimed.delete(key));}
  });}
  /** Release process-local lock but preserve PENDING for a retry of the same stable event. */
  function abort(keys){return serial(()=>{keys.forEach(key=>claimed.delete(key));});}
  /** Immediate idempotent reserve, useful for already-completed side effects and deterministic tests. */
  function reserveMany(keys){return serial(async()=>{
    const at=now(),unique=valid(keys,at),records=prune(await load(),at);
    if(unique.some(key=>claimed.has(key)))throw new Error('NEWS_EVENT_IN_FLIGHT');
    const duplicate=records.some(r=>unique.includes(r.key)&&r.state==='ADMITTED');
    const missing=unique.filter(key=>!records.some(r=>r.key===key&&r.state==='ADMITTED'));
    if(missing.length)await save(merge(records,missing,'ADMITTED',at));return !duplicate;
  });}
  return {reserve:key=>reserveMany([key]),reserveMany,claim,commit,abort};
}
