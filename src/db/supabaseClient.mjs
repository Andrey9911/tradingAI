import { createClient } from '@supabase/supabase-js';
import 'dotenv/config.js';
import { LocalSignalStore } from './localSignalStore.mjs';
import { makeOpenPositionStore } from './openPositionStore.mjs';

const SUPABASE_PROJECT_URL = 'https://yldduejqtssziidpgksu.supabase.co';

const sharedKey = process.env.SUPABASE_ANON_KEY?.trim();
const sharedClientUsesServerKey = sharedKey?.startsWith('sb_secret_') && sharedKey.length > 'sb_secret_'.length;
export const supabase = createClient(SUPABASE_PROJECT_URL, sharedKey);

/** Reuse the existing server client when its historical env name holds a secret. */
export function createOpenPositionStore(env = process.env, clientFactory = createClient) {
  if (env.POSITION_MONITOR_ENABLED !== 'true') return null;

  // This is the same client already used by signals and settings, not a browser client.
  if (sharedClientUsesServerKey) return makeOpenPositionStore(supabase);

  const key = env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!key || key === sharedKey || key === env.SUPABASE_ANON_KEY?.trim() || key.startsWith('sb_publishable_')) {
    throw new Error('Для записи позиций нужен серверный ключ: sb_secret_ в текущем серверном клиенте или SUPABASE_SERVICE_ROLE_KEY');
  }

  const client = clientFactory(SUPABASE_PROJECT_URL, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  return makeOpenPositionStore(client);
}

const signalStore = new LocalSignalStore({ client: supabase });
export function ensureSignalDatabaseConnection() { return signalStore.ensureConnection(); }

const SIGNAL_DIRECTIONS = new Set(['long', 'short']);
const SIGNAL_STATUSES = new Set([
  'ANALYZING',
  'WAITING',
  'CONFIRMED',
  'EXPIRED',
  'INVALIDATED',
]);

function nullableNumber(value, field) {
  if (value == null || value === '') return null;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new TypeError(`${field} must be a finite number`);
  return parsed;
}

/** Normalizes and validates a row before it reaches PostgREST. */
export function normalizeSignalInput(input = {}) {
  const direction = String(input.direction || '').trim().toLowerCase();
  if (!SIGNAL_DIRECTIONS.has(direction)) {
    throw new TypeError('direction must be either long or short');
  }

  const symbol = String(input.symbol || '').trim().toUpperCase();
  if (!symbol) throw new TypeError('symbol is required');

  const entryPrice = nullableNumber(input.entry_price ?? input.entryPrice, 'entry_price');
  if (entryPrice == null) throw new TypeError('entry_price is required');

  let poiLow = nullableNumber(input.poi_low ?? input.poiLow, 'poi_low');
  let poiHigh = nullableNumber(input.poi_high ?? input.poiHigh, 'poi_high');
  if (poiLow != null && poiHigh != null && poiLow > poiHigh) {
    [poiLow, poiHigh] = [poiHigh, poiLow];
  }

  const row = {
    channel_id: input.channel_id ?? input.channelId,
    message_id: input.message_id ?? input.messageId,
    symbol,
    direction,
    entry_price: entryPrice,
    poi_low: poiLow,
    poi_high: poiHigh,
    image_path: input.image_path ?? input.imagePath ?? null,
  };

  if (row.channel_id == null) throw new TypeError('channel_id is required');
  if (row.message_id == null) throw new TypeError('message_id is required');
  if (input.status != null) {
    const status = String(input.status).trim().toUpperCase();
    if (!SIGNAL_STATUSES.has(status)) throw new TypeError(`Unsupported signal status: ${status}`);
    row.status = status;
  }
  if (input.next_check_at ?? input.nextCheckAt) {
    row.next_check_at = input.next_check_at ?? input.nextCheckAt;
  }

  return row;
}

/** Signal writes are durable locally when the database is unavailable. */
export function createSignal(input) {
  return signalStore.write(normalizeSignalInput(input), 'create');
}

export function upsertSignal(input) {
  return signalStore.write(normalizeSignalInput(input), 'upsert');
}

export function getWaitingSignals() { return signalStore.waiting(); }

export function getExistingMessageIds(channelId) { return signalStore.existing(channelId); }

export function updateSignalStatus(id, status, { nextCheckAt } = {}) {
  const normalizedStatus = String(status || '').trim().toUpperCase();
  if (!SIGNAL_STATUSES.has(normalizedStatus)) {
    throw new TypeError(`Unsupported signal status: ${normalizedStatus}`);
  }
  const patch = { status: normalizedStatus, updated_at: new Date().toISOString() };
  if (nextCheckAt) patch.next_check_at = nextCheckAt;
  return signalStore.update(id, patch);
}
