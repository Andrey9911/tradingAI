import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import { TelegramClientManager } from './TelegramClientManager.mjs';
import { analyzeSignalImageStub } from './signalImageAnalysisService.mjs';
import { listWatchedChannels, resolveWatchedChannelEntity } from './watchedChannelService.mjs';
import { createSignal, getExistingMessageIds } from '../db/supabaseClient.mjs';

const SETUP_PATTERN = /\$([A-Z][A-Z0-9]{1,14})\s*4h\b/i;
const DEFAULT_STORAGE_DIR = path.join(process.cwd(), 'storage', 'signals');
let activeScan = null;
let workerTimer = null;

function messageText(message) {
  return String(message?.message || message?.text || '').trim();
}

function groupedId(message) {
  return message?.groupedId == null ? null : String(message.groupedId);
}

function hasPhoto(message) {
  return String(message?.media?.className || message?.media?.constructor?.name || '')
    === 'MessageMediaPhoto';
}

export function extractFourHourSetupSymbol(text) {
  const match = String(text || '').match(SETUP_PATTERN);
  if (!match) return null;
  const ticker = match[1].toUpperCase();
  return ticker;
  // return ticker.endsWith('USDT') ? ticker : `${ticker}USDT`;

}

export function collectSignalCandidates(messages) {
  const groups = new Map();
  for (const message of messages) {
    const key = groupedId(message) ? `album:${groupedId(message)}` : `message:${message.id}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(message);
  }

  const candidates = [];
  for (const group of groups.values()) {
    const rawText = group.map(messageText).filter(Boolean).join('\n');
    const symbol = extractFourHourSetupSymbol(rawText);
    const photoMessage = group.find(hasPhoto);
    if (!symbol || !photoMessage) continue;
    const captionMessage = group.find(message => extractFourHourSetupSymbol(messageText(message)));
    candidates.push({
      messageId: String(captionMessage?.id ?? photoMessage.id),
      symbol,
      rawText,
      photoMessage,
    });
  }
  return candidates;
}

function storedImagePath(absolutePath) {
  const relative = path.relative(process.cwd(), absolutePath);
  return relative.startsWith('..') ? absolutePath : relative.split(path.sep).join('/');
}

export class TelegramSignalIngestionService {
  constructor({
    manager = TelegramClientManager,
    repository = { createSignal, getExistingMessageIds },
    channelProvider = listWatchedChannels,
    analyzeImage = analyzeSignalImageStub,
    storageDir = process.env.SIGNAL_IMAGE_DIR || DEFAULT_STORAGE_DIR,
  } = {}) {
    this.manager = manager;
    this.repository = repository;
    this.channelProvider = channelProvider;
    this.analyzeImage = analyzeImage;
    this.storageDir = path.resolve(storageDir);
  }

  async scanChannel(channel) {
    const channelId = String(channel.channelId);
    const knownIds = await this.repository.getExistingMessageIds(channelId);
    const configuredColdStart = Number(process.env.TELEGRAM_SIGNAL_COLD_START_LIMIT || 10);
    const coldStartLimit = Number.isFinite(configuredColdStart)
      ? Math.max(1, Math.floor(configuredColdStart))
      : 100;
    const configuredIncremental = Number(process.env.TELEGRAM_SIGNAL_SCAN_LIMIT || 2000);
    const incrementalLimit = Number.isFinite(configuredIncremental)
      ? Math.max(coldStartLimit, Math.floor(configuredIncremental))
      : 2000;
    const limit = knownIds.size ? incrementalLimit : coldStartLimit;

    const messages = await this.manager.runPersistentAction(async client => {
      const collected = [];
      const entity = await resolveWatchedChannelEntity(client, channel);
      for await (const message of client.iterMessages(entity, { limit })) {
        const id = String(message?.id ?? '');
        if (knownIds.has(id)) break;
        if (id) collected.push(message);
      }
      return collected;
    });

    const candidates = collectSignalCandidates(messages);
    let saved = 0;
    for (const candidate of candidates) {
      if (knownIds.has(candidate.messageId)) continue;
      try {
        await mkdir(this.storageDir, { recursive: true });
        const filename = `${channelId}_${candidate.messageId}.jpg`;
        const absoluteImagePath = path.join(this.storageDir, filename);
        await this.manager.runPersistentAction(client => client.downloadMedia(
          candidate.photoMessage,
          { outputFile: absoluteImagePath },
        ));
        const imagePath = storedImagePath(absoluteImagePath);
        const analysis = await this.analyzeImage({
          imagePath,
          symbol: candidate.symbol,
          rawText: candidate.rawText,
        });
        const row = await this.repository.createSignal({
          channelId,
          messageId: candidate.messageId,
          symbol: candidate.symbol,
          direction: analysis.direction,
          entryPrice: analysis.entry_price,
          poiLow: analysis.poi_low,
          poiHigh: analysis.poi_high,
          status: analysis.status,
          imagePath,
        });
        if (row) {
          knownIds.add(candidate.messageId);
          saved += 1;
        }
      } catch (error) {
        console.error(`Telegram signal ingest failed for ${channel.handle}#${candidate.messageId}:`, error);
      }
    }

    return { channelId, handle: channel.handle, scanned: messages.length, matched: candidates.length, saved };
  }

  async scanAllChannels() {
    const channels = await this.channelProvider();
    const results = [];
    for (const channel of channels) {
      try {
        results.push(await this.scanChannel(channel));
      } catch (error) {
        console.error(`Telegram channel scan failed for ${channel.handle || channel.link}:`, error);
        results.push({ channelId: channel.channelId, handle: channel.handle, error: error.message });
      }
    }
    return results;
  }
}

//инициализация сервиса по умолчанию, который будет использоваться в фоновом процессе
const defaultIngestionService = new TelegramSignalIngestionService();

// Background worker functions
//проверка на наличие новых сигналов в телеграмме каждые 15 минут
export function runTelegramSignalIngestion() {
  if (activeScan) return activeScan;
  activeScan = defaultIngestionService.scanAllChannels().finally(() => {
    activeScan = null;
  });
  return activeScan;
}

export function startTelegramSignalWorker() {
  const enabled = String(process.env.TELEGRAM_SIGNAL_BACKGROUND_ENABLED || 'true').toLowerCase() !== 'false';
  if (!enabled || workerTimer) return workerTimer;
  const configuredMinutes = Number(process.env.TELEGRAM_SIGNAL_INTERVAL_MINUTES || 15);
  const minutes = Number.isFinite(configuredMinutes) ? Math.max(1, configuredMinutes) : 15;
  const run = () => void runTelegramSignalIngestion().catch(error => {
    console.error('Telegram signal background worker failed:', error);
  });
  run();
  workerTimer = setInterval(run, minutes * 60 * 1000);
  workerTimer.unref?.();
  return workerTimer;
}

export function stopTelegramSignalWorker() {
  if (workerTimer) clearInterval(workerTimer);
  workerTimer = null;
}
