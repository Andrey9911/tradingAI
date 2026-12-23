import {calculateFlowView} from '../../extension/popup/flowWorker.mjs';

const C={bg:'#081222',panel:'#101e31',plot:'#0b1425',grid:'#2e405b',fg:'#e2e8f0',muted:'#a8bad4',buy:'#86efac',sell:'#fda4af',blue:'#7dd3fc',partial:'#fbbf24',gap:'#64748b'};
const LABEL={
  BUY_ABSORPTION:'Поглощение покупок',SELL_ABSORPTION:'Поглощение продаж',
  BUY_EXHAUSTION:'Затухание покупок',SELL_EXHAUSTION:'Затухание продаж',
  DOMINANCE_SHIFT_TO_SELL:'Доминирование продавцов',DOMINANCE_SHIFT_TO_BUY:'Доминирование покупателей',
  LIQUIDITY_REFILL:'Признаки пополнения',LIQUIDITY_REMOVAL:'Признаки снятия',LIQUIDITY_CONSUMPTION:'Признаки исполнения',
  LOW_MARKET_ACTIVITY:'Слабая активность',UNKNOWN:'Причина не установлена',
  BUY_PRESSURE_ACCELERATION:'Ускорение покупок',SELL_PRESSURE_ACCELERATION:'Ускорение продаж',
  PRICE_DELTA_DIVERGENCE:'Расхождение цены и дельты',STACKED_IMBALANCE:'Стековый дисбаланс'
};
const finite=Number.isFinite, usable=f=>f?.quality==='OBSERVED'||f?.quality==='PARTIAL';
const fmt=v=>finite(v)?Number(v.toPrecision(5)).toLocaleString('ru-RU'):'—';
const pct=v=>finite(v)?String(Math.round(v))+'/100':'—';
const utc=ms=>finite(ms)&&Math.abs(ms)<=8640000000000000?new Date(ms).toISOString().slice(0,19).replace('T',' ')+' UTC':'—';
const hour=ms=>finite(ms)&&Math.abs(ms)<=8640000000000000?new Date(ms).toISOString().slice(11,16):'—';
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const arr=v=>Array.isArray(v)?v:[];
const number=v=>Number(v.toFixed(2));
const eventLabel=e=>LABEL[e?.event]??String(e?.event??'UNKNOWN');
const text=(x,y,s,{size=18,color=C.muted,anchor='start',weight='400'}={})=>
  `<text x="${number(x)}" y="${number(y)}" fill="${color}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}">${esc(s)}</text>`;
const rect=(x,y,w,h,attrs='')=>`<rect x="${number(x)}" y="${number(y)}" width="${number(Math.max(0,w))}" height="${number(Math.max(0,h))}" ${attrs}/>`;
const line=(x1,y1,x2,y2,attrs='')=>`<line x1="${number(x1)}" y1="${number(y1)}" x2="${number(x2)}" y2="${number(y2)}" ${attrs}/>`;
const circle=(x,y,r,attrs='')=>`<circle cx="${number(x)}" cy="${number(y)}" r="${r}" ${attrs}/>`;
const isContinuous=(a,b)=>usable(a)&&usable(b)&&a.actualEndMs===b.actualStartMs;
const W=1040,L=110,R=W-40;
function bounds(values,{signed=false,zero=false}={}){
  const n=values.filter(finite);if(!n.length)return signed?[-1,1]:[0,1];
  if(signed){const m=Math.max(...n.map(Math.abs));return m>0?[-m*1.08,m*1.08]:[-1,1];}
  let lo=zero?Math.min(0,...n):Math.min(...n),hi=zero?Math.max(0,...n):Math.max(...n);
  if(lo===hi){const p=Math.max(Math.abs(lo)*.0001, .000001);lo-=p;hi+=p;}
  else {const p=(hi-lo)*.04;if(!zero)lo-=p;hi+=p;}
  return [lo,hi];
}
function panel(view,{id,title,top,height,range,subtitle}){
  const y1=top+62,y2=top+height-31,step=(R-L)/Math.max(1,view.length);
  const x=i=>L+(i+.5)*step,y=v=>y2-(v-range[0])/(range[1]-range[0])*(y2-y1);
  // Align partial series points to the actual observed interval (not the
  // nominal candle midpoint); CVD is a terminal reading, not an average.
  const sampleX=(i,terminal=false)=>{
    const f=view[i];
    if(!usable(f)||!finite(f.actualStartMs)||!finite(f.actualEndMs))return x(i);
    const at=terminal?f.actualEndMs-500:(f.actualStartMs+f.actualEndMs)/2;
    return L+(at-view[0].startMs)/(f.endMs-f.startMs)*step;
  };
  let out=rect(20,top,W-40,height,`rx="12" fill="${C.panel}"`)+
    text(36,top+28,title,{size:21,color:C.fg,weight:'600'})+text(36,top+49,subtitle,{size:15})+
    rect(L,y1,R-L,y2-y1,`fill="${C.plot}"`);
  for(let i=0;i<4;i++){const v=range[0]+(range[1]-range[0])*i/3;
    out+=line(L,y(v),R,y(v),`stroke="${C.grid}"`)+text(L-9,y(v)+5,fmt(v),{size:15,anchor:'end'});}
  view.forEach((f,i)=>{
    if(f.quality!=='OBSERVED'){
      out+=rect(x(i)-step/2,y1,step,y2-y1,`fill="${f.quality==='PARTIAL'?C.partial:C.gap}" opacity=".085" data-coverage="${esc(f.quality)}"`);
      if(f.quality!=='PARTIAL')out+=text(x(i),y1+16,'Нет данных',{size:12,anchor:'middle'});
    }
  });
  if(view.length){
    out+=text(L,y2+22,hour(view[0].startMs),{size:15})+text(R,y2+22,hour(view.at(-1).endMs),{size:15,anchor:'end'});
    if(view.length>2){const mid=Math.round(view.length/2);out+=text(L+mid*step,y2+22,hour(view[mid].startMs),{size:15,anchor:'middle'});}
  }
  return {id,out,x,y,sampleX,step,y1,y2,clip:`<clipPath id="clip-${id}">${rect(L,y1,R-L,y2-y1)}</clipPath>`};
}
function marketPanel(view,allEvents,top,layer){
  const heat=layer==='heatmap';
  const levels=f=>heat?(f.bookEnd?[...f.bookEnd.bids.map(([price,size])=>({price,size,color:C.buy})),...f.bookEnd.asks.map(([price,size])=>({price,size,color:C.sell}))]:[]):
    arr(f.levels).map(l=>({price:l.price,size:l.buy+l.sell,color:l.buy>=l.sell?C.buy:C.sell}));
  const bucket=ms=>view.findIndex(f=>ms>=f.startMs&&ms<f.endMs);
  const marks=allEvents.filter(e=>e.event!=='UNKNOWN'&&e.status==='OBSERVED'&&finite(e.priceZone?.low)&&usable(view[bucket(e.timestamp-1)]));
  const priceValues=[...view.flatMap(f=>usable(f)?[f.low,f.high,...levels(f).map(l=>l.price)]:[]),...marks.map(e=>e.priceZone.low)];
  const p=panel(view,{id:'market',title:heat?'Цена / L2 Heatmap':'Цена / Footprint',subtitle:heat?'Зелёные bids · розовые asks · снимок последней наблюдавшейся секунды':'Цвет — преобладающая сторона исполнения · жёлтые рамки — неполная свеча',top,height:326,range:bounds(priceValues)});
  const maxVol=Math.max(1,...view.flatMap(f=>usable(f)?levels(f).map(l=>l.size).filter(finite):[]));
  let marksOut='';
  view.forEach((f,i)=>{
    if(!usable(f))return;
    const x=p.x(i);
    for(const l of levels(f)){
      if(!finite(l.price)||!finite(l.size)||l.size<0)continue;
      const opacity=heat?Math.max(.08,Math.sqrt(l.size/maxVol)*.8):Math.max(.1,Math.sqrt(l.size/maxVol));
      marksOut+=rect(x-p.step/2,p.y(l.price)-2,Math.max(1,p.step),4,`fill="${l.color}" opacity="${number(opacity)}"`);
    }
    if([f.open,f.high,f.low,f.close].every(finite)){
      const partial=f.quality==='PARTIAL',color=partial?C.partial:f.close>=f.open?C.buy:C.sell;
      marksOut+=line(x,p.y(f.high),x,p.y(f.low),`stroke="${color}" stroke-width="1.6"`);
      const w=Math.min(56,Math.max(2,p.step*.46));
      marksOut+=rect(x-w/2,Math.min(p.y(f.open),p.y(f.close)),w,Math.max(2,Math.abs(p.y(f.open)-p.y(f.close))),partial?`fill="none" stroke="${color}" stroke-width="2"`:`fill="${color}"`);
    }
  });
  for(const e of marks){
    const i=bucket(e.timestamp-1);
    marksOut+=`<g>${circle(p.x(i),p.y(e.priceZone.low),4,`fill="${C.partial}"`)}<title>${esc(eventLabel(e)+' · '+utc(e.timestamp))}</title></g>`;
  }
  if(!priceValues.filter(finite).length)marksOut+=text((L+R)/2,(p.y1+p.y2)/2,'Нет наблюдавшихся цен',{anchor:'middle',color:C.gap,size:20});
  return p.out+`<defs>${p.clip}</defs><g clip-path="url(#clip-${p.id})">${marksOut}</g>`;
}
function seriesPanel(view,{id,title,subtitle,top,height=188,series,range}){
  const p=panel(view,{id,title,subtitle,top,height,range});
  let content='';
  for(const s of series){
    for(let i=1;i<view.length;i++){
      const a=s.values[i-1],b=s.values[i];
      if(!finite(a)||!finite(b)||!isContinuous(view[i-1],view[i]))continue;
      const partial=view[i-1].quality==='PARTIAL'||view[i].quality==='PARTIAL'||s.estimated?.[i-1]||s.estimated?.[i];
      content+=line(p.sampleX(i-1,s.terminal),p.y(a),p.sampleX(i,s.terminal),p.y(b),`stroke="${s.color}" stroke-width="2.7" stroke-linecap="round" data-series="${s.id}" data-segment="${partial?'partial':'observed'}"${partial?' stroke-dasharray="7 5"':''}`);
    }
    for(let i=0;i<view.length;i++){
      const v=s.values[i];if(!usable(view[i])||!finite(v))continue;
      const partial=view[i].quality==='PARTIAL'||s.estimated?.[i];
      content+=`<g>${circle(p.sampleX(i,s.terminal),p.y(v),partial?4:3.3,partial?`fill="${C.plot}" stroke="${s.color}" stroke-width="2" data-point="partial" data-series="${s.id}"`:`fill="${s.color}" data-point="observed" data-series="${s.id}"`)}<title>${esc((s.label??s.id)+': '+fmt(v)+' · '+view[i].observedSec+'/'+view[i].timeframeSec+' с · '+view[i].quality)}</title></g>`;
    }
  }
  if(!series.some(s=>s.values.some(finite)))content+=text((L+R)/2,(p.y1+p.y2)/2,'Недостаточно данных',{anchor:'middle',color:C.gap,size:20});
  return p.out+`<defs>${p.clip}</defs><g clip-path="url(#clip-${id})">${content}</g>`;
}
/** A single calculation for both HTML and SVG. Input is the stream's immutable
 * closed-frame session; no fetch, disk, model or external rendering. */
function reportData(session,opts={}){
  const timeframeSec=opts.timeframeSec??300,windowSec=opts.windowSec??5,tickSize=opts.tickSize??null,limit=opts.limit??6;
  const layer=opts.layer==='heatmap'?'heatmap':'footprint';
  const source=session&&typeof session==='object'?session:{};
  const {view,metrics,timeline}=calculateFlowView({frames:arr(source.frames),timeframeSec,windowSec,tickSize,limit});
  const all=timeline.flatMap(a=>arr(a.events));
  const events=Array.isArray(opts.events)?opts.events:all;
  const recent=events.filter(e=>e&&typeof e==='object'&&(e.event!=='UNKNOWN'||e.status==='INSUFFICIENT_DATA'))
    .slice().sort((a,b)=>(a.timestamp??0)-(b.timestamp??0)).slice(-14).reverse();
  const full=view.filter(f=>f.quality==='OBSERVED').length,partial=view.filter(f=>f.quality==='PARTIAL').length,gaps=view.length-full-partial;
  const captured=view.reduce((s,f)=>s+(usable(f)?f.observedSec:0),0),l2=view.filter(f=>f.bookEnd!=null).length;
  return {source,view,metrics,timeline,all,recent,timeframeSec,windowSec,layer,full,partial,gaps,captured,l2};
}
function wrap(s,len=112){
  const words=String(s).split(/\s+/).filter(Boolean);let rest='',rows=[];
  for(const word of words){
    if(rest&&rest.length+1+word.length>len){rows.push(rest);rest='';}
    if(word.length>len){if(rest){rows.push(rest);rest='';}for(let i=0;i<word.length;i+=len)rows.push(word.slice(i,i+len));}
    else rest=rest?rest+' '+word:word;
  }
  if(rest)rows.push(rest);return rows;
}
function eventEvidence(e){
  const evidence=arr(e.evidence).map(String),contradictions=arr(e.contradictions).map(String),alternatives=arr(e.alternativeCauses).map(String),limitations=arr(e.limitations).map(String);
  return [
    ...(evidence.length?['Признаки: '+evidence.join('; ')]:[]),
    ...(contradictions.length?['Противоречия: '+contradictions.join('; ')]:[]),
    ...(alternatives.length?['Альтернативы: '+alternatives.join('; ')]:[]),
    ...(limitations.length?['Ограничения: '+limitations.join('; ')]:[])
  ];
}
function renderSvg(data){
  const {source,view,metrics,all,recent,timeframeSec,windowSec,layer,full,partial,gaps,captured,l2}=data;
  const s=(key,color,label)=>({id:key,color,label,values:metrics.map(m=>m?.[key]??null)});
  const vel=[s('buyVelocity',C.buy,'Buy'),s('sellVelocity',C.sell,'Sell')],delta=[s('deltaVelocity',C.blue,'Дельта')];
  const estimated=metrics.map(m=>m?.accelerationKind!=null&&m.accelerationKind!=='INTER_CANDLE_COMPLETE');
  const acc=[s('buyAcceleration',C.buy,'Ускорение Buy'),s('sellAcceleration',C.sell,'Ускорение Sell')].map(a=>({...a,estimated}));
  const cvd=[{id:'cvd',color:C.blue,label:'CVD',terminal:true,values:view.map(f=>f.cvd)}];
  const vals=series=>series.flatMap(s=>s.values);
  let y=148,body='';
  body+=text(26,38,'TRADING AI · ORDER FLOW',{size:30,color:C.fg,weight:'700'});
  body+=text(26,71,`${String(source.symbol??'—').slice(0,40)} · ${source.exchange??'Bybit'} ${source.market??'linear'} · TF ${timeframeSec/60}м · детектор ${windowSec}с`,{size:20,color:C.fg,weight:'600'});
  body+=text(26,98,`Покрытие: полных ${full}, неполных ${partial}, пропусков ${gaps} · ${captured}с наблюдений · L2 снимков ${l2}/${view.length}`,{size:17});
  body+=text(26,123,'Пунктир — неполные наблюдения; серый слот — пропуск; не является торговым сигналом.',{size:15,color:C.partial});
  body+=marketPanel(view,all,y,layer);y+=338;
  for(const p of [
    {id:'velocity',title:'Скорость Buy / Sell',subtitle:'BASE/с · зелёная Buy · розовая Sell',series:vel,range:bounds(vals(vel),{zero:true})},
    {id:'delta',title:'Скорость дельты',subtitle:'BASE/с · Buy − Sell',series:delta,range:bounds(vals(delta),{signed:true})},
    {id:'acceleration',title:'Ускорение Buy / Sell',subtitle:'BASE/с² · пунктир — оценка по наблюдавшимся секундам',series:acc,range:bounds(vals(acc),{signed:true})},
    {id:'cvd',title:'Cumulative Volume Delta (CVD)',subtitle:'BASE · накопленная дельта в пределах сеанса; без восстановления пропусков',series:cvd,range:bounds(vals(cvd),{zero:true})}
  ]){body+=seriesPanel(view,{...p,top:y});y+=200;}
  body+=text(26,y+20,'Причины и последовательность',{size:23,color:C.fg,weight:'600'});y+=38;
  if(!recent.length){body+=text(32,y+24,'Недостаточно данных или нет зарегистрированных событий.',{size:17});y+=45;}
  for(const e of recent){
    const title=`${eventLabel(e)} · ${e.status??'—'} · оценка ${pct(e.score)} · качество ${pct(e.dataQualityScore)}`;
    const detail=`${utc(e.timestamp)}${finite(e.priceZone?.low)?' · зона '+fmt(e.priceZone.low):''}`;
    const lines=eventEvidence(e).flatMap(l=>wrap(l)).slice(0,8),head=wrap(title,85).slice(0,2);
    const h=48+head.length*21+lines.length*18;
    body+=rect(20,y,W-40,h,`rx="8" fill="${C.panel}"`);
    head.forEach((l,i)=>body+=text(36,y+23+i*21,l,{size:17,color:e.status==='OBSERVED'?C.fg:C.partial,weight:'600'}));
    body+=text(36,y+24+head.length*21,detail,{size:15,color:C.muted});
    lines.forEach((l,i)=>body+=text(36,y+44+head.length*21+i*18,l,{size:15}));
    y+=h+9;
  }
  const height=y+25;
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}" role="img" aria-labelledby="report-title report-desc" font-family="system-ui,Arial,sans-serif"><title id="report-title">Order Flow · ${esc(source.symbol??'—')}</title><desc id="report-desc">Пять графиков с одинаковой UTC шкалой и явными пропусками, затем хронология событий. Объёмы в BASE.</desc>${rect(0,0,W,height,`fill="${C.bg}"`)}${body}</svg>`;
  return {svg,width:W,height};
}

/** Self-contained SVG image; send as Telegram document, not a PNG photo. */
export function buildOrderFlowSvg(session,opts={}){
  return renderSvg(reportData(session,opts)).svg;
}

/** Self-contained HTML document. SVG vector is the actual chart image and no
 * external requests/scripts/credentials are needed to open it. */
export function buildOrderFlowReport(session,opts={}){
  const d=reportData(session,opts),{svg}=renderSvg(d),symbol=esc(d.source.symbol??'—');
  const eventRows=d.recent.map(e=>`<article><h3>${esc(eventLabel(e))} · ${esc(e.status??'—')}</h3><div>${esc(utc(e.timestamp))} · оценка ${esc(pct(e.score))} · качество данных ${esc(pct(e.dataQualityScore))}${finite(e.priceZone?.low)?' · зона '+esc(fmt(e.priceZone.low)):''}</div>${eventEvidence(e).map(t=>`<p>${esc(t)}</p>`).join('')}</article>`).join('');
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:"><title>Trading AI · Order Flow · ${symbol}</title><style>:root{color-scheme:dark;font:16px/1.5 system-ui,Arial,sans-serif;background:#081222;color:#e2e8f0}body{margin:0 auto;max-width:1080px;padding:12px}figure{margin:0}svg{width:100%;height:auto;display:block}figcaption,p{color:#a8bad4}h1,h2,h3{line-height:1.3}article{padding:10px 14px;border:1px solid #2e405b;margin:8px 0;border-radius:8px;background:#101e31}article h3{margin:4px 0}article p{margin:5px 0}.scroll{overflow-x:auto}.scroll svg{min-width:620px}@media print{:root{print-color-adjust:exact;-webkit-print-color-adjust:exact}.scroll svg{min-width:0}article{break-inside:avoid}}</style></head><body><main><h1>Order Flow · ${symbol}</h1><p>Автономный отчёт по наблюдавшемуся потоку. Причины — эвристические признаки, оценка не является вероятностью разворота. До подключения и через разрывы данные не восстанавливаются.</p><figure><div class="scroll">${svg}</div><figcaption>Графики: TF ${d.timeframeSec/60}м, окно исходного детектора ${d.windowSec}с; время UTC; объёмы BASE. Частичные наблюдения соединены пунктиром только при непосредственной временной смежности; пропуски не соединяются. L2 — последняя наблюдавшаяся секунда, а не средняя ликвидность свечи.</figcaption></figure><section aria-label="Причины и последовательность"><h2>Причины и последовательность · подробности</h2>${eventRows||'<p>Недостаточно данных или нет зарегистрированных событий.</p>'}</section></main></body></html>`;
}

/** Exact-sized page for the existing optional local Chromium PNG renderer. */
export function buildOrderFlowReportPage(session,opts={}){
  const {svg,width,height}=renderSvg(reportData(session,opts));
  const html=`<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>Trading AI · Order Flow</title><style>body{margin:0;width:${width}px;height:${height}px;background:#081222;overflow:hidden}svg{display:block}</style></head><body>${svg}</body></html>`;
  return {html,width,height};
}
