import {Composer,InlineKeyboard} from 'grammy';
import {randomBytes} from 'node:crypto';
import {poiWatchSchema} from '../services/poiFlowMonitor.mjs';

export const POI_FLOW_MENU='📡 Order Flow';
const tfChoices=[1,5,15];
const statusNames={IDLE:'выключен',ARMED:'ожидание POI (только цена)',WAITING_DATA:'ожидание свежих данных',COLLECTING:'сбор сделок и стакана',PAUSED:'приостановлен (нет свежей цены)',COOLDOWN:'лимит сбора, ожидание выхода'};
const num=n=>Number.isFinite(n)?Number(n.toPrecision(8)).toString():'—';
export function normalizePoiSymbol(input){
  const text=String(input??'').trim().toUpperCase().replace(/^\$/,'').replace(/\/USDT$/,'USDT');
  if(!/^[A-Z0-9]{2,24}$/.test(text))return null;
  const symbol=text.endsWith('USDT')?text:text+'USDT';
  return /^[A-Z0-9]{2,20}USDT$/.test(symbol)?symbol:null;
}
export function buildPoiFlowMenu(){
  return new InlineKeyboard().text('▶ Настроить мониторинг','poi_flow_start').row()
    .text('🔄 Статус','poi_flow_status').text('⏹ Стоп','poi_flow_stop').row()
    .text('🖼 L2','poi_flow_photo').text('🖼 Footprint','poi_flow_footprint').row()
    .text('📄 HTML','poi_flow_html').row()
    .text('Отмена настройки','poi_flow_cancel');
}
export function formatPoiFlowStatus(state){
  const w=state.watch,z=w?.near?.zone;
  return ['📡 Order Flow · '+(statusNames[state.status]??state.status),
    w?'Контракт '+w.symbol+' | графики '+w.intervalMin+'м | порог '+w.approachAtr+' ATR(4H)':'Отслеживание выключено. Настроить можно один USDT perpetual.',
    w?.price?'Цена '+num(w.price):null,
    z?z.timeframe+' · '+num(z.low)+'–'+num(z.high)+' · расстояние '+num(w.near.distance):null,
    w?.streamStatus?'Поток: '+w.streamStatus:null,
    w?.eventNotification==='FAILED'?'Последний отчёт о событии не доставлен/не подтверждён.':null,
    w?.coverage?.length?w.coverage.map(c=>c.timeframe+': '+(c.available?c.zones+' зон':'нет данных')).join(' | '):null,
    w?.error??null].filter(Boolean).join('\n');
}
export function createPoiFlowComposer(monitor,{sendReport,ownerId=()=>Number(process.env.OWNER_ID)}={}){
  const composer=new Composer();
  const authorized=ctx=>ctx.chat?.type==='private'&&ctx.from?.id===ownerId()&&Number.isSafeInteger(ownerId());
  async function show(ctx){if(authorized(ctx))await ctx.reply(formatPoiFlowStatus(monitor.status()),{reply_markup:buildPoiFlowMenu()});}
  const answer=ctx=>ctx.answerCallbackQuery().catch(()=>{});
  composer.hears(POI_FLOW_MENU,async ctx=>{if(!authorized(ctx))return;delete ctx.session.poiFlowDraft;ctx.session.awaitingSignal=false;await show(ctx);});
  composer.command('orderflow',async ctx=>{if(!authorized(ctx))return;delete ctx.session.poiFlowDraft;ctx.session.awaitingSignal=false;await show(ctx);});
  composer.callbackQuery('poi_flow_start',async ctx=>{
    await answer(ctx);if(!authorized(ctx))return;
    ctx.session.awaitingSignal=false;ctx.session.poiFlowDraft={phase:'symbol',id:randomBytes(4).toString('hex')};
    await ctx.reply('Введи тикер Bybit USDT perpetual, например BTC или ETHUSDT. Действующий монитор не изменится до подтверждения.',{reply_markup:new InlineKeyboard().text('Отмена','poi_flow_cancel')});
  });
  composer.on('message:text',async(ctx,next)=>{
    if(!authorized(ctx)||ctx.session.poiFlowDraft?.phase!=='symbol')return next();
    const text=ctx.message.text;
    // Do not swallow commands or other main menu choices while waiting for ticker.
    if(text.startsWith('/')||/^[^\p{L}\p{N}$]/u.test(text)){delete ctx.session.poiFlowDraft;return next();}
    const symbol=normalizePoiSymbol(text);
    if(!symbol){await ctx.reply('Нужен один тикер, например BTCUSDT.');return;}
    const id=ctx.session.poiFlowDraft.id;
    ctx.session.poiFlowDraft={phase:'tf',symbol,id};
    await ctx.reply(symbol+' · выбери таймфрейм графиков. Детектор работает по секундным данным.',{reply_markup:new InlineKeyboard()
      .text('1м','poi_flow_tf_1_'+id).text('5м','poi_flow_tf_5_'+id).text('15м','poi_flow_tf_15_'+id).row().text('Отмена','poi_flow_cancel')});
  });
  async function showConfirm(ctx,draft){
    const active=monitor.status().watch;
    const keyboard=new InlineKeyboard();
    for(const n of [25,50,100])keyboard.text((draft.approachAtr===n/100?'✓ ':'')+(n/100)+' ATR','poi_flow_atr_'+n+'_'+draft.id);
    keyboard.row().text('▶ Запустить','poi_flow_confirm_'+draft.id).text('Отмена','poi_flow_cancel');
    await ctx.reply('Контракт '+draft.symbol+' · '+draft.intervalMin+'м · порог '+draft.approachAtr+' ATR(4H).'+(active?' Новый запуск заменит текущий монитор '+active.symbol+'.':'')+
      '\nУведомления о POI и событиях будут приходить в этот личный чат.',{reply_markup:keyboard});
  }
  composer.callbackQuery(/^poi_flow_tf_(1|5|15)_([a-f0-9]{8})$/,async ctx=>{
    await answer(ctx);if(!authorized(ctx))return;
    const draft=ctx.session.poiFlowDraft;
    if(draft?.phase!=='tf'||draft.id!==ctx.match[2]){await ctx.reply('Настройка устарела. Нажми «Настроить мониторинг».');return;}
    const intervalMin=Number(ctx.match[1]);
    if(!tfChoices.includes(intervalMin))return;
    ctx.session.poiFlowDraft={...draft,phase:'confirm',intervalMin,approachAtr:.5};
    await showConfirm(ctx,ctx.session.poiFlowDraft);
  });
  composer.callbackQuery(/^poi_flow_atr_(25|50|100)_([a-f0-9]{8})$/,async ctx=>{
    await answer(ctx);if(!authorized(ctx))return;
    if(ctx.session.poiFlowDraft?.phase!=='confirm'||ctx.session.poiFlowDraft.id!==ctx.match[2]){await ctx.reply('Настройка устарела. Начни заново.');return;}
    ctx.session.poiFlowDraft.approachAtr=Number(ctx.match[1])/100;
    await showConfirm(ctx,ctx.session.poiFlowDraft);
  });
  composer.callbackQuery(/^poi_flow_confirm_([a-f0-9]{8})$/,async ctx=>{
    await answer(ctx);if(!authorized(ctx))return;
    const draft=ctx.session.poiFlowDraft;
    if(draft?.phase!=='confirm'||draft.id!==ctx.match[1]){await ctx.reply('Настройка устарела. Начни заново.');return;}
    delete ctx.session.poiFlowDraft;
    const parsed=poiWatchSchema.safeParse({symbol:draft.symbol,intervalMin:draft.intervalMin,approachAtr:draft.approachAtr});
    if(!parsed.success){await ctx.reply('Некорректная настройка.');return;}
    try{const state=await monitor.arm(parsed.data);await ctx.reply(formatPoiFlowStatus(state),{reply_markup:buildPoiFlowMenu()});}
    catch{await ctx.reply('Не удалось запустить мониторинг.');}
  });
  composer.callbackQuery('poi_flow_cancel',async ctx=>{await answer(ctx);if(!authorized(ctx))return;delete ctx.session.poiFlowDraft;await show(ctx);});
  composer.callbackQuery('poi_flow_status',async ctx=>{await answer(ctx);await show(ctx);});
  composer.callbackQuery('poi_flow_stop',async ctx=>{
    await answer(ctx);if(!authorized(ctx))return;delete ctx.session.poiFlowDraft;
    try{await monitor.stop();await ctx.reply('Order Flow остановлен.',{reply_markup:buildPoiFlowMenu()});}
    catch{await ctx.reply('Не удалось подтвердить остановку.');}
  });
  composer.callbackQuery(/^poi_flow_(photo|footprint|html)$/,async ctx=>{
    await answer(ctx);if(!authorized(ctx))return;
    try{
      const state=monitor.status(),session=await monitor.reportSession();
      if(!session?.frames?.length){await ctx.reply('Наблюдавшихся данных пока нет. Дождись подхода к POI.');return;}
      if(typeof sendReport!=='function')throw new Error('No report sender');
      const interval=state.watch?.intervalMin??state.intervalMin;
      const tf=[1,5,15].includes(interval)?interval*60:300;
      await sendReport({session,timeframeSec:tf,htmlOnly:ctx.match[1]==='html',layer:ctx.match[1]==='footprint'?'footprint':'heatmap'});
    }catch{await ctx.reply('Не удалось подготовить отчёт.');}
  });
  return composer;
}
