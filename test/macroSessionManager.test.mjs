import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ACTIVE_TTL_MS,
  MacroSessionManager,
  calculateReleaseProfile,
  compareCurrentToHistory,
  easternReleaseTimestamp,
  getNearestUpcomingEvent,
} from '../src/services/macroSessionManager.mjs';

const now = Date.parse('2026-10-28T10:00:00.000Z');
const candles = [
  { timestamp: now - 60 * 60 * 1000, open: 100, high: 100, low: 100, close: 100, volume: 1 },
  { timestamp: now - 30 * 60 * 1000, open: 100, high: 105, low: 100, close: 105, volume: 1 },
  { timestamp: now, open: 105, high: 110, low: 105, close: 110, volume: 1 },
  { timestamp: now + 30 * 60 * 1000, open: 110, high: 115, low: 110, close: 115, volume: 1 },
  { timestamp: now + 60 * 60 * 1000, open: 115, high: 121, low: 115, close: 121, volume: 1 },
];

test('uses the active five-minute TTL within two hours of an event', () => {
  const manager = new MacroSessionManager({
    now: () => now,
    bybitService: {},
    macroService: {},
  });
  manager.calendar = [{ event: 'CPI', date: new Date(now + 90 * 60 * 1000).toISOString() }];
  assert.equal(manager.getMarketTtlMs(), ACTIVE_TTL_MS);
});

test('calculates release windows and matches current directional history', () => {
  const profile = calculateReleaseProfile(candles, now);
  assert.equal(profile.pre.velocityPctPerHour, 10);
  assert.equal(profile.post.velocityPctPerHour, 10);
  const historical = {
    releaseCases: [{ markets: { btc: profile, wti: profile, gold: profile } }],
    summary: { cases: 1, markets: { btc: { preVelocityPctPerHour: 10 } } },
  };
  const current = { btc: { momentum: profile.pre }, wti: { momentum: profile.pre }, gold: { momentum: profile.pre } };
  assert.equal(compareCurrentToHistory(current, historical).matchingCases, 1);
});

test('finds the earliest valid future event', () => {
  const event = getNearestUpcomingEvent([
    { event: 'Past', date: new Date(now - 1).toISOString() },
    { event: 'Later', date: new Date(now + 2 * 60 * 60 * 1000).toISOString() },
    { event: 'Soon', date: new Date(now + 60 * 60 * 1000).toISOString() },
  ], now);
  assert.equal(event.event, 'Soon');
});

test('converts an actual FRED release date and Eastern release clock to UTC', () => {
  assert.equal(new Date(easternReleaseTimestamp('2026-01-15', '08:30')).toISOString(), '2026-01-15T13:30:00.000Z');
  assert.equal(new Date(easternReleaseTimestamp('2026-07-15', '08:30')).toISOString(), '2026-07-15T12:30:00.000Z');
});

test('keeps successful market data when one Yahoo symbol fails', async () => {
  const hourly = [
    { timestamp: now - 60 * 60 * 1000, open: 100, high: 100, low: 100, close: 100, volume: 1 },
    { timestamp: now, open: 100, high: 101, low: 100, close: 101, volume: 1 },
  ];
  const manager = new MacroSessionManager({
    now: () => now,
    bybitService: {
      getCurrentMarketData: async () => ({ last: 101 }),
      getHistoricalCandles: async () => hourly,
    },
    macroService: {
      getIntradayCandles: async symbol => {
        if (symbol === 'CL=F') throw new Error('test Yahoo failure');
        return hourly;
      },
    },
  });
  const snapshot = await manager.refreshMarketSnapshot();
  assert.equal(snapshot.markets.btc.price, 101);
  assert.equal(snapshot.markets.wti, undefined);
  assert.equal(snapshot.markets.brent.price, 101);
  assert.equal(snapshot.markets.gold.price, 101);
  assert.equal(snapshot.markets.sp500.price, 101);
  assert.ok(manager.logs.some(entry => entry.source === 'Yahoo Finance' && entry.status === 'error'));
});
