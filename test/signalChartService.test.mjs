import assert from 'node:assert/strict';
import { buildSignalChartHtml, loadSignalChartData, signalChartTime } from '../src/services/signalChartService.mjs';

const period = 4 * 60 * 60 * 1000;
const postedAt = Date.UTC(2026, 0, 1, 1);
const anchor = postedAt - 60 * 60 * 1000;
assert.equal(signalChartTime({ message: { date: (postedAt + period) / 1000, forward_origin: { date: postedAt / 1000 } } }, postedAt + period), postedAt);

const candles = [{ t: anchor, o: 100, h: 110, l: 90, c: 102 }];
const liquidity = {
  capturedAt: postedAt + period,
  bidClusters: [{ minPrice: 90, maxPrice: 92 }],
  askClusters: [{ minPrice: 108, maxPrice: 110 }],
};
let request;
const data = await loadSignalChartData({
  bybit: { getKlines: async (...args) => { request = args; return candles; } },
  symbol: 'DEMOUSDT', description: 'DEMO 4h', postedAt, liquidity,
});
assert.equal(request[1], '240');
assert.equal(request[3].start, anchor - 35 * period);

const { html } = buildSignalChartHtml(data);
assert.match(html, /2026-01-01 01:00 UTC/);
assert.match(html, /90 – 92/);
assert.match(html, /108 – 110/);
assert.match(html, /#39d6a0/);
assert.match(html, /#ff6578/);
assert.match(html, /Точка на цене закрытия свечи/);

const missing = buildSignalChartHtml({ ...data, candles: [{ ...candles[0], t: anchor - period }], liquidity: null });
assert.match(missing.html, /Свеча в момент поста отсутствует/);
assert.match(missing.html, /Стакан для этого рынка недоступен/);
console.log('Signal chart tests passed');
