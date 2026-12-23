import { createFootprint, validSpec } from './aggregate.mjs';
import {createFlowCollector,normalizeBybitMessage} from './orderFlow/collector.mjs';
let run=null;
export function stopFootprint() {
  if(!run)return;
  run.connected=false;
  clearInterval(run.heartbeat);
  clearTimeout(run.expiry);
  clearTimeout(run.connectTimeout);
  clearInterval(run.flowTimer);
  run.flow?.invalidate('DISCONNECTED');
  if(run.socket.readyState<2) run.socket.close(1000);
}
export function startFootprint(symbol,intervalMin,{WebSocketImpl=globalThis.WebSocket}={}) {
  if(!validSpec(symbol,intervalMin)) throw new Error('Введи пару Bybit USDT, например BTCUSDT.');
  stopFootprint();
  const socket=new WebSocketImpl('wss://stream.bybit.com/v5/public/linear');
  const current=run={socket,book:null,flow:null,connected:false,symbol,intervalMin};
  const topic='publicTrade.'+symbol;
  socket.onopen=()=>{
    if(current!==run||socket.readyState!==1)return;
    current.flow=createFlowCollector({symbol,startedAt:Date.now()});
    socket.send(JSON.stringify({op:'subscribe',args:[topic,'orderbook.50.'+symbol]}));
  };
  socket.onmessage=({data})=>{
    if(current!==run || socket.readyState!==1 || typeof data!=='string')return;
    let m;
    try{m=JSON.parse(data);}catch{return;}
    if(current.flow&&current.socket.readyState===1){
      try{
        const receivedAt=Date.now(),events=normalizeBybitMessage(m,symbol,receivedAt);
        if(events.length)current.flow.ingest(events,receivedAt);
      }catch{current.flow.invalidate('INVALID_MESSAGE');}
    }
    if(m.op==='subscribe'){
      if(m.success!==true){if(!current.connected)stopFootprint();else current.flow?.invalidate('RESUBSCRIBE_FAILED');return;}
      if(!current.connected){current.book=createFootprint(symbol,intervalMin,Date.now());current.connected=true;clearTimeout(current.connectTimeout);}
      current.resyncPending=false;
    }
    if(m.op==='unsubscribe'&&current.resyncPending){
      if(m.success===true)socket.send(JSON.stringify({op:'subscribe',args:['orderbook.50.'+symbol]}));
      else {current.resyncPending=false;current.flow?.invalidate('RESUBSCRIBE_FAILED');}

    }
    if(m.topic===topic && Array.isArray(m.data) && current.connected)
      for(const row of m.data) current.book.add(row);
  };
  socket.onclose=()=>{current.connected=false;clearInterval(current.heartbeat);clearTimeout(current.expiry);clearTimeout(current.connectTimeout);clearInterval(current.flowTimer);current.flow?.invalidate('DISCONNECTED');};
  socket.onerror=()=>{if(current===run)stopFootprint();};
  current.heartbeat=setInterval(()=>{if(socket.readyState===1)socket.send(JSON.stringify({op:'ping'}));},20000);
  current.flowTimer=setInterval(()=>{
    if(current===run&&current.connected&&current.flow){
      current.flow.advance(Date.now());
      const now=Date.now(),state=current.flow.state();
      if(state.bookNeedsResync&&state.status==='OBSERVING'&&!current.resyncPending&&(current.resyncAttempts??0)<2&&now-(current.lastResync??0)>3000){
        current.resyncPending=true;current.resyncAttempts=(current.resyncAttempts??0)+1;current.lastResync=now;
        socket.send(JSON.stringify({op:'unsubscribe',args:['orderbook.50.'+symbol]}));
      }
      if(current.resyncPending&&now-current.lastResync>5000){current.resyncPending=false;current.flow.invalidate('RESUBSCRIBE_TIMEOUT');}
    }
  },250);
  current.connectTimeout=setTimeout(()=>{if(run===current&&!current.connected)stopFootprint();},15000);
  current.expiry=setTimeout(()=>{if(run===current)stopFootprint();},15*60*1000);
}
export function footprintState() {
  return {symbol:run?.symbol,intervalMin:run?.intervalMin, status:!run?'IDLE':run.connected?'LIVE':run.socket.readyState<2?'CONNECTING':'STOPPED',
    snapshot:run?.book?.snapshot(run.connected)??null,flow:run?.flow?.state()??null};
}
