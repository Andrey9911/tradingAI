import WebSocket from 'ws';
import {createFootprintStream} from '../../../extension/footprint/socket.mjs';
import {validSpec} from '../../../extension/footprint/aggregate.mjs';
import {orderFlowStore} from '../orderFlowStore.mjs';

/**
 * Server-only pool. One Bybit-linear physical stream per symbol; owners
 * choose distinct aggregate chart views without opening duplicate sockets.
 * Released owners cannot stop another owner's stream. Batches follow the
 * existing Order Flow schema/quota and are serialized independently per stream.
 */
export function createSharedFlowPool({streamFactory=createFootprintStream,WebSocketImpl=WebSocket,
  store=orderFlowStore,maxSymbols=4}={}){
  const entries=new Map();
  function newEntry(symbol){
    return {symbol,stream:streamFactory(),owners:new Map(),pending:Promise.resolve(),saved:null,
      saveError:null,retainedFrames:null};
  }
  function save(entry,flow){
    if(!flow?.frames?.length)return entry.pending;
    const job=entry.pending.then(async()=>{
      const key=flow.symbol+':'+flow.startedAt;
      const after=entry.saved?.key===key?entry.saved.endMs:0;
      const frames=flow.frames.filter(f=>f.endMs>after);
      if(!frames.length&&entry.saved?.key===key&&entry.saved.status===flow.status)return;
      try{
        const {symbol,exchange,market,volumeUnit,startedAt,status,reason}=flow;
        for(let i=0;i<Math.max(1,frames.length);i+=60){
          const part=frames.slice(i,i+60);
          const result=await store.append({symbol,exchange,market,volumeUnit,startedAt,status,reason,frames:part});
          entry.retainedFrames=result?.frames??null;
          entry.saved={key,endMs:part.at(-1)?.endMs??after,status};
        }
        entry.saveError=null;
      }catch{entry.saveError='Не удалось сохранить историю Order Flow.';}
    });
    entry.pending=job.catch(()=>{entry.saveError='Не удалось сохранить историю Order Flow.';});
    return entry.pending;
  }
  function closeEntry(entry){
    entry.stream.stop();
    const flow=entry.stream.state().flow;
    return save(entry,flow);
  }
  function startPhysical(entry,interval){
    const intervals=[...new Set(entry.owners.values())];
    const state=entry.stream.state(interval);
    // Expired/degraded sessions are never joined into a false continuous CVD.
    if(state.flow)void closeEntry(entry);
    entry.stream.start(entry.symbol,interval,{WebSocketImpl,intervals});
  }
  function forOwner(owner){
    if(typeof owner!=='string'||!owner||owner.length>100)throw new TypeError('Invalid owner');
    let active=null,last=null;
    return {
      start(symbol,intervalMin){
        if(!validSpec(symbol,intervalMin))throw new RangeError('Invalid footprint spec');
        if(active&&active.entry.symbol!==symbol)this.stop();
        let entry=entries.get(symbol);
        if(!entry){
          if(entries.size>=maxSymbols)throw new RangeError('Shared flow symbol limit');
          entry=newEntry(symbol);entries.set(symbol,entry);
        }
        if(entry.owners.has(owner)&&active?.entry!==entry)throw new Error('Owner already held');
        const prior=entry.owners.get(owner);
        entry.owners.set(owner,intervalMin);
        try{
          const state=entry.stream.state(intervalMin);
          if(state.status==='LIVE'&&state.flow?.status!=='INSUFFICIENT_DATA'||state.status==='CONNECTING'){
            entry.stream.addInterval(intervalMin);
          }else startPhysical(entry,intervalMin);
          if(prior!=null&&prior!==intervalMin&&![...entry.owners.values()].includes(prior))entry.stream.removeInterval(prior);
          active={entry,intervalMin};last=null;
        }catch(error){
          if(prior==null)entry.owners.delete(owner);else entry.owners.set(owner,prior);
          if(!entry.owners.size){void closeEntry(entry);entries.delete(symbol);}
          throw error;
        }
      },
      stop(){
        if(!active)return;
        const {entry,intervalMin}=active;
        active=null;entry.owners.delete(owner);
        if(!entry.owners.size){
          void closeEntry(entry);entries.delete(entry.symbol);
          last={entry,state:entry.stream.state(intervalMin)};
        }else{
          const state=entry.stream.state(intervalMin);
          last={entry,state:{...state,status:'STOPPED'}};
          void save(entry,state.flow);
          if(![...entry.owners.values()].includes(intervalMin))entry.stream.removeInterval(intervalMin);
        }
      },
      state(){
        const entry=active?.entry??last?.entry;
        return {...(active?entry.stream.state(active.intervalMin):last?.state??{status:'IDLE'}),
          saveError:entry?.saveError??null,retainedFrames:entry?.retainedFrames??null};
      },
      persist(){
        if(active)return save(active.entry,active.entry.stream.state(active.intervalMin).flow);
        return last?.entry.pending??Promise.resolve();
      }
    };
  }
  return {forOwner,status:()=>[...entries.values()].map(e=>({symbol:e.symbol,owners:[...e.owners.keys()],status:e.stream.state().status,
    saveError:e.saveError,retainedFrames:e.retainedFrames}))};
}
