import {renderFlow,initFlowView,flowStatus} from './flowView.mjs';
const $=id=>document.getElementById(id);
const send=(type,extra={})=>chrome.runtime.sendMessage({type,...extra}).then(reply=>{
  if(!reply?.ok)throw new Error(reply?.error??'Нет ответа от расширения.');
  return reply;
});
const status=text=>{$('liveStatus').textContent=text;};
const nf=new Intl.NumberFormat('ru-RU',{maximumSignificantDigits:12});
let display='stream', tickBusy=false;
function render(x,cached=false) {
  const frag=document.createDocumentFragment();
  for(const row of x?.rows??[]){
    const tr=document.createElement('tr');
    for(const [index,value] of [row.price,row.buy,row.sell,row.delta].entries()){
      const td=document.createElement('td');td.textContent=nf.format(value);
      if(index===3&&value!==0)td.className=value>0?'footprint-up':'footprint-down';
      tr.append(td);
    }
    frag.append(tr);
  }
  $('liveRows').replaceChildren(frag);
  const el=$('liveMeta');
  if(!x){el.textContent='';el.className='';return;}
  const dir=x.close>x.open?'UP':x.close<x.open?'DOWN':'FLAT';
  el.className=dir==='UP'?'footprint-up':dir==='DOWN'?'footprint-down':'';
  const arrow={UP:'↑',DOWN:'↓',FLAT:'→'}[dir];
  el.textContent=[(cached?'Кеш · ':'')+'Bybit '+x.symbol+' / '+x.intervalMin+'м',
    new Date(x.startMs).toLocaleString('ru-RU'),arrow+' O '+nf.format(x.open)+' · H '+nf.format(x.high)+' · L '+nf.format(x.low)+' · C '+nf.format(x.close),
    x.coverage==='PARTIAL'?'Неполная свеча':'Наблюдается с начала интервала'].join(' · ');
}
function spec(){return {symbol:$('livePair').value.trim().toUpperCase(),intervalMin:Number($('liveInterval').value)};}
async function refreshLink(){
  const b=$('refreshLink');b.disabled=true;
  const label=$('linkStatus');label.textContent='Проверяю связь с Telegram…';
  try {
    const {status}=await send('GET_EXTENSION_LINK_STATUS');
    label.textContent={OWNER_CHAT_OK:'Telegram: чат владельца доступен',OWNER_NOT_MATCHED:'Telegram: проверьте ID владельца',
      SERVER_NOT_CONFIGURED:'Telegram: OWNER_ID не настроен',CHAT_UNVERIFIED:'Сервер доступен, чат Telegram не подтверждён'}[status.telegram]??'Telegram не подтверждён';
  }catch(e){label.textContent='Связь не проверена: '+e.message;}finally{b.disabled=false;}
}
async function tick(){
  if(tickBusy||display!=='stream'||!$('live').classList.contains('active'))return;
  tickBusy=true;
  try {
    const {state}=await send('LIVE_FOOTPRINT_STATE');
    if(display!=='stream')return;
    if(state.watch){
      if($('livePair').value!==state.symbol)$('livePair').value=state.symbol;
      $('liveInterval').value=String(state.intervalMin);
      $('poiAtr').value=String(state.watch.approachAtr);
    }
    const w=state.watch,z=w?.near?.zone;
    $('poiDetails').textContent=w?[w.price?'Цена '+nf.format(w.price):'Цена пока неизвестна',
      z?z.timeframe+' · '+nf.format(z.low)+'–'+nf.format(z.high)+' · расстояние '+nf.format(w.near.distance):'Ключевые зоны: '+w.zoneCount,
      w.coverage.map(x=>x.timeframe+': '+(x.available?x.zones:'нет данных')).join(' / '),
      (w.phase==='COLLECTING'?'Поток: '+w.streamStatus:''),
      w.notification==='FAILED'?'Уведомление не подтверждено':w.notification==='SENT'?'Уведомление отправлено':'',w.error??''].filter(Boolean).join(' · '):'';
    if(state.symbol===spec().symbol&&state.intervalMin===spec().intervalMin){render(state.snapshot);renderFlow(state.flow);flowStatus(state);}
    const msg={LIVE:state.snapshot?'Сбор идёт · объём в базовой монете':'Сбор идёт · ждём сделки',
      ARMED:'Ожидание POI · только проверка цены каждые 30 сек',WAITING_DATA:'Ожидаем свежие данные и подтверждённые POI',COLLECTING:'POI рядом · запущен детальный поток',PAUSED:'Нет свежей цены · поток остановлен',COOLDOWN:'Лимит сбора достигнут; ждём выхода из зоны',CONNECTING:'Подключаюсь к публичному потоку…',STOPPED:'Сбор остановлен. Нажми «Начать сбор» для нового сеанса.'};
    status(msg[state.status]??'Нажми «Начать сбор».');
  }catch(e){status(e.message);}finally{tickBusy=false;}
}
function action(id,fn){
  const button=$(id);
  button.addEventListener('click',async()=>{button.disabled=true;try{await fn();}catch(e){status(e.message);}finally{button.disabled=false;}});
}
action('poiArm',async()=>{await send('LIVE_POI_ARM',{...spec(),approachAtr:Number($('poiAtr').value)});display='stream';render(null);await tick();});
action('liveStart',async()=>{await send('LIVE_FOOTPRINT_START',spec());display='stream';render(null);await tick();});
action('liveStop',async()=>{await send('LIVE_FOOTPRINT_STOP');display='stream';await tick();});
action('liveAnalyze',async()=>{
  display='cache';
  const {data}=await send('LIVE_FOOTPRINT_SAVE',spec());
  render(data.snapshot,true);status('Снимок проверен и записан в серверный TSV.');
});
action('liveCache',async()=>{
  display='cache';
  const {data}=await send('LIVE_FOOTPRINT_CACHE');
  render(data.snapshot,true);status(data.snapshot?'Прочитано из серверного TSV.':'В кеше пока нет снимка.');
});
$('refreshLink').addEventListener('click',refreshLink);
$('settingsForm').addEventListener('submit',()=>{$('linkStatus').textContent='Telegram: обновите статус после сохранения настроек.';});
document.querySelector('[data-tab="live"]').addEventListener('click',async()=>{
  try{
    if(!$('livePair').value){
      const {state}=await send('LIVE_FOOTPRINT_STATE');
      const context=state.symbol?state:(await send('LIVE_FOOTPRINT_PREFILL')).context;
      if(context.symbol)$('livePair').value=context.symbol;
      if(context.intervalMin&&[...$('liveInterval').options].some(o=>+o.value===context.intervalMin))
        $('liveInterval').value=String(context.intervalMin);
    }
  }catch{/* Ручной ввод доступен независимо от сайта. */}
  await tick();
});
initFlowView(send,spec);
setInterval(tick,1200);
void refreshLink();
