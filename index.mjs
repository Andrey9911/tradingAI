import express from 'express';
import { webhookCallback } from 'grammy';
import { createBot } from './src/bot.mjs';
import { createTelegramAuthMiniAppRouter } from './src/composers/telegramAuthMiniApp.mjs';
import { createExtensionApiRouter } from './src/composers/extensionApi.mjs';
import { createPoiFlowMonitor } from './src/services/poiFlowMonitor.mjs';
import {createOrderFlowTelegramNotifier} from './src/services/orderFlowTelegram.mjs';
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
const poiMonitor=createPoiFlowMonitor({notify:flowTelegram.notifyApproach,notifyEvents:flowTelegram.notifyEvents});
const bot = createBot(TOKEN,{poiMonitor,sendFlowReport:flowTelegram.sendReport});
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
startResearchWorker({
  onStatusUpdate: async (line) => console.log(line),
});

app.use(express.json({ limit: '8mb' }));
app.use(createTelegramAuthMiniAppRouter());
app.use(createExtensionApiRouter(bot,{poiMonitor}));

// Логика запуска в зависимости от наличия WEBHOOK_URL
if (WEBHOOK_URL) {
  // --- РЕЖИМ ВЕБХУКОВ ---
  
  // Используем встроенный в grammy адаптер для express
  app.use('/webhook', webhookCallback(bot, 'express'));

  app.listen(PORT, async () => {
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
  app.listen(PORT, () => {
    console.log(`Сервер (Express) запущен на порту ${PORT}`);
  });

  console.log('WEBHOOK_URL не задан. Запуск бота в режиме long polling...');
  //Запускаем самого бота
  bot.start({
    onStart: (botInfo) => {
      console.log(`Бот @${botInfo.username} успешно запущен!`);
    }
  });

const shutdown = async signal => {
  console.log(`${signal}: stopping Telegram workers...`);
  stopTelegramSignalWorker();
  stopBybitPositionMonitor();
  await poiMonitor.stop();
  await TelegramClientManager.shutdownPersistent();
  bot.stop();
};
process.once('SIGINT', () => void shutdown('SIGINT'));
process.once('SIGTERM', () => void shutdown('SIGTERM'));
}
