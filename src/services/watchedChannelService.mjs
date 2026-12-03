import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { TelegramClientManager } from './TelegramClientManager.mjs';

const STORE_FILE = process.env.TELEGRAM_WATCHED_CHANNELS_FILE
  || path.join(process.env.DATA_DIR || path.join(process.cwd(), 'data'), 'watched-telegram-channels.json');

let storeQueue = Promise.resolve();

function emptyStore() {
  return { version: 1, channels: [] };
}

function publicChannelHandle(value) {
  const raw = String(value || '').trim();
  const withoutUrl = raw.replace(/^https?:\/\/(?:www\.)?t\.me\//i, '');
  const username = withoutUrl.replace(/^@/, '').split(/[/?#]/)[0].trim();
  if (!/^[A-Za-z0-9_]{3,}$/.test(username)) {
    throw new Error('Нужна публичная ссылка t.me/channel_name или @channel_name.');
  }
  return `@${username}`;
}

function normalizeSearchText(value) {
  return String(value || '').trim().toLocaleLowerCase('ru-RU').replace(/ё/g, 'е').replace(/\s+/g, ' ');
}

export function matchesWatchedChannelQuery(channel, query) {
  const needle = normalizeSearchText(query);
  if (!needle) return false;
  return normalizeSearchText(channel?.title).includes(needle)
    || normalizeSearchText(channel?.username).includes(needle);
}

function channelFromEntity(entity) {
  const entityType = String(entity?.className || entity?.constructor?.name || '');
  if (entityType !== 'Channel') return null;
  const channelId = String(entity?.id ?? '').trim();
  if (!channelId) return null;
  const username = String(entity?.username || '').trim();
  const title = String(entity?.title || username || channelId).trim();
  return {
    channelId,
    username,
    handle: username ? `@${username}` : channelId,
    link: username ? `https://t.me/${username}` : '',
    title,
  };
}

async function persistWatchedChannel(row) {
  const prepared = { ...row, addedAt: row.addedAt || new Date().toISOString() };
  const operation = storeQueue.then(async () => {
    const store = await readStore();
    const duplicate = store.channels.find(channel =>
      String(channel.channelId) === prepared.channelId
      || (prepared.username && String(channel.username).toLowerCase() === prepared.username.toLowerCase()));
    if (duplicate) return { channel: duplicate, added: false };
    store.channels.push(prepared);
    await writeStore(store);
    return { channel: prepared, added: true };
  });
  storeQueue = operation.catch(() => {});
  return operation;
}

/** Searches channels and supergroups already visible in the authorized MTProto account. */
export async function findWatchedChannelCandidates(query, { limit = 20 } = {}) {
  const needle = normalizeSearchText(query);
  if (needle.length < 2) throw new Error('Введите минимум два символа названия канала.');
  return TelegramClientManager.runPersistentAction(async client => {
    const matches = [];
    for await (const dialog of client.iterDialogs({})) {
      const row = channelFromEntity(dialog?.entity);
      if (!row) continue;
      const title = normalizeSearchText(row.title);
      const username = normalizeSearchText(row.username);
      if (!matchesWatchedChannelQuery(row, needle)) continue;
      matches.push({ ...row, exact: title === needle || username === needle });
      if (matches.length >= limit) break;
    }
    return matches.sort((left, right) => Number(right.exact) - Number(left.exact)
      || left.title.localeCompare(right.title, 'ru'));
  });
}

export function addResolvedWatchedChannel(channel) {
  const row = channelFromEntity(channel) || channel;
  if (!row?.channelId || !row?.title) throw new Error('Выбранный MTProto-канал некорректен.');
  return persistWatchedChannel(row);
}

export async function resolveWatchedChannelEntity(client, channel) {
  if (channel.username || String(channel.handle || '').startsWith('@')) {
    return client.getEntity(channel.handle || `@${channel.username}`);
  }
  for await (const dialog of client.iterDialogs({})) {
    if (String(dialog?.entity?.id ?? '') === String(channel.channelId)) return dialog.entity;
  }
  throw new Error(`Канал "${channel.title || channel.channelId}" больше не найден среди MTProto-диалогов.`);
}

async function readStore() {
  try {
    const parsed = JSON.parse(await readFile(STORE_FILE, 'utf8'));
    return Array.isArray(parsed?.channels) ? parsed : emptyStore();
  } catch (error) {
    if (error.code === 'ENOENT') return emptyStore();
    console.error('watchedChannelService: failed to read channel store:', error);
    return emptyStore();
  }
}

async function writeStore(store) {
  await mkdir(path.dirname(STORE_FILE), { recursive: true });
  await writeFile(STORE_FILE, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
}

export async function listWatchedChannels() {
  await storeQueue;
  return (await readStore()).channels;
}

export async function addWatchedChannel(value) {
  const handle = publicChannelHandle(value);
  const entity = await TelegramClientManager.runPersistentAction(
    client => client.getEntity(handle),
  );
  const row = channelFromEntity(entity);
  if (!row) {
    throw new Error('Ссылка должна вести на Telegram-канал или супергруппу.');
  }
  return persistWatchedChannel(row);
}

export async function removeWatchedChannel(channelId) {
  const id = String(channelId);
  const operation = storeQueue.then(async () => {
    const store = await readStore();
    const next = store.channels.filter(channel => String(channel.channelId) !== id);
    const removed = next.length !== store.channels.length;
    if (removed) await writeStore({ ...store, channels: next });
    return removed;
  });
  storeQueue = operation.catch(() => {});
  return operation;
}

export { publicChannelHandle };

