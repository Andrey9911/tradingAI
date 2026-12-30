import express from 'express';
import { webhookCallback } from 'grammy';
import { createBot } from './src/bot.mjs';
import { createTelegramAuthMiniAppRouter } from './src/composers/telegramAuthMiniApp.mjs';
import { createExtensionApiRouter } from './src/composers/extensionApi.mjs';
import { createPoiFlowMonitor } from './src/services/poiFlowMonitor.mjs';
import {createOrderFlowTelegramNotifier} from './src/services/orderFlowTelegram.mjs';
import {createSharedFlowPool} from './src/services/newsOrderFlow/flowPool.mjs';
import {createNewsRuntime} from './src/services/newsOrderFlow/newsRuntime.mjs';
import { startResearchWorker } from './src/services/researchPipelineService.mjs';
import { TelegramClientManager } from './src/services/TelegramClientManager.mjs';
import {
  startTelegramSignalWorker,
  stopTelegramSignalWorker,
} from './src/services/telegramSignalIngestionService.mjs';
import { listWatchedChannels } from './src/services/watchedChannelService.mjs';
import { setResearchTelegramChannels } from './src/services/telegramScraperService.mjs';
import dotenv from 'dotenv';
import { stopBybitPositionMonitor } from './src/services/bybitPositionMonitor.mjs';

// Получаем переменные окружения

dotenv.config({override: true});
const PORT = process.env.PORT || 3333;
const WEBHOOK_URL = process.env.WEBHOOK_URL;
const TOKEN = process.env.API_KEY;

if (!TOKEN) {
  throw new Error('API_KEY не задан в .env файле!');
}

// Создаем бота и приложение
const flowTelegram=createOrderFlowTelegramNotifier({getApi:()=>bot.api});
// Opt-in only. Existing standalone POI behavior is untouched when disabled.
const newsEnabled=process.env.NEWS_ORDER_FLOW_ENABLED==='true';
const newsOwnerId=Number(process.env.OWNER_ID);
const sharedFlowPool=newsEnabled&&Number.isSafeInteger(newsOwnerId)&&newsOwnerId>0?createSharedFlowPool():null;
const poiMonitor=createPoiFlowMonitor({notify:flowTelegram.notifyApproach,notifyEvents:flowTelegram.notifyEvents,
  ...(sharedFlowPool?{stream:sharedFlowPool.forOwner('poi')}:{})});
const bot = createBot(TOKEN,{poiMonitor,sendFlowReport:flowTelegram.sendReport});
const newsRuntime=sharedFlowPool?createNewsRuntime({pool:sharedFlowPool,getApi:()=>bot.api,ownerId:newsOwnerId,
  log:line=>console.log('[NewsOrderFlow]',line)}):null;
if(newsEnabled&&!newsRuntime)console.warn('[NewsOrderFlow] OWNER_ID is invalid; both automatic news modes remain disabled.');
try {
  const connected = await TelegramClientManager.initializePersistent();
  console.log(connected
    ? 'Telegram MTProto persistent client connected.'
    : 'Telegram MTProto session is not configured; background channel parsing is idle.');
} catch (error) {
  console.error('Telegram MTProto warm-up failed:', error.message);
}
setResearchTelegramChannels(await listWatchedChannels());
startTelegramSignalWorker();
const app = express();
let researchTimer=null;
if(newsRuntime){
  // The opt-in event engine replaces the legacy automatic history/AI research worker, not manual research tools.
  // Do not run both background workers and inadvertently transmit selected Telegram posts to an AI model.
  void newsRuntime.start().catch(()=>console.warn('[NewsOrderFlow] startup failed; check local cursor/state and Telegram session.'));
}else if(!newsEnabled)researchTimer=startResearchWorker({onStatusUpdate: async line=>console.log(line)});

app.use(express.json({ limit: '8mb' }));
app.use(createTelegramAuthMiniAppRouter());
app.use(createExtensionApiRouter(bot,{poiMonitor}));

// Логика запуска в зависимости от наличия WEBHOOK_URL
let server;
if (WEBHOOK_URL) {
  // --- РЕЖИМ ВЕБХУКОВ ---
  
  // Используем встроенный в grammy адаптер для express
  app.use('/webhook', webhookCallback(bot, 'express'));

  server=app.listen(PORT, async () => {
    console.log(`Сервер запущен на порту ${PORT}`);
    try {
      // Устанавливаем вебхук в Telegram
      await bot.api.setWebhook(`${WEBHOOK_URL}/webhook`);
      console.log(`Вебхук успешно установлен на ${WEBHOOK_URL}/webhook`);
    } catch (err) {
      console.error('Ошибка установки вебхука:', err);
    }
  });

} else {
  // --- РЕЖИМ LONG POLLING ---
  
  // Опционально: запускаем сервер просто чтобы занять порт 
  // (полезно, если вы хоститесь на сервисах вроде Render/Heroku)
  server=app.listen(PORT, () => {
    console.log(`Сервер (Express) запущен на порту ${PORT}`);
  });

  console.log('WEBHOOK_URL не задан. Запуск бота в режиме long polling...');
  //Запускаем самого бота
  bot.start({
    onStart: (botInfo) => {
      console.log(`Бот @${botInfo.username} успешно запущен!`);
    }
  });

}

let shuttingDown=false;
const shutdown = async signal => {
  if(shuttingDown)return;shuttingDown=true;
  console.log(`${signal}: stopping Telegram workers...`);
  stopTelegramSignalWorker();
  stopBybitPositionMonitor();
  if(researchTimer)clearInterval(researchTimer);
  server?.close();
  // Start all independent shutdown operations even when an adapter fails.
  // newsRuntime.stop first detaches its local event handlers; terminal MTProto closure prevents queued reconnects.
  const results=await Promise.allSettled([
    newsRuntime?.stop(),poiMonitor.stop(),TelegramClientManager.shutdownPersistent({terminal:true}),
    WEBHOOK_URL?Promise.resolve():Promise.resolve().then(()=>bot.stop()),
  ]);
  if(results.some(r=>r.status==='rejected'))console.warn('Shutdown incomplete');
};
const handleShutdown=signal=>void shutdown(signal).catch(()=>console.warn('Shutdown incomplete'));
process.once('SIGINT', () => handleShutdown('SIGINT'));
process.once('SIGTERM', () => handleShutdown('SIGTERM'));
