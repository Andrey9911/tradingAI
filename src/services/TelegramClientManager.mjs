import { access, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';

const SESSION_FILE = process.env.TELEGRAM_MTPROTO_SESSION_FILE
  || path.join(process.env.DATA_DIR || process.cwd(), 'session.txt');
const DEFAULT_CONNECT_DELAY_MS = 1500;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function readApiConfig() {
  const apiId = Number(process.env.TELEGRAM_MTPROTO_API_ID);
  const apiHash = process.env.TELEGRAM_MTPROTO_API_HASH;
  if (!Number.isFinite(apiId) || apiId <= 0) {
    throw new Error('TELEGRAM_MTPROTO_API_ID must be set in .env and numeric.');
  }
  if (!apiHash) {
    throw new Error('TELEGRAM_MTPROTO_API_HASH must be set in .env.');
  }
  return { apiId, apiHash };
}

async function safeDisconnect(client) {
  if (!client) return;
  try {
    await client.disconnect();
  } catch {}
}

function isFloodWaitError(error) {
  return Number.isFinite(Number(error?.seconds))
    && (/FLOOD/i.test(String(error?.errorMessage || error?.message || ''))
      || error?.name === 'FloodWaitError');
}

function isConnectionError(error) {
  return /disconnect|connection|socket|timeout|ECONNRESET|EPIPE/i.test(
    String(error?.code || error?.message || ''),
  );
}

export class TelegramClientManager {
  static lastConnectAt = 0;
  static persistentClient = null;
  static persistentInitPromise = null;
  static persistentQueue = Promise.resolve();
  static persistentClosing = false;

  static sessionFilePath() {
    return SESSION_FILE;
  }

  static async hasSessionFile() {
    try {
      await access(SESSION_FILE);
      const text = (await readFile(SESSION_FILE, 'utf8')).trim();
      return Boolean(text);
    } catch {
      return false;
    }
  }

  static async readSessionString() {
    const text = (await readFile(SESSION_FILE, 'utf8')).trim();
    if (!text) throw new Error('session.txt is empty.');
    return text;
  }

  static async saveSessionString(sessionString) {
    const text = String(sessionString || '').trim();
    if (!text) throw new Error('Cannot save empty MTProto session.');
    await writeFile(SESSION_FILE, `${text}\n`, 'utf8');
    await TelegramClientManager.shutdownPersistent();
  }

  static async waitBeforeConnect() {
    const delayMs = Number(process.env.TELEGRAM_MTPROTO_CONNECT_DELAY_MS || DEFAULT_CONNECT_DELAY_MS);
    const safeDelayMs = Number.isFinite(delayMs) && delayMs >= 0 ? delayMs : DEFAULT_CONNECT_DELAY_MS;
    const elapsed = Date.now() - TelegramClientManager.lastConnectAt;
    if (elapsed < safeDelayMs) await sleep(safeDelayMs - elapsed);
    TelegramClientManager.lastConnectAt = Date.now();
  }

  static async runAction(actionCallback) {
    const { apiId, apiHash } = readApiConfig();
    const session = await TelegramClientManager.readSessionString();
    return TelegramClientManager.runWithSession(session, actionCallback, { apiId, apiHash });
  }

  static async runAuthAction(actionCallback) {
    const { apiId, apiHash } = readApiConfig();
    return TelegramClientManager.runWithSession('', actionCallback, { apiId, apiHash });
  }

  static async runWithSession(sessionString, actionCallback, { apiId, apiHash } = readApiConfig()) {
    if (typeof actionCallback !== 'function') throw new TypeError('actionCallback must be a function');
    if (TelegramClientManager.persistentClosing) throw new Error('Telegram client is shutting down');
    await TelegramClientManager.waitBeforeConnect();
    if (TelegramClientManager.persistentClosing) throw new Error('Telegram client is shutting down');
    const client = new TelegramClient(
      new StringSession(sessionString || ''),
      apiId,
      apiHash,
      { connectionRetries: 3 },
    );
    try {
      await client.connect();
      return await actionCallback(client, { apiId, apiHash });
    } finally {
      await safeDisconnect(client);
    }
  }

  static isPersistentConnected() {
    return Boolean(TelegramClientManager.persistentClient?.connected);
  }

  static async ensurePersistentClient() {
    if (TelegramClientManager.persistentClosing) throw new Error('Telegram client is shutting down');
    if (TelegramClientManager.isPersistentConnected()) {
      return TelegramClientManager.persistentClient;
    }
    if (TelegramClientManager.persistentInitPromise) {
      return TelegramClientManager.persistentInitPromise;
    }

    TelegramClientManager.persistentInitPromise = (async () => {
      await safeDisconnect(TelegramClientManager.persistentClient);
      TelegramClientManager.persistentClient = null;

      const { apiId, apiHash } = readApiConfig();
      const session = await TelegramClientManager.readSessionString();
      await TelegramClientManager.waitBeforeConnect();
      if (TelegramClientManager.persistentClosing) throw new Error('Telegram client is shutting down');
      const client = new TelegramClient(
        new StringSession(session),
        apiId,
        apiHash,
        { connectionRetries: 5 },
      );
      try {
        await client.connect();
        if (TelegramClientManager.persistentClosing) throw new Error('Telegram client is shutting down');
        if (!(await client.checkAuthorization())) throw new Error('Telegram MTProto session is not authorized.');
        if (TelegramClientManager.persistentClosing) throw new Error('Telegram client is shutting down');
        TelegramClientManager.persistentClient = client;
        return client;
      } catch (error) {await safeDisconnect(client);throw error;}
    })().finally(() => {
      TelegramClientManager.persistentInitPromise = null;
    });

    return TelegramClientManager.persistentInitPromise;
  }

  /** Warms the shared MTProto connection without exposing the client instance. */
  static async initializePersistent() {
    if (TelegramClientManager.persistentClosing) return false;
    if (!(await TelegramClientManager.hasSessionFile())) return false;
    await TelegramClientManager.ensurePersistentClient();
    return true;
  }

  /**
   * Runs one serialized action on the shared MTProto connection.
   * The client is valid only inside actionCallback, matching the runAction contract.
   */
  static async runPersistentAction(actionCallback, { retryFloodWait = true } = {}) {
    if (typeof actionCallback !== 'function') throw new TypeError('actionCallback must be a function');

    const execute = async () => {
      if (TelegramClientManager.persistentClosing) throw new Error('Telegram client is shutting down');
      const client = await TelegramClientManager.ensurePersistentClient();
      if (TelegramClientManager.persistentClosing) throw new Error('Telegram client is shutting down');
      try {
        return await actionCallback(client);
      } catch (error) {
        if (isFloodWaitError(error)) {
          const seconds = Math.max(0, Number(error.seconds));
          const configuredMax = Number(process.env.TELEGRAM_MTPROTO_FLOOD_WAIT_MAX_SECONDS || 60);
          const maxSeconds = Number.isFinite(configuredMax) ? Math.max(0, configuredMax) : 60;
          console.warn(`Telegram MTProto FloodWait: ${seconds}s`);
          if (retryFloodWait && seconds <= maxSeconds) {
            await sleep((seconds + 1) * 1000);
            if (TelegramClientManager.persistentClosing) throw new Error('Telegram client is shutting down');
            return actionCallback(client);
          }
        }
        if (isConnectionError(error) || !client.connected) {
          await safeDisconnect(client);
          if (TelegramClientManager.persistentClient === client) {
            TelegramClientManager.persistentClient = null;
          }
        }
        throw error;
      }
    };

    const operation = TelegramClientManager.persistentQueue.then(execute, execute);
    TelegramClientManager.persistentQueue = operation.catch(() => {});
    return operation;
  }

  static async shutdownPersistent({terminal=false}={}) {
    // Session replacement remains reversible; a process shutdown must reject queued and future connection attempts.
    if (terminal) TelegramClientManager.persistentClosing=true;
    let client = TelegramClientManager.persistentClient;
    if (!client && TelegramClientManager.persistentInitPromise) {
      try {
        client = await TelegramClientManager.persistentInitPromise;
      } catch {}
    }
    TelegramClientManager.persistentClient = null;
    await safeDisconnect(client);
  }
}
