import { sendOpenPositionSummary } from './openPositionSummary.mjs';
import { makeTelegramPositionVerdict } from './telegramPositionVerdict.mjs';
import { createOpenPositionStore } from '../db/supabaseClient.mjs';
import { BybitService } from './bybitService.mjs';
import { AIService } from './aiService.mjs';
import { makePositionAlertWorker, makePositionMarketReader } from './openPositionWorker.mjs';
import { positive } from './openPositionRules.mjs';
import { BybitPositionWatcher } from './bybitPositionWatcher.mjs';
import { getAssetType, runUserSignalAnalysis } from '../composers/signals.mjs';

const CLOSE_PNL_DELAY_MS = 1500;
let activeMonitor = null;

function value(value, fallback = '—') {
  return value == null || value === '' ? fallback : String(value);
}

function analysisContext(ctx) {
  return {
    from: ctx.from,
    chat: ctx.chat,
    session: ctx.session,
    api: ctx.api,
    reply: (text, options) => ctx.api.sendMessage(ctx.chat.id, text, options),
  };
}

function formatOpen(position) {
  const warning = positive(position.stopLoss)
    ? `Stop Loss: ${position.stopLoss}`
    : 'ВНИМАНИЕ: Stop Loss не задан.';
  return [
    'Открыта позиция Bybit',
    `Тикер: ${position.symbol}`,
    `Сторона: ${position.side}`,
    `Плечо: ${value(position.leverage)}`,
    `Цена входа: ${value(position.avgPrice || position.entryPrice)}`,
    `Объём: ${value(position.size)}`,
    warning,
    `Take Profit: ${positive(position.takeProfit) ?? "не задан или неизвестен"}`,
  ].join('\n');
}

function formatClose(position, previous, pnl) {
  return [
    'Закрыта позиция Bybit',
    `Тикер: ${position.symbol || previous.symbol}`,
    `Сторона: ${value(previous.side)}`,
    `Объём: ${value(previous.size)}`,
    `Закрытый PnL: ${value(pnl?.closedPnl)} USDT`,
    `Цена выхода: ${value(pnl?.avgExitPrice)}`,
    `Комиссия открытия: ${value(pnl?.openFee)}`,
    `Комиссия закрытия: ${value(pnl?.closeFee)}`,
  ].join('\n');
}

export function isBybitPositionMonitorRunning() {
  return Boolean(activeMonitor?.watcher?.running);
}

export async function showBybitOpenPositions(ctx) {
  const monitor=activeMonitor;
  if (!monitor?.watcher?.running || ctx.chat?.type!=='private' ||
      String(ctx.chat.id)!==String(ctx.from?.id) || String(ctx.chat.id)!==String(monitor.chatId)) return false;
  if (!monitor.listPositions) {
    await ctx.reply('Список из Supabase недоступен: запись позиций выключена (POSITION_MONITOR_ENABLED).');
    return false;
  }
  return sendOpenPositionSummary({
    list:monitor.listPositions, send:text=>ctx.reply(text), onError:monitor.onError,
  });
}

export async function startBybitPositionMonitor(ctx) {
  if (isBybitPositionMonitorRunning()) return false;

  if (ctx.chat?.type !== 'private' || String(ctx.chat.id) !== String(ctx.from?.id)) {
    throw new Error('Монитор позиций можно включить только в личном чате с ботом.');
  }
  const store = createOpenPositionStore();
  const owner = String(ctx.from.id);
  const testnet = process.env.BYBIT_TESTNET === 'true';
  const account = (testnet ? 'testnet:' : 'mainnet:') + (process.env.POSITION_MONITOR_ACCOUNT_REF || 'primary');
  const monitor = { watcher: null, chatId: ctx.chat.id, timer:null };
  const notify = text=>ctx.api.sendMessage(ctx.chat.id,text);
  const loadBehavior = () => store ? store.loadBehavior(owner) : Promise.resolve(null);
  const optionalAI = process.env.POSITION_MONITOR_AI_ENABLED === 'true';
  const onError = error=>console.error('[BybitPositionMonitor]',error.message);
  monitor.onError=onError;
  monitor.listPositions=store ? ()=>store.list(owner,account) : null;
  const watcher = new BybitPositionWatcher({
    onSnapshot: store ? rows=>store.reconcile(owner,account,rows) : undefined,
    onPersist: store ? async (event,current,previous) => {
      if (event==='CLOSE' || event==='FLIP') await store.remove(owner,account,previous);
      if (event!=='CLOSE') await store.upsert(owner,account,current);
    } : undefined,
    onConnected: async seededCount => {
      await ctx.api.sendMessage(ctx.chat.id, `Соединение с Bybit включено. Открытых позиций в кэше: ${seededCount}. ` +
        (store ? "Снимок записан в Supabase." : "Запись в Supabase выключена (POSITION_MONITOR_ENABLED)."));
      // A reconnect still confirms sync, but does not repeat the full list.
      if (store && !monitor.initialSummary && activeMonitor===monitor) {
        monitor.initialSummary=true;
        void sendOpenPositionSummary({list:monitor.listPositions,send:notify,onError})
          .then(sent=>{ if (!sent) monitor.initialSummary=false; })
          .catch(error=>{ monitor.initialSummary=false; onError(error); });
      }
    },
    onOpen: async position => {
      const ticker = String(position.symbol || '').replace(/USDT$/i, '');
      const direction = String(position.side).toLowerCase() === 'sell' ? 'SHORT' : 'LONG';
      const description = [
        `${ticker} ${direction}`,
        `FUTURES entry ${position.avgPrice || position.entryPrice}`,
        positive(position.stopLoss) ? `SL ${position.stopLoss}` : 'SL не задан',
        `Leverage ${position.leverage || '—'}x`,
      ].join('\n');
      // Detached analysis cannot block ordered position events, and only starts after onPersist.
      void (async () => {
        const behaviorPatterns=store ? await loadBehavior().catch(()=>null) : undefined;
        return runUserSignalAnalysis(
          analysisContext(ctx), ticker, description, direction, getAssetType(ticker), {behaviorPatterns},
        );
      })().catch(error => console.error('[BybitPositionMonitor] analysis:', error.message));
      await ctx.api.sendMessage(ctx.chat.id, formatOpen(position));
    },
    onClose: async (position, previous) => {
      setTimeout(async () => {
        try {
          const pnl = await watcher.getFinalClosedPnl(position.symbol || previous.symbol);
          await ctx.api.sendMessage(ctx.chat.id, formatClose(position, previous, pnl));
        } catch (error) {
          console.error('[BybitPositionMonitor] closed PnL:', error.message);
          await ctx.api.sendMessage(ctx.chat.id, `Позиция ${position.symbol} закрыта, но финальный PnL получить не удалось: ${error.message}`);
        }
      }, CLOSE_PNL_DELAY_MS);
    },
    onError,
  });

  monitor.watcher = watcher;
  activeMonitor = monitor;
  try {
    await watcher.connect();
    if (store && activeMonitor===monitor) {
      const bybit=new BybitService();
      // Use the watcher transport so the account's testnet choice is also used for quotes.
      bybit.client=watcher.restClient;
      const worker=makePositionAlertWorker({
        ...makePositionMarketReader(bybit),
        list:()=>store.list(owner,account), sync:()=>watcher.syncPositions(),
        setAlert:(id,kind)=>store.setAlert(owner,account,id,kind),
        active:()=>activeMonitor===monitor, notify, loadBehavior, onError,
        explain:optionalAI ? (payload,options)=>new AIService().reviewOpenPosition(payload,options) : null,
        reportVerdict:makeTelegramPositionVerdict(ctx.api,ctx.chat.id),
        isPositionOpen:position=> {
          const live=watcher.positions.get(`${position.symbol}_${position.position_idx}`);
          return live?.size>0 && live.side===(position.side==='LONG'?'Buy':'Sell');
        },
      });
      monitor.worker=worker;
      monitor.timer=setInterval(()=>void worker.run(),worker.intervalMs);
      void worker.run();
    }
    return true;
  } catch (error) {
    if (activeMonitor === monitor) activeMonitor = null;
    watcher.stop();
    throw error;
  }
}

export function stopBybitPositionMonitor() {
  clearInterval(activeMonitor?.timer);
  activeMonitor?.worker?.stop();
  activeMonitor?.watcher?.stop();
  activeMonitor = null;
}

