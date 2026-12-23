import {InputFile} from 'grammy';
import {buildOrderFlowReportPage,buildOrderFlowReport} from './orderFlowReport.mjs';
import {renderChartHtmlPng} from './signalChartService.mjs';
import {FLOW_EVENT_LABELS,FLOW_EVENT_STATUS} from './orderFlowEventGate.mjs';

const fmt=n=>Number.isFinite(n)?Number(n.toPrecision(6)).toString():'—';
const utc=t=>Number.isSafeInteger(t)?new Date(t).toISOString().slice(11,19)+' UTC':'—';
const cut=(text,max)=>Array.from(text).slice(0,max).join('');
export function formatFlowEventCaption(session,events=[],timeframeSec=300){
  const header='📡 Order Flow · '+session.symbol+' · '+timeframeSec/60+'м';
  const lines=events.map(e=>{
    const zone=e.priceZone?' · '+fmt(e.priceZone.low)+(e.priceZone.high!==e.priceZone.low?'–'+fmt(e.priceZone.high):''):'';
    return '• '+(FLOW_EVENT_LABELS[e.event]??e.event)+' ('+(FLOW_EVENT_STATUS[e.status]??e.status)+')'+zone+' · '+utc(e.timestamp)+
      '\n  '+cut((e.evidence??[]).slice(0,1).join('; '),95)+' · оценка '+e.score+'/100, качество '+e.dataQualityScore+'/100';
  });
  const suffix='\nЭвристика по наблюдаемому потоку, не рекомендация на вход.';
  return cut([header,...lines].join('\n'),900)+suffix;
}
export function formatPoiApproach({symbol,price,zone,distance,approachAtr}){
  return ['🔔 Приближение к POI: '+symbol,
    zone.timeframe+' · '+(zone.type==='support'?'поддержка':'сопротивление')+' '+fmt(zone.low)+'–'+fmt(zone.high),
    'Цена '+fmt(price)+' · расстояние до зоны '+fmt(distance)+' · порог '+approachAtr+' ATR(4H)',
    'Начато подключение публичного потока сделок и стакана Bybit. Это наблюдение, не сигнал на вход.'].join('\n');
}
/** Generate report locally, use existing configured Chromium when available.
 * The HTML document is a fallback and remains available from the menu.
 * Never retry a Telegram send on uncertain delivery. */
export function createOrderFlowTelegramNotifier({getApi,ownerId=()=>Number(process.env.OWNER_ID),buildPage=buildOrderFlowReportPage,buildHtml=buildOrderFlowReport,renderPng=renderChartHtmlPng}={}){
  const owner=()=>{const id=ownerId();if(!Number.isSafeInteger(id)||id<=0)throw new Error('OWNER_ID not configured');return id;};
  async function sendReport({session,events=null,timeframeSec=300,layer='heatmap',isCurrent=()=>true,htmlOnly=false}){
    if(!session?.frames?.length||!isCurrent())return false;
    const id=owner(),api=getApi(),options={timeframeSec,events,layer};
    const filename='order-flow-'+String(session.symbol).replace(/[^A-Z0-9]/gi,'').slice(0,32)+'-'+timeframeSec/60+'m';
    const caption=formatFlowEventCaption(session,events??[],timeframeSec);
    let png=null;
    if(!htmlOnly){try{png=await renderPng(buildPage(session,options));}catch{/* Existing host may not have a working Chromium. */}}
    if(!isCurrent())return false;
    if(png?.length){
      await api.sendPhoto(id,new InputFile(png,filename+'.png'),{caption},AbortSignal.timeout(15000));
    }else{
      await api.sendDocument(id,new InputFile(Buffer.from(buildHtml(session,options),'utf8'),filename+'.html'),{caption},AbortSignal.timeout(15000));
    }
    return true;
  }
  return {
    notifyApproach:payload=>getApi().sendMessage(owner(),formatPoiApproach(payload),{},AbortSignal.timeout(8000)),
    notifyEvents:sendReport,
    sendReport,
  };
}
