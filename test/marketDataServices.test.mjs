import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeCcxtCandles, normalizeCcxtSwapSymbol } from '../src/services/bybitService.mjs';
import { calculateMomentum, normalizeFredObservations, normalizeYahooCandles } from '../src/services/macroService.mjs';

test('normalizes CCXT perpetual symbols and OHLCV candles', () => {
  assert.equal(normalizeCcxtSwapSymbol('BTCUSDT'), 'BTC/USDT:USDT');
  const candles = normalizeCcxtCandles([[2_000, '100', '110', '90', '105', '42']]);
  assert.deepEqual(candles[0], {
    timestamp: 2_000, isoDate: '1970-01-01T00:00:02.000Z', open: 100, high: 110, low: 90, close: 105, volume: 42,
  });
});

test('filters FRED missing observations denoted by a dot', () => {
  assert.deepEqual(normalizeFredObservations([
    { date: '2026-01-01', value: '.' },
    { date: '2026-01-02', value: '4.25' },
  ]), [{ date: '2026-01-02', value: 4.25 }]);
});

test('calculates hourly velocity and cumulative momentum deterministically', () => {
  const candles = normalizeYahooCandles([
    { date: new Date('2026-10-28T10:00:00.000Z'), open: 100, high: 100, low: 100, close: 100, volume: 1 },
    { date: new Date('2026-10-28T10:30:00.000Z'), open: 100, high: 105, low: 100, close: 105, volume: 1 },
    { date: new Date('2026-10-28T11:00:00.000Z'), open: 105, high: 110, low: 105, close: 110, volume: 1 },
  ]);
  const result = calculateMomentum(candles, 60);
  assert.equal(result.velocityPctPerHour, 10);
  assert.equal(result.cumulativeReturnPct, 9.761904761904763);
  assert.equal(result.direction, 'up');
});

test('loads actual FRED release dates and filters them to the requested calendar period', async () => {
  const urls = [];
  const macro = new (await import('../src/services/macroService.mjs')).MacroService({
    fredApiKey: 'test-key',
    fetchImpl: async url => {
      urls.push(String(url));
      if (String(url).includes('/fred/series/release?')) {
        return { ok: true, json: async () => ({ releases: [{ id: 10, name: 'Consumer Price Index' }] }) };
      }
      return {
        ok: true,
        json: async () => ({ release_dates: [
          { date: '2026-10-01', release_id: 10, release_name: 'Consumer Price Index' },
          { date: '2025-01-01', release_id: 10, release_name: 'Consumer Price Index' },
        ] }),
      };
    },
  });
  const dates = await macro.getFredReleaseDates('CPIAUCSL', { startDate: '2026-01-01', endDate: '2026-10-28' });
  assert.deepEqual(dates.map(row => row.date), ['2026-10-01']);
  assert.ok(urls.some(url => url.includes('/fred/releases/dates?')));
  assert.ok(urls.every(url => !url.includes('/fred/series/observations?')));
});
