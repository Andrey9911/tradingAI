import assert from 'node:assert/strict';
import { normalizeSignalInput } from '../src/db/supabaseClient.mjs';
import { checkWaitingSignals } from '../src/composers/signals.mjs';

const normalized = normalizeSignalInput({
  channelId: 101,
  messageId: 202,
  symbol: '  btcusdt ',
  direction: ' LONG ',
  entryPrice: '100',
  poiLow: 120,
  poiHigh: 90,
  status: 'waiting',
});

assert.deepEqual(normalized, {
  channel_id: 101,
  message_id: 202,
  symbol: 'BTCUSDT',
  direction: 'long',
  entry_price: 100,
  poi_low: 90,
  poi_high: 120,
  image_path: null,
  status: 'WAITING',
});
assert.throws(
  () => normalizeSignalInput({ channelId: 1, messageId: 1, symbol: 'BTC', direction: 'flat', entryPrice: 1 }),
  /direction must be either long or short/,
);

const updates = [];
const aiDirections = [];
const tickerRequests = [];
const signals = [
  {
    id: 'expired', symbol: 'BTCUSDT', direction: 'long', entry_price: '100',
    poi_low: '90', poi_high: '110', created_at: '2026-11-28T12:00:00.000Z',
  },
  {
    id: 'broken-poi', symbol: 'ETHUSDT', direction: 'long', entry_price: '100',
    poi_low: '90', poi_high: '110', created_at: '2026-11-30T11:00:00.000Z',
  },
  {
    id: 'confirmed-short', symbol: 'XRP/USDT', direction: 'short', entry_price: '2',
    poi_low: '1.8', poi_high: '2.2', created_at: '2026-11-30T11:00:00.000Z',
  },
  {
    id: 'still-waiting', symbol: 'SOLUSDT', direction: 'long', entry_price: '150',
    poi_low: '140', poi_high: '160', created_at: '2026-11-30T11:00:00.000Z',
  },
  {
    id: 'rejected', symbol: 'ADAUSDT', direction: 'long', entry_price: '1',
    poi_low: '0.8', poi_high: '1.2', created_at: '2026-11-30T11:00:00.000Z',
  },
];
for (const signal of signals) signal.status = 'WAITING';

const prices = { ETHUSDT: 80, XRPUSDT: 2, SOLUSDT: 150, ADAUSDT: 1 };
const repository = {
  async getWaitingSignals() { return signals; },
  async updateSignalStatus(id, status) {
    updates.push([id, status]);
    return { id, status };
  },
};
const bybit = {
  async getInstrumentInfo(symbol, category) {
    if (symbol === 'XRPUSDT' && category === 'spot') return null;
    return { symbol, category };
  },
  async getTicker(symbol, category) {
    tickerRequests.push([symbol, category]);
    return { lastPrice: prices[symbol] };
  },
};
const ai = {
  async evaluateDiscoveredToken(input) {
    aiDirections.push([input.ticker, input.direction]);
    if (input.ticker === 'XRPUSDT') return { verdict: 'ПРОДАВАТЬ' };
    if (input.ticker === 'ADAUSDT') return { verdict: 'ИЗБЕГАТЬ' };
    return { verdict: 'ЖДАТЬ' };
  },
};

const results = await checkWaitingSignals({
  repository,
  bybit,
  ai,
  now: new Date('2026-11-30T12:00:00.000Z'),
  ttlHours: 24,
});

assert.deepEqual(results.map(result => [result.signal.id, result.status]), [
  ['expired', 'EXPIRED'],
  ['broken-poi', 'INVALIDATED'],
  ['confirmed-short', 'CONFIRMED'],
  ['still-waiting', 'WAITING'],
  ['rejected', 'INVALIDATED'],
]);
assert.deepEqual(updates, [
  ['expired', 'EXPIRED'],
  ['broken-poi', 'INVALIDATED'],
  ['confirmed-short', 'CONFIRMED'],
  ['still-waiting', 'WAITING'],
  ['rejected', 'INVALIDATED'],
]);
assert.deepEqual(aiDirections, [
  ['XRPUSDT', 'SHORT'],
  ['SOLUSDT', 'LONG'],
  ['ADAUSDT', 'LONG'],
]);
assert.deepEqual(tickerRequests, [
  ['ETHUSDT', 'spot'],
  ['XRPUSDT', 'linear'],
  ['SOLUSDT', 'spot'],
  ['ADAUSDT', 'spot'],
]);

console.log('signalPersistence tests passed');

const boundarySignals = [
  { id: 'terminal', status: 'CONFIRMED' },
  { id: 'up', status: 'WAITING', symbol: 'BTCUSDT', direction: 'long', entry_price: 100, created_at: '2026-11-30T11:00:00Z' },
  { id: 'down', status: 'WAITING', symbol: 'ETHUSDT', direction: 'short', entry_price: 100, created_at: '2026-11-30T11:00:00Z' },
  { id: 'later', status: 'WAITING', symbol: 'SOLUSDT', direction: 'long', entry_price: 100, next_check_at: '2026-11-30T13:00:00Z', created_at: '2026-11-30T11:00:00Z' },
];
const boundaryResults = await checkWaitingSignals({
  repository: { getWaitingSignals: async () => boundarySignals, updateSignalStatus: async (id, status) => ({ id, status }) },
  bybit: { getInstrumentInfo: async () => ({}), getTicker: async symbol => ({ lastPrice: symbol === 'BTCUSDT' ? 106 : symbol === 'ETHUSDT' ? 94 : 101 }) },
  ai: { evaluateDiscoveredToken: async () => assert.fail('AI must not run for terminal, moved or not-due signals') },
  now: new Date('2026-11-30T12:00:00Z'),
});
assert.deepEqual(boundaryResults.map(row => row.status), ['CONFIRMED', 'CONFIRMED', 'WAITING']);
const failedUpdate = await checkWaitingSignals({
  repository: { getWaitingSignals: async () => [{ ...signals[0] }], updateSignalStatus: async () => null },
  now: new Date('2026-11-30T12:00:00Z'),
});
assert.equal(failedUpdate[0].reason, 'check_failed');
