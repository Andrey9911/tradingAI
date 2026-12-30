import {mkdir,readFile,open,rename,unlink,stat} from 'node:fs/promises';
import {dirname} from 'node:path';
import {randomUUID} from 'node:crypto';

const channelId=/^[1-9]\d{0,19}$/;
const msgId=/^[1-9]\d{0,9}$/;
const hash=/^[a-f0-9]{64}$/;
const integer=n=>Number.isSafeInteger(n)&&n>=0;
const plain=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
const own=(value,key)=>Object.prototype.hasOwnProperty.call(value,key);
export function validateTelegramNewsCheckpoint(value){
  if(!plain(value)||value.version!==1||!plain(value.channels)||Object.keys(value.channels).length>500)
    throw new Error('Invalid Telegram news checkpoint');
  const channels={};
  for(const [id,row] of Object.entries(value.channels)){
    if(!channelId.test(id)||!plain(row)||!own(row,'cursor')||
      (row.cursor!==null&&(!integer(row.cursor)||row.cursor>2147483647))||
      !plain(row.recent)||Object.keys(row.recent).length>10000)throw new Error('Invalid Telegram news channel checkpoint');
    const recent={};
    for(const [mid,entry] of Object.entries(row.recent)){
      if(!msgId.test(mid)||Number(mid)>2147483647||!plain(entry)||!integer(entry.changedAt)||
        !Array.isArray(entry.hashes)||entry.hashes.length<1||entry.hashes.length>4||
        !entry.hashes.every(x=>typeof x==='string'&&hash.test(x)))throw new Error('Invalid Telegram news revision checkpoint');
      recent[mid]={changedAt:entry.changedAt,hashes:[...new Set(entry.hashes)]};
    }
    let bootstrap;
    if(own(row,'bootstrap')){
      const b=row.bootstrap;
      if(!plain(b)||!integer(b.untilId)||b.untilId>2147483647||b.untilId<=(row.cursor??0)||
        !integer(b.cutoffAt))throw new Error('Invalid initial history checkpoint');
      bootstrap={untilId:b.untilId,cutoffAt:b.cutoffAt};
    }
    channels[id]={cursor:row.cursor,recent,...(bootstrap?{bootstrap}:{})};
  }
  return {version:1,channels};
}

/** Atomic local checkpoint. Only numeric IDs/timestamps and message digests are retained. */
export function createTelegramNewsStateStore(file,{maxBytes=32*1024*1024}={}){
  if(typeof file!=='string'||!file||!Number.isSafeInteger(maxBytes)||maxBytes<1024)throw new TypeError('Invalid checkpoint configuration');
  return {
    async read(){
      try{
        const info=await stat(file);
        if(info.size>maxBytes)throw new Error('Telegram news checkpoint too large');
        return validateTelegramNewsCheckpoint(JSON.parse(await readFile(file,'utf8')));
      }catch(error){
        if(error.code==='ENOENT')return {version:1,channels:{}};
        // Corruption or access failure must not silently erase the durable cursor.
        throw error;
      }
    },
    async save(value){
      const encoded=JSON.stringify(validateTelegramNewsCheckpoint(value))+'\n';
      if(Buffer.byteLength(encoded)>maxBytes)throw new Error('Telegram news checkpoint too large');
      await mkdir(dirname(file),{recursive:true});
      const tmp=file+'.'+randomUUID()+'.tmp';
      let handle;
      try{
        handle=await open(tmp,'wx',0o600);
        await handle.writeFile(encoded,'utf8');
        await handle.sync();
        await handle.close();handle=null;
        await rename(tmp,file);
      }finally{
        if(handle)await handle.close().catch(()=>{});
        await unlink(tmp).catch(()=>{});
      }
    },
  };
}
