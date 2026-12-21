import { createFootprint, validSpec } from './aggregate.mjs';
let run=null;
export function stopFootprint() {
  if(!run)return;
  run.connected=false;
  clearInterval(run.heartbeat);
  clearTimeout(run.expiry);
  if(run.socket.readyState<2) run.socket.close(1000);
}
export function startFootprint(symbol,intervalMin) {
  if(!validSpec(symbol,intervalMin)) throw new Error('Введи пару Bybit USDT, например BTCUSDT.');
  stopFootprint();
  const socket=new WebSocket('wss://stream.bybit.com/v5/public/linear');
  const current=run={socket,book:null,connected:false,symbol,intervalMin};
  const topic='publicTrade.'+symbol;
  socket.onopen=()=>socket.send(JSON.stringify({op:'subscribe',args:[topic]}));
  socket.onmessage=({data})=>{
    if(current!==run || socket.readyState!==1 || typeof data!=='string')return;
    let m;
    try{m=JSON.parse(data);}catch{return;}
    if(m.op==='subscribe'){
      if(m.success!==true){stopFootprint();return;}
      current.book=createFootprint(symbol,intervalMin,Date.now());
      current.connected=true;
    }
    if(m.topic===topic && Array.isArray(m.data) && current.connected)
      for(const row of m.data) current.book.add(row);
  };
  socket.onclose=()=>{current.connected=false;clearInterval(current.heartbeat);clearTimeout(current.expiry);};
  socket.onerror=()=>{if(current===run)stopFootprint();};
  current.heartbeat=setInterval(()=>{if(socket.readyState===1)socket.send(JSON.stringify({op:'ping'}));},20000);
  current.expiry=setTimeout(()=>{if(run===current)stopFootprint();},15*60*1000);
}
export function footprintState() {
  return {symbol:run?.symbol,intervalMin:run?.intervalMin, status:!run?'IDLE':run.connected?'LIVE':run.socket.readyState<2?'CONNECTING':'STOPPED',
    snapshot:run?.book?.snapshot(run.connected)??null};
}
