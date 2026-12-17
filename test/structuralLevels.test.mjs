import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AIService } from '../src/services/aiService.mjs';
import { GeckoOhlcvService } from '../src/services/geckoOhlcvService.mjs';
import { buildSignalStructuralContext, calculateStructuralZones, calendarWeeksFromDaily,
  formatStructuralLevelMap, makeStructuralLevelMap } from '../src/services/structuralLevels.mjs';

const D = 86_400_000, T = Date.parse('2026-01-05T00:00:00Z');
const day = (i, low = 99, high = 101) => [T + i * D, 100, high, low, 100, 10];
const asSeconds = rows => rows.map(([ms, ...rest]) => [ms / 1000, ...rest]);
const fixture = (duration = D) => Array.from({length: 43}, (_, i) => [
  T + i * duration, 100, [8,16,24].includes(i) ? 120 : [30,36].includes(i) ? 104 : 101,
  [7,15,23].includes(i) ? 80 : [31,37].includes(i) ? 96 : 99, 100, 10,
]);

test('select nearer zone AND a stronger farther zone, with direction and confluence', () => {
  const a = calculateStructuralZones(fixture(), '1d', { asOf: T + 43 * D });
  const b = calculateStructuralZones(fixture(7 * D), '1w', { asOf: T + 43 * 7 * D });
  const map = makeStructuralLevelMap({ source: 'Bybit spot', referencePrice: 100, daily: a, weekly: b });
  for (const f of Object.values(map.timeframes)) {
    for (const side of ['support','resistance']) {
      assert.deepEqual(f[side].map(z => z.role), ['nearest','structural']);
      assert.deepEqual(f[side].map(z => z.touches), [2,3]);
      assert.ok(f[side].every(z => z.agree && (side === 'support' ? z.high < 100 : z.low > 100)));
      assert.ok(f[side][0].distancePct < f[side][1].distancePct);
    }
  }
  assert.match(formatStructuralLevelMap(map), /1D[\s\S]*1W/);
});

test('still-open candles do not confirm a pivot or move the zone', () => {
  const rows = fixture();
  rows[40] = day(40, 50, 101);
  const result = calculateStructuralZones(rows, '1d', { asOf: T + 42 * D });
  assert.deepEqual(result, calculateStructuralZones(rows.slice(0,42), '1d', { asOf: T + 42 * D }));
  assert.equal(result.support.some(z => z.low < 51 && z.high > 49), false);
  assert.equal(calculateStructuralZones(rows, '1d', { asOf:T + 43 * D }).support.some(z => z.low < 51 && z.high > 49), true);
});

test('reject stale or fragmented recent history rather than bridging a gap', () => {
  const a = fixture().filter((_,i) => i !== 36);
  assert.equal(calculateStructuralZones(a, '1d', { asOf:T + 43 * D }).status,'insufficient_data');
  assert.equal(calculateStructuralZones(fixture(), '1d', { asOf:T + 44 * D }).status,'insufficient_data');
});

test('calendar weeks start on Monday UTC; partial or duplicated periods do not become levels', () => {
  const rows = asSeconds(Array.from({length:23}, (_,i) => day(i)));
  const [first, second] = calendarWeeksFromDaily(rows.slice(2), T + 23 * D);
  assert.equal(first[0], (T + 7 * D)/1000);
  assert.equal(second[0], (T + 14 * D)/1000);
  assert.equal(first[5],70);
  assert.equal(calendarWeeksFromDaily([...rows,rows[7]], T+23*D).length,2);
  assert.equal(calendarWeeksFromDaily(rows, T+20*D).length,2);
});

test('DEX report never borrows CEX levels when token history is missing', () => {
  const daily = calculateStructuralZones(fixture(), '1d', { asOf:T+43*D });
  const dex = buildSignalStructuralContext({ dexSelected:true, tokenData:{price:1}, bybitPrice:100, daily });
  assert.equal(dex.source,'GeckoTerminal');
  assert.equal(dex.timeframes['1d'].status,'insufficient_data');
  assert.match(formatStructuralLevelMap(dex), /Недостаточно/);
  const cex = buildSignalStructuralContext({ dexSelected:false, bybitPrice:100, daily });
  assert.equal(cex.timeframes['1d'].support[0].touches,2);
});

test('Gecko service reuses one daily request for DEX 1D/1W and passes token identity', async () => {
  const asOf = Date.now();
  const monday = Date.parse('2026-01-05T00:00:00Z');
  const dates = Array.from({length:350},(_,i)=>[(Math.floor(asOf/D)-350+i)*D,100,101,99,100,10]);
  assert.ok(asOf > monday);
  const gecko = new GeckoOhlcvService();
  const calls = [];
  gecko.fetchOhlcvCandles = async (...args) => { calls.push(args); return args[2]==='day' ? asSeconds(dates) : []; };
  const data = await gecko.analyzeTokenTechnicalAnalysis('solana','TokenA','PoolA');
  assert.deepEqual(calls.filter(c=>c[2]==='day'), [['solana','PoolA','day',1,350,'TokenA']]);
  assert.equal(data.structuralZones['1d'].status,'ok');
  assert.equal(data.structuralZones['1w'].status,'ok');
  assert.ok(data.timeframes['1w'].candlesCount >= 48);
});

test('real AIService receives the structural map as conditional context with no extra request', async () => {
  const ai = new AIService();
  const prompts = [];
  ai.chatWithModelFallback = async opts => {
    prompts.push(opts.messages[0].content);
    const content = JSON.stringify({ verdict:'WAIT', riskLevel:'UNKNOWN',reason:'Условный сценарий' });
    opts.validateContent(content);
    return { choices:[{message:{content}}] };
  };
  const daily = calculateStructuralZones(fixture(),'1d',{asOf:T + 43*D});
  const structuralLevels = makeStructuralLevelMap({source:'Bybit spot',daily});
  await ai.evaluateDiscoveredToken({analysisKind:'signal',ticker:'BTC',structuralLevels});
  assert.equal(prompts.length,1);
  assert.match(prompts[0], /Старшие зоны 1D\/1W[\s\S]*"role":"structural"/);
  assert.match(prompts[0], /Не подменяй ей вход, стоп или POI/);
});
