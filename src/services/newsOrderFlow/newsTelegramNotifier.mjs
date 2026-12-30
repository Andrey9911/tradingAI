import {FLOW_EVENT_LABELS} from '../orderFlowEventGate.mjs';
const limit=(v,n)=>Array.from(String(v??'')).slice(0,n).join('');
const num=x=>Number.isFinite(x)?Number(x.toPrecision(6)).toString():'—';
/** Plain text owner-only alert; no HTML/Markdown interpretation of external posts. */
export function formatNewsReaction({symbol,events,news,state},now=Date.now()){
  const recent=news?.at(-1);
  const minutes=recent&&Number.isFinite(recent.publishedAt)?Math.max(0,Math.floor((now-recent.publishedAt)/60000)):null;
  const header=['📡 NEWS REACTION ALERT',`${symbol} · 5m · ${state}`,
    `Новость: ${limit(recent?.title??recent?.summary,400)}`,`Значимость: ${recent?.priority??'—'} · ${recent?.verificationStatus??'UNKNOWN'} · после публикации ${minutes??'—'} мин`,
    `Связанных событий: ${news?.length??0}`];
  const rows=(events??[]).slice(0,5).map(e=>{
    const zone=e.level?.zone??e.level??e.priceZone;
    return [`• ${FLOW_EVENT_LABELS[e.event]??e.newsEvent??e.event} (${e.status})`,
      zone?`  Зона ${num(zone.low)}–${num(zone.high)}${zone.timeframe?' · '+zone.timeframe:''}${Number.isFinite(zone.distance)?' · расстояние '+num(zone.distance):''}`:null,
      e.level?`  ${[e.level.touch?'касание':null,e.level.held?'удержание':null,e.level.breakout?'пробой':null,e.level.absorption?'поглощение':null,e.level.dominanceShift?'смена доминирования':null].filter(Boolean).join(', ')||'взаимодействие не подтверждено'}`:null,
      `  ${limit((e.evidence??[]).slice(0,2).join('; '),240)}`,
      `  Оценка ${num(e.score)}/100 · качество ${num(e.dataQualityScore)}/100`].filter(Boolean).join('\n');
  });
  return limit([...header,...rows,'Наблюдаемая реакция, не доказанная причина движения и не торговый сигнал.'].join('\n'),3600);
}
/** Use the existing bot API, one alert per admitted event batch, only while session remains active. */
export function createNewsReactionNotifier({getApi,ownerId,now=Date.now}={}){
  return async payload=>{
    if(!payload.isCurrent?.()||!payload.events?.length)return false;
    const id=typeof ownerId==='function'?ownerId():ownerId;
    if(!Number.isSafeInteger(id)||id<=0)throw new Error('NEWS_OWNER_NOT_CONFIGURED');
    await getApi().sendMessage(id,formatNewsReaction(payload,now()),{},AbortSignal.timeout(8000));
    return true;
  };
}
