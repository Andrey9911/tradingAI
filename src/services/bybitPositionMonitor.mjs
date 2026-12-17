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
  const warning = position.stopLoss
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

export async function startBybitPositionMonitor(ctx) {
  if (isBybitPositionMonitorRunning()) return false;

  const monitor = { watcher: null, chatId: ctx.chat.id };
  const watcher = new BybitPositionWatcher({
    onConnected: async seededCount => {
      await ctx.api.sendMessage(ctx.chat.id, `Соединение с Bybit включено. Открытых позиций в кэше: ${seededCount}.`);
    },
    onOpen: async position => {
      const ticker = String(position.symbol || '').replace(/USDT$/i, '');
      const direction = String(position.side).toLowerCase() === 'sell' ? 'SHORT' : 'LONG';
      const description = [
        `${ticker} ${direction}`,
        `FUTURES entry ${position.avgPrice || position.entryPrice}`,
        position.stopLoss ? `SL ${position.stopLoss}` : 'SL не задан',
        `Leverage ${position.leverage || '—'}x`,
      ].join('\n');
      void runUserSignalAnalysis(
        analysisContext(ctx),
        ticker,
        description,
        direction,
        getAssetType(ticker),
      ).catch(error => console.error('[BybitPositionMonitor] analysis:', error.message));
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
    onError: error => console.error('[BybitPositionMonitor]', error.message),
  });

  monitor.watcher = watcher;
  activeMonitor = monitor;
  try {
    await watcher.connect();
    return true;
  } catch (error) {
    if (activeMonitor === monitor) activeMonitor = null;
    watcher.stop();
    throw error;
  }
}

export function stopBybitPositionMonitor() {
  activeMonitor?.watcher?.stop();
  activeMonitor = null;
}

