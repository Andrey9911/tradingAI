import {calculateFlowView} from './flowWorker.mjs';
const $=id=>document.getElementById(id);
const fmt=x=>Number.isFinite(x)?Number(x.toPrecision(5)).toLocaleString('ru-RU'):'—';
const canvases=['flowMarket','flowVelocity','flowDelta','flowAcceleration','flowCvd'].map($);
const colors={buy:'#86efac',sell:'#fda4af',blue:'#7dd3fc',fg:'#a8bad4',grid:'#2e405b'};
const label={BUY_ABSORPTION:'Поглощение покупок',SELL_ABSORPTION:'Поглощение продаж',BUY_EXHAUSTION:'Затухание покупок',SELL_EXHAUSTION:'Затухание продаж',DOMINANCE_SHIFT_TO_SELL:'Доминирование продавцов',DOMINANCE_SHIFT_TO_BUY:'Доминирование покупателей',LIQUIDITY_REFILL:'Признаки пополнения',LIQUIDITY_REMOVAL:'Признаки снятия',LIQUIDITY_CONSUMPTION:'Признаки исполнения',LOW_MARKET_ACTIVITY:'Слабая активность',UNKNOWN:'Причина не установлена',BUY_PRESSURE_ACCELERATION:'Ускорение покупок',SELL_PRESSURE_ACCELERATION:'Ускорение продаж',PRICE_DELTA_DIVERGENCE:'Расхождение цены и дельты',STACKED_IMBALANCE:'Стековый дисбаланс'};
let historyMode=false,session=null,live=null,cursor=null,view=[],metrics=[],timeline=[];
let worker=null,requestId=0,busy=false,queued=null;
const findBucket=ms=>view.findIndex(f=>ms!=null&&ms>=f.startMs&&ms<f.endMs);
const time=ms=>new Date(ms).toLocaleTimeString('ru-RU',{hour:'2-digit',minute:'2-digit'});
const usable=f=>f.quality==='OBSERVED'||f.quality==='PARTIAL';
if(typeof Worker==='function'){
  try{
    worker=new Worker(new URL('./flowWorker.mjs',import.meta.url),{type:'module'});
    worker.onmessage=({data})=>{busy=false;if(data.id===requestId){if(data.error)$('flowStatus').textContent=data.error;else{view=data.view;metrics=data.metrics;timeline=data.timeline;draw();renderEvents();}}if(queued){const next=queued;queued=null;dispatch(next);}};
    worker.onerror=()=>{worker?.terminate();worker=null;busy=false;queued=null;$('flowStatus').textContent='Worker недоступен. Перезапустите окно расширения.';};
  }catch{worker=null;}
}
/** One in-flight calculation and a latest-only pending view prevent queued renders. */
function dispatch(payload){
  if(worker){if(busy){queued=payload;return;}busy=true;worker.postMessage(payload);return;}
  // Small bounded fallback used by the offline DOM harness and older runtimes.
  const result=calculateFlowView(payload);view=result.view;metrics=result.metrics;timeline=result.timeline;draw();renderEvents();
}

/** Preserve missing values and never smooth across gaps. */
function ema(values,alpha){
  let p=null;return values.map(x=>{if(!Number.isFinite(x)){p=null;return null;}p=p==null?x:alpha*x+(1-alpha)*p;return p;});
}
/** Reuse one horizontal scale for all chart panels. */
function panel(canvas,min,max){
  const g=canvas.getContext('2d'),w=canvas.width,h=canvas.height,L=64,R=w-10,T=10,B=h-24;
  if(!Number.isFinite(min)||!Number.isFinite(max)){min=0;max=1;}
  if(min===max){min-=Math.max(1,Math.abs(min)*0.00001);max+=Math.max(1,Math.abs(max)*0.00001);}
  const x=i=>L+(i+.5)*(R-L)/Math.max(view.length,1),y=v=>B-(v-min)/(max-min)*(B-T);
  g.clearRect(0,0,w,h);g.fillStyle='#0b1425';g.fillRect(0,0,w,h);g.font='17px system-ui';g.lineWidth=1;
  for(let i=0;i<4;i++){const n=min+(max-min)*i/3;g.strokeStyle=colors.grid;g.beginPath();g.moveTo(L,y(n));g.lineTo(R,y(n));g.stroke();g.fillStyle=colors.fg;g.fillText(fmt(n),3,y(n)+5);}
  if(view.length){g.fillText(time(view[0].startMs),L,h-4);g.textAlign='right';g.fillText(time(view.at(-1).endMs),R,h-4);g.textAlign='left';}
  const sampleX=(i,atEnd=false)=>{
    const f=view[i];
    if(!f||!Number.isFinite(f.actualStartMs)||!Number.isFinite(f.actualEndMs))return x(i);
    const ms=atEnd?f.actualEndMs-.5*1000:(f.actualStartMs+f.actualEndMs)/2;
    return L+(i+(ms-f.startMs)/(f.endMs-f.startMs))*(R-L)/Math.max(view.length,1);
  };
  return {g,w,h,L,R,T,B,x,y,sampleX};
}
/** Only contiguous observed time may be connected. Partial/estimated
 * segments use dashes and outlined markers; real gaps stay blank. */
function line(p,values,color,{atEnd=false,estimated=()=>false}={}){
  const {g,y,sampleX}=p;
  const x=i=>sampleX(i,atEnd),uncertain=i=>view[i].quality==='PARTIAL'||estimated(i);
  g.strokeStyle=color;g.lineWidth=2.2;
  values.forEach((v,i)=>{
    if(i===0||!Number.isFinite(v)||!Number.isFinite(values[i-1])||!usable(view[i])||!usable(view[i-1])||
      view[i-1].actualEndMs!==view[i].actualStartMs)return;
    g.setLineDash(uncertain(i)||uncertain(i-1)?[5,4]:[]);
    g.beginPath();g.moveTo(x(i-1),y(values[i-1]));g.lineTo(x(i),y(v));g.stroke();
  });
  g.setLineDash([]);
  values.forEach((v,i)=>{
    if(!Number.isFinite(v)||!usable(view[i]))return;
    g.beginPath();g.arc(x(i),y(v),3.2,0,Math.PI*2);
    if(uncertain(i)){g.strokeStyle=color;g.stroke();}
    else {g.fillStyle=color;g.fill();}
  });
}
/** Same UTC display bucket in each panel. */
function crosshair(p){
  const i=findBucket(cursor);if(i<0)return;
  p.g.strokeStyle='#e2e8f0';p.g.setLineDash([5,4]);p.g.beginPath();p.g.moveTo(p.x(i),p.T);p.g.lineTo(p.x(i),p.B);p.g.stroke();p.g.setLineDash([]);
}
function coverage(p){
  const step=(p.R-p.L)/Math.max(view.length,1);
  view.forEach((f,i)=>{
    if(f.quality==='OBSERVED')return;
    p.g.fillStyle=f.quality==='PARTIAL'?'#fbbf24':'#64748b';
    p.g.globalAlpha=.075;p.g.fillRect(p.x(i)-step/2,p.T,step,p.B-p.T);p.g.globalAlpha=1;
  });
}
/** Aggregate actual executions per display candle; L2 heat is its final observed snapshot. */
function market(){
  const heat=$('flowLayer').value==='heatmap';
  const levels=f=>heat?(f.bookEnd?[...f.bookEnd.bids,...f.bookEnd.asks].map(x=>x[0]):[]):f.levels.map(l=>l.price);
  const observedEvents=timeline.flatMap(a=>a.events).filter(e=>e.event!=='UNKNOWN'&&e.status==='OBSERVED'&&Number.isFinite(e.priceZone?.low)&&usable(view[findBucket(e.timestamp-1)]??{}));
  const px=[...view.flatMap(f=>[f.low,f.high,...levels(f)]),...observedEvents.map(e=>e.priceZone.low)].filter(Number.isFinite);
  const p=panel(canvases[0],px.length?Math.min(...px):0,px.length?Math.max(...px):1),g=p.g;
  coverage(p);
  const step=(p.R-p.L)/Math.max(view.length,1);
  const maxVol=Math.max(1,...view.flatMap(f=>heat?(f.bookEnd?[...f.bookEnd.bids,...f.bookEnd.asks].map(x=>x[1]):[]):f.levels.map(l=>l.buy+l.sell)));
  view.forEach((f,i)=>{
    if(!usable(f))return;
    const x=p.x(i);
    if(heat&&f.bookEnd)for(const [side,arr] of [['buy',f.bookEnd.bids],['sell',f.bookEnd.asks]])for(const [price,size] of arr){
      g.globalAlpha=Math.max(.08,Math.sqrt(size/maxVol)*.8);g.fillStyle=colors[side];g.fillRect(x-step/2,p.y(price)-2,Math.max(1,step),4);
    }
    if(!heat)for(const l of f.levels){g.globalAlpha=Math.max(.1,Math.sqrt((l.buy+l.sell)/maxVol));g.fillStyle=l.buy>=l.sell?colors.buy:colors.sell;g.fillRect(x-step/2,p.y(l.price)-2,Math.max(1,step),4);}
    g.globalAlpha=1;
    if(f.open!=null){
      const partial=f.quality==='PARTIAL';
      g.strokeStyle=partial?'#fbbf24':f.close>=f.open?colors.buy:colors.sell;g.fillStyle=g.strokeStyle;
      g.beginPath();g.moveTo(x,p.y(f.high));g.lineTo(x,p.y(f.low));g.stroke();
      const xx=x-Math.max(1,step*.25),yy=Math.min(p.y(f.open),p.y(f.close)),w=Math.max(2,step*.5),h=Math.max(2,Math.abs(p.y(f.open)-p.y(f.close)));
      if(partial)g.strokeRect(xx,yy,w,h);else g.fillRect(xx,yy,w,h);
    }
  });
  for(const e of observedEvents){const i=findBucket(e.timestamp-1);g.fillStyle='#fbbf24';g.beginPath();g.arc(p.x(i),p.y(e.priceZone.low),4,0,Math.PI*2);g.fill();}
  crosshair(p);
}
/** Draw synchronized velocity, acceleration and cumulative delta. */
function draw(){
  market();
  const a=Number($('flowSmooth').value);
  // Never smooth across missing, partial or estimated samples. Raw rates
  // and acceleration estimates remain inspectable.
  const accelerationEstimate=i=>metrics[i]?.accelerationKind!=='INTER_CANDLE_COMPLETE';
  const series=(key,acceleration=false)=>{
    const stable=(m,i)=>view[i].quality==='OBSERVED'&&(!acceleration||!accelerationEstimate(i));
    const values=metrics.map((m,i)=>stable(m,i)?m?.[key]??null:null);
    return ema(values,a).map((v,i)=>stable(metrics[i],i)?v:metrics[i]?.[key]??null);
  };
  const buy=series('buyVelocity'),sell=series('sellVelocity');
  let p=panel(canvases[1],0,Math.max(1,...[...buy,...sell].filter(Number.isFinite)));coverage(p);line(p,buy,colors.buy);line(p,sell,colors.sell);crosshair(p);
  const dv=series('deltaVelocity'),ba=series('buyAcceleration',true),sa=series('sellAcceleration',true);
  const dmax=Math.max(1,...dv.filter(Number.isFinite).map(Math.abs));p=panel(canvases[2],-dmax,dmax);coverage(p);line(p,dv,colors.blue);crosshair(p);
  const max=Math.max(1,...[...ba,...sa].filter(Number.isFinite).map(Math.abs));p=panel(canvases[3],-max,max);coverage(p);line(p,ba,colors.buy,{estimated:accelerationEstimate});line(p,sa,colors.sell,{estimated:accelerationEstimate});crosshair(p);
  const cvd=view.map(x=>x.cvd),cvdKnown=cvd.filter(Number.isFinite);p=panel(canvases[4],Math.min(0,...cvdKnown),Math.max(0,...cvdKnown));coverage(p);line(p,cvd,colors.blue,{atEnd:true});crosshair(p);
  const i=findBucket(cursor),f=view[i],m=metrics[i];
  const full=view.filter(x=>x.quality==='OBSERVED').length,partial=view.filter(x=>x.quality==='PARTIAL').length,gaps=view.length-full-partial;
  const hint=`TF ${view[0]?.timeframeSec?view[0].timeframeSec/60+'м':'—'} · полных ${full}, неполных ${partial}, пропусков ${gaps}. Жёлтый фон — неполная свеча; пунктир — частичные данные или оценка; разрыв — нет непрерывных данных.`;
  $('flowCursor').textContent=f?`${time(f.startMs)}–${time(f.endMs)} · ${f.observedSec}/${f.timeframeSec}с · ${f.quality} · Buy/sell ${fmt(f.buy)} / ${fmt(f.sell)} · CVD ${fmt(f.cvd)} · Δ/s ${fmt(m?.deltaVelocity)} · ускорение Buy/Sell ${fmt(m?.buyAcceleration)} / ${fmt(m?.sellAcceleration)}${m?.accelerationKind?(m.accelerationKind==='INTER_CANDLE_COMPLETE'?' (полные свечи)':m.accelerationKind==='INTER_SLICE_ESTIMATE'?' (оценка между наблюдаемыми частями)':' (оценка внутри наблюдаемой части)'):' (нет данных)'} · L2 ${f.bookCoverage}${f.levelsOmitted?' · скрыто уровней '+f.levelsOmitted:''}` : hint + ' Наведите на график.';
}
/** Render recent chronological events; clicking aligns all charts. */
function renderEvents(){
  const frag=document.createDocumentFragment(),all=timeline.flatMap(a=>a.events).filter(x=>x.event!=='UNKNOWN'||x.status==='INSUFFICIENT_DATA').slice(-14).reverse();
  for(const e of all){const b=document.createElement('button');b.type='button';b.className='flow-event';
    b.textContent=(label[e.event]??e.event)+' · '+e.status+' · '+e.score+'/100';
    const detail=document.createElement('small');detail.textContent=new Date(e.timestamp).toLocaleTimeString('ru-RU')+' · зона '+fmt(e.priceZone?.low)+' · '+e.evidence.join('; ')+' · качество '+e.dataQualityScore+'/100';b.append(detail);
    const alt=document.createElement('small');alt.textContent=[...e.contradictions,...e.alternativeCauses,...e.limitations].join('; ');b.append(alt);
    b.addEventListener('click',()=>{cursor=e.timestamp-1;refresh(true);});frag.append(b);
  }$('flowEvents').replaceChildren(frag);
}
/** Display TF and detector window are independent. The underlying data stays in seconds. */
function refresh(center=false){
  const frames=session?.frames??[],windowSec=Number($('flowWindow').value);
  const tf=Number($('flowTimeframe')?.value),zoom=Number($('flowZoom').value);
  const timeframeSec=[60,300,900].includes(tf)?tf:300,limit=[3,6,12,24].includes(zoom)?zoom:6;
  const tickSize=Number($('flowTick').value)||null;
  dispatch({id:++requestId,frames,windowSec,tickSize,timeframeSec,limit,centerMs:center?cursor:null});
}
export function renderFlow(data){
  live=data;
  if(!historyMode){session=live;refresh();}
}
export function initFlowView(send,spec){
  for(const id of ['flowWindow','flowSmooth','flowLayer','flowZoom','flowTick','flowTimeframe'])$(id)?.addEventListener('change',()=>refresh(true));
  for(const canvas of canvases)canvas.addEventListener('pointermove',ev=>{
    const rect=canvas.getBoundingClientRect(),x=(ev.clientX-rect.left)*canvas.width/rect.width,i=Math.floor((x-64)/(canvas.width-74)*view.length);
    cursor=view[Math.max(0,Math.min(view.length-1,i))]?.startMs??null;draw();
  });
  $('flowHistory').addEventListener('click',async()=>{try{const {data}=await send('LIVE_ORDER_FLOW_HISTORY',spec());historyMode=true;session=data.session;cursor=null;refresh();$('flowStatus').textContent=session?'История '+session.symbol:'Истории нет';}catch(e){$('flowStatus').textContent=e.message;}});
  $('flowLive').addEventListener('click',()=>{historyMode=false;session=live;cursor=null;refresh();});
  $('flowSave').addEventListener('click',async()=>{try{const r=await send('LIVE_ORDER_FLOW_SAVE');$('flowStatus').textContent=r.error??'Сохранение завершено.';}catch(e){$('flowStatus').textContent=e.message;}});
}
export function flowStatus(state){
  if(historyMode)return;
  $('flowStatus').textContent=state.flowSaveError??(state.flow?state.flow.status+' · '+(state.flow.reason??(state.flow.bookNeedsResync?'L2 вне синхронизации':'данные окна '+state.flow.frames.length)):'Ожидание L2 и сделок.');
}
