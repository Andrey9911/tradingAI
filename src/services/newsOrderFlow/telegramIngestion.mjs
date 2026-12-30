import {createHash} from 'node:crypto';

const channelIdOf=value=>{
  const id=String(value??'');
  return /^[1-9]\d{0,19}$/.test(id)?id:null;
};
const messageIdOf=value=>Number.isSafeInteger(value)&&value>0&&value<=2147483647?value:null;
const timestampOf=value=>{
  const n=Number(value instanceof Date?value.getTime():value);
  if(!Number.isFinite(n)||n<=0)return null;
  // GramJS uses Unix seconds; accept milliseconds from fixtures as well.
  return Math.trunc(value instanceof Date||n>=1e12?n:n*1000);
};
const digest=text=>createHash('sha256').update(text).digest('hex');
const blank=()=>({cursor:null,recent:{}});
const clampInt=(n,fallback,min,max)=>Number.isInteger(n)&&n>=min&&n<=max?n:fallback;
const isConnectionError=error=>/disconnect|connection|socket|timeout|ECONNRESET|EPIPE/i.test(String(error?.code||error?.message||''));
const floodSeconds=error=>{
  const n=Number(error?.seconds);
  return Number.isFinite(n)&&n>=0&&(/FLOOD/i.test(String(error?.errorMessage||error?.message||''))||error?.name==='FloodWaitError')?n:null;
};

export function normalizeTelegramNewsMessage(message, channel, {receivedAt=Date.now(), kind='NEW', history=false}={}) {
  const channelId=channelIdOf(channel?.channelId);
  const peerId=channelIdOf(message?.peerId?.channelId);
  const messageId=messageIdOf(message?.id);
  const empty=history&&message?.className==='MessageEmpty';
  const publishedAt=empty?receivedAt:timestampOf(message?.date);
  const editedAt=timestampOf(message?.editDate);
  if(!channelId||!messageId||!publishedAt||!Number.isFinite(receivedAt)||(!history&&message?.out)||
    // In history we explicitly queried the verified channel entity. In live events
    // require the actual channel peer; never infer identity from text/forward.
    (!history&&!peerId)||(message?.peerId&&!peerId)||(peerId&&peerId!==channelId)||publishedAt>receivedAt+60000||
    (editedAt!==null&&(editedAt<publishedAt||editedAt>receivedAt+60000)))return null;
  const raw=message?.out||empty?'':typeof message?.message==='string'?message.message:typeof message?.text==='string'?message.text:'';
  const text=raw.trim().slice(0,8192);
  const sourceHash=digest(raw.trim());
  const username=String(channel.username||channel.handle||'').replace(/^@/,'');
  const sourceUrl=/^[A-Za-z0-9_]{3,}$/.test(username)&&!/^\d+$/.test(username)
    ?'https://t.me/'+username+'/'+messageId:null;
  return {channelId,messageId,publishedAt,receivedAt,editedAt,text,channel:channel.handle||channel.channelId,
    sourceUrl,kind:kind==='EDIT'||editedAt!==null?'EDIT':'NEW',
    idempotencyKey:channelId+':'+messageId+':'+sourceHash,sourceHash};
}

/**
 * Read-only Telegram updates, with one shared manager connection and bounded,
 * durable history cursor. The async sink must use idempotencyKey; a crash between
 * externally committing a sink and checkpointing can produce at-least-once delivery.
 */
export function createTelegramNewsIngestion({
  manager,listChannels,resolveChannel,createNewMessageEvent,createEditedMessageEvent,
  store,onPost,canRun=async()=>true,clock=Date.now,
  schedule=(fn,ms)=>setTimeout(fn,ms),cancel=clearTimeout,
  reconcileEveryMs=60000,editSweepEveryMs=600000,pageSize=50,editTail=20,
  maxChannelsPerSweep=8,maxQueue=500,maxRecent=1000,maxChannels=100,
  initialLookbackMs=15*60000,onError=()=>{},
}={}) {
  if(typeof manager?.runPersistentAction!=='function'||typeof listChannels!=='function'||
    typeof resolveChannel!=='function'||typeof createNewMessageEvent!=='function'||
    typeof createEditedMessageEvent!=='function'||typeof store?.read!=='function'||
    typeof store?.save!=='function'||typeof onPost!=='function')throw new TypeError('Telegram news dependencies missing');
  reconcileEveryMs=clampInt(reconcileEveryMs,60000,1000,3600000);
  editSweepEveryMs=clampInt(editSweepEveryMs,600000,1000,86400000);
  pageSize=clampInt(pageSize,50,1,100); editTail=clampInt(editTail,20,0,100);
  maxChannelsPerSweep=clampInt(maxChannelsPerSweep,8,1,100);
  maxQueue=clampInt(maxQueue,500,1,10000);
  maxRecent=clampInt(maxRecent,1000,1,10000);
  maxChannels=clampInt(maxChannels,100,1,500);
  initialLookbackMs=clampInt(initialLookbackMs,900000,0,86400000);

  let running=false,ready=false,generation=0,timer=null,installation=null,state={version:1,channels:{}};
  let channels=new Map(),rotation=0,reconcilePromise=null,draining=null,serial=Promise.resolve(),startup=null;
  let nextAllowedAt=0,failures=0,lastEditSweep=new Map(),controller=null;
  const queue=[];
  const tokens=new WeakMap();
  const stats={received:0,delivered:0,duplicates:0,overflow:0,recovered:0,errors:0,
    lastReceivedAt:null,lastSuccessfulReconcileAt:null,lastLiveReceiptLagMs:null,lastDeliveryLagMs:null,historyRequests:0,lastError:null};

  function report(code,error){
    stats.errors++;stats.lastError=code;
    // Do not log message contents, entity metadata, credentials or raw MTProto errors.
    try{onError({code,retryAfterMs:Math.max(0,nextAllowedAt-clock()),name:String(error?.name||'Error')});}catch{}
  }
  function detach(){
    const old=installation;installation=null;
    try{old?.detach();}catch(error){report('HANDLER_REMOVE',error);}
  }
  async function selected(){
    const rows=await listChannels();
    if(!Array.isArray(rows))throw new Error('Invalid channel list');
    const map=new Map();
    for(const channel of rows) {
      const id=channelIdOf(channel?.channelId);
      if(!id)continue;
      if(!map.has(id)&&map.size>=maxChannels)throw new Error('Selected channel limit exceeded');
      map.set(id,channel);
    }
    return map;
  }

  // Every commit is serialized. Preserve entries ahead of the history cursor
  // where possible. Retain several hashes for edits sharing one server second.
  async function processOne(post,{advance=false,initial=false,epoch=generation}={}){
    if(!running||epoch!==generation||!post)return false;
    const available=await selected();
    if(!running||epoch!==generation||!available.has(post.channelId))return false;
    const current=state.channels[post.channelId]||blank();
    const itemKey=String(post.messageId);
    const previous=current.recent[itemKey];
    const changedAt=post.editedAt??post.publishedAt;
    const duplicate=previous&&(previous.changedAt>changedAt||previous.hashes.includes(post.sourceHash));
    const historicalNew=post.kind==='NEW'&&current.cursor!==null&&post.messageId<=current.cursor&&!previous;
    const oldInitial=(initial&&post.publishedAt<clock()-initialLookbackMs)||
      (current.bootstrap&&post.messageId<=current.bootstrap.untilId&&post.publishedAt<current.bootstrap.cutoffAt);
    const emit=Boolean(post.text&&!duplicate&&!historicalNew&&!oldInitial);
    if(emit) {
      // The sink receives bounded, normalized content, not a GramJS message/client.
      const {sourceHash,...news}=post;
      await onPost(news,{signal:controller?.signal});
      stats.delivered++;
      stats.lastDeliveryLagMs=Math.max(0,clock()-post.publishedAt);
      if(advance)stats.recovered++;
    } else if(duplicate||historicalNew)stats.duplicates++;
    if(!advance&&!emit&&!post.text)return false;
    if(!advance&&!emit&&(duplicate||historicalNew||oldInitial))return false;
    if(!running||epoch!==generation)return false;
    const nextRecent={...current.recent};
    if(!previous||(!duplicate&&!historicalNew)){
      nextRecent[itemKey]={changedAt,hashes:[...new Set([...(previous?.hashes||[]),post.sourceHash])].slice(-4)};
    }
    const cursor=advance?Math.max(current.cursor??0,post.messageId):current.cursor;
    const ids=Object.keys(nextRecent).sort((a,b)=>{
      const ap=Number(a)>(cursor??0),bp=Number(b)>(cursor??0);
      return Number(bp)-Number(ap)||Number(b)-Number(a);
    });
    for(const id of ids.slice(maxRecent))delete nextRecent[id];
    const bootstrap=current.bootstrap&&cursor<current.bootstrap.untilId?current.bootstrap:undefined;
    const next={version:1,channels:{...state.channels,[post.channelId]:{cursor,recent:nextRecent,...(bootstrap?{bootstrap}:{})}}};
    // Remove deselected channels only when over limit; retain normal restart cursors.
    for(const id of Object.keys(next.channels)){
      if(Object.keys(next.channels).length<=maxChannels)break;
      if(!available.has(id))delete next.channels[id];
    }
    await store.save(next);
    state=next;
    return emit;
  }
  function serialize(post,options){
    const task=serial.then(()=>processOne(post,options));
    serial=task.catch(()=>{});
    return task;
  }
  function drain(epoch){
    if(draining)return draining;
    draining=(async()=>{
      while(running&&epoch===generation&&queue.length){
        const post=queue.shift();
        try{await serialize(post,{epoch});}
        catch(error){report('SINK_OR_CHECKPOINT',error);}
      }
    })().finally(()=>{draining=null; if(running&&queue.length)drain(generation);});
    return draining;
  }
  function install(client,epoch){
    let token=tokens.get(client);
    if(!token){token={};tokens.set(client,token);}
    if(installation?.token===token)return;
    detach();
    const newBuilder=createNewMessageEvent(), editBuilder=createEditedMessageEvent();
    const handler=kind=>event=>{
      if(!running||epoch!==generation||installation?.token!==token)return;
      const message=event?.message;
      const id=channelIdOf(message?.peerId?.channelId),channel=channels.get(id);
      // Do not read unrelated peers' text or keep raw updates.
      if(!channel)return;
      const post=normalizeTelegramNewsMessage(message,channel,{receivedAt:clock(),kind});
      if(!post||!post.text)return;
      stats.received++;stats.lastReceivedAt=post.receivedAt;
      stats.lastLiveReceiptLagMs=Math.max(0,post.receivedAt-post.publishedAt);
      if(queue.length>=maxQueue){stats.overflow++;stats.lastError='QUEUE_OVERFLOW';return;}
      queue.push(post);
      void drain(epoch);
    };
    const newHandler=handler('NEW'),editHandler=handler('EDIT');
    const cleanup=()=>{
      // GramJS's removeEventHandler is synchronous local registry removal.
      // No client RPC or lifecycle operation outside runPersistentAction.
      client.removeEventHandler(newHandler,newBuilder);
      client.removeEventHandler(editHandler,editBuilder);
    };
    try{
      client.addEventHandler(newHandler,newBuilder);
      client.addEventHandler(editHandler,editBuilder);
    }catch(error){cleanup();throw error;}
    installation={token,detach:cleanup,entities:new Map()};
    lastEditSweep.clear();
  }

  async function fetchHistory(epoch){
    const selectedChannels=await selected();
    if(!running||epoch!==generation)return [];
    channels=selectedChannels;
    for(const id of lastEditSweep.keys())if(!channels.has(id))lastEditSweep.delete(id);
    if(!channels.size){detach();return [];}
    if(!(await canRun())){detach();stats.lastError='NO_EXISTING_SESSION';return [];}
    if(!running||epoch!==generation)return [];
    const list=[...channels.values()];
    rotation%=list.length;
    const batch=Array.from({length:Math.min(maxChannelsPerSweep,list.length)},(_,i)=>list[(rotation+i)%list.length]);
    rotation=(rotation+batch.length)%list.length;
    const fetched=[];
    await manager.runPersistentAction(async client=>{
      if(!running||epoch!==generation)return;
      install(client,epoch);
      for(const id of installation.entities.keys())if(!channels.has(id))installation.entities.delete(id);
      for(const channel of batch){
        if(!running||epoch!==generation)break;
        const id=channelIdOf(channel.channelId);
        let cached=installation.entities.get(id);
        const handle=String(channel.handle||channel.username||id);
        try{
          if(!cached||cached.handle!==handle){
            const entity=await resolveChannel(client,channel);
            const entityType=String(entity?.className||entity?.constructor?.name||'');
            if(channelIdOf(entity?.id)!==id||entityType!=='Channel'){
              report('CHANNEL_ID_MISMATCH',null);continue;
            }
            cached={entity,handle};installation.entities.set(id,cached);
          }
          if(!running||epoch!==generation)break;
          const cursor=state.channels[id]?.cursor??null;
          const receivedAt=clock();
          // Initial bounded snapshot, then oldest-first after durable cursor. No
          // cursor advancement to newest just because an event arrived.
          stats.historyRequests++;
          const page=cursor===null
            ?await client.getMessages(cached.entity,{limit:pageSize})
            :await client.getMessages(cached.entity,{minId:cursor,reverse:true,limit:pageSize});
          if(!Array.isArray(page))throw new Error('Invalid history response');
          const pagePosts=page.map(message=>normalizeTelegramNewsMessage(message,channel,{receivedAt:clock(),history:true}))
            .filter(Boolean).filter(post=>cursor===null||post.messageId>cursor)
            .sort((a,b)=>a.messageId-b.messageId);
          // If a valid numeric ID cannot be normalized, do not advance across it
          // (except ordinary service messages with valid date but no text).
          const bad=page.some(message=>{
            const mid=messageIdOf(message?.id);
            return !mid||((cursor===null||mid>cursor)&&!pagePosts.some(post=>post.messageId===mid));
          });
          if(bad){report('HISTORY_INVALID_MESSAGE',null);continue;}
          fetched.push({posts:pagePosts,advance:true,initial:cursor===null,
            ...(cursor===null?{bootstrapChannelId:id,baseCursor:pagePosts.length?pagePosts[0].messageId-1:0,
              bootstrap:pagePosts.length?{untilId:pagePosts.at(-1).messageId,cutoffAt:receivedAt-initialLookbackMs}:null}:{})});
          if(cursor!==null&&editTail>0&&(lastEditSweep.get(id)??-Infinity)+editSweepEveryMs<=receivedAt){
            stats.historyRequests++;
            const tail=await client.getMessages(cached.entity,{limit:editTail});
            const edits=Array.from(tail||[]).map(message=>normalizeTelegramNewsMessage(message,channel,{receivedAt:clock(),kind:'EDIT',history:true}))
              .filter(post=>post&&post.editedAt!==null&&post.messageId<=cursor);
            fetched.push({posts:edits,advance:false,initial:false,editChannelId:id,editSweepAt:receivedAt});
          }
        }catch(error){
          if(floodSeconds(error)!==null||isConnectionError(error)||!client.connected)throw error;
          report('CHANNEL_HISTORY',error);
        }
      }
    },{retryFloodWait:false});
    return fetched;
  }

  function reconcile(){
    if(!running||!ready||clock()<nextAllowedAt)return Promise.resolve(status());
    if(reconcilePromise)return reconcilePromise.then(()=>status());
    const epoch=generation;
    reconcilePromise=(async()=>{
      try{
        const errorsBefore=stats.errors;
        const batches=await fetchHistory(epoch);
        for(const batch of batches){
          if(!running||epoch!==generation)break;
          if(batch.bootstrapChannelId){
            // Freeze the first bounded page's lower boundary before any sink
            // operation. A failed sink must retry the same oldest ID even if
            // many publications arrive before the next sweep.
            const id=batch.bootstrapChannelId;
            const task=serial.then(async()=>{
              if(!running||epoch!==generation||state.channels[id]?.cursor!=null)return;
              const available=await selected();
              if(!running||epoch!==generation||!available.has(id))return;
              const next={version:1,channels:{...state.channels,[id]:{cursor:batch.baseCursor,
                recent:state.channels[id]?.recent||{},...(batch.bootstrap?{bootstrap:batch.bootstrap}:{})}}};
              for(const key of Object.keys(next.channels)){
                if(Object.keys(next.channels).length<=maxChannels)break;
                if(!available.has(key))delete next.channels[key];
              }
              await store.save(next);state=next;
            });
            serial=task.catch(()=>{});
            try{await task;}catch(error){report('CHECKPOINT',error);continue;}
          }
          let completed=true;
          for(const post of batch.posts||[]){
            if(!running||epoch!==generation){completed=false;break;}
            try{await serialize(post,{advance:batch.advance,initial:batch.initial,epoch});}
            catch(error){completed=false;report('HISTORY_SINK_OR_CHECKPOINT',error);break;}
          }
          if(completed&&batch.editChannelId)lastEditSweep.set(batch.editChannelId,batch.editSweepAt);
        }
        if(running&&epoch===generation){
          failures=0;nextAllowedAt=0;
          if(batches.length&&stats.errors===errorsBefore)stats.lastSuccessfulReconcileAt=clock();
        }
      }catch(error){
        if(!running||epoch!==generation)return;
        failures=Math.min(10,failures+1);
        const flood=floodSeconds(error);
        const backoff=Math.min(900000,reconcileEveryMs*2**Math.min(5,failures-1));
        nextAllowedAt=clock()+Math.max(backoff,flood===null?0:(flood+1)*1000);
        if(isConnectionError(error))detach();
        report(flood===null?'RECONCILE_FAILURE':'FLOOD_WAIT',error);
      }
    })().finally(()=>{reconcilePromise=null;});
    return reconcilePromise.then(()=>status());
  }
  function arm(epoch){
    if(!running||epoch!==generation||timer!==null)return;
    const delay=Math.max(reconcileEveryMs,nextAllowedAt-clock());
    timer=schedule(async()=>{
      timer=null;
      if(!running||epoch!==generation)return;
      await reconcile();
      arm(epoch);
    },Math.min(2147483647,delay));
    timer?.unref?.();
  }
  function status(){
    return {running,selectedChannels:channels.size,queueSize:queue.length,listening:Boolean(installation),
      draining:Boolean(draining),reconciling:Boolean(reconcilePromise),nextAllowedAt,...stats};
  }
  function start(){
    if(startup)return startup;
    if(running)return Promise.resolve(status());
    if(reconcilePromise||draining)throw new Error('Previous Telegram news run still settling');
    running=true;const epoch=++generation;controller=new AbortController();
    startup=(async()=>{
      try{
        const saved=await store.read();
        if(!running||epoch!==generation)return status();
        state=saved;ready=true;await reconcile();arm(epoch);
        return status();
      }catch(error){
        if(epoch===generation){running=false;detach();report('START_FAILURE',error);}
        throw error;
      }
    })().finally(()=>{startup=null;});
    return startup;
  }
  async function stop(){
    running=false;ready=false;generation++;
    controller?.abort();controller=null;
    if(timer!==null){cancel(timer);timer=null;}
    detach();queue.length=0;channels.clear();lastEditSweep.clear();
    // In-flight Telegram RPC cannot be cancelled by this adapter. It checks
    // generation before any next action; shutdown of the manager is external.
    return status();
  }
  async function waitForIdle(){
    await startup;await reconcilePromise;await draining;await serial;
  }
  return {start,stop,reconcile,status,waitForIdle};
}
