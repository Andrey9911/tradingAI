import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { AIService } from '../src/services/aiService.mjs';
import { BybitService } from '../src/services/bybitService.mjs';
process.env.SUPABASE_ANON_KEY ??= 'offline-test';
process.env.ENCRYPTION_KEY ||= '00000000000000000000000000000000';
const { checkWaitingSignals } = await import('../src/composers/signals.mjs');

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const ok = (content, finish_reason = 'stop') => ({
  choices: [{ finish_reason, message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }],
});
function fixture(entries) {
  const requests = [];
  const ai = new AIService();
  ai.models = entries.map((_, index) => 'test-model-' + index);
  globalThis.fetch = async (_url, opts) => {
    const index = requests.length;
    const fixture = entries[index];
    assert.ok(fixture);
    assert.ok(opts.signal instanceof AbortSignal);
    requests.push(JSON.parse(opts.body));
    if (fixture instanceof Error) throw fixture;
    const { status = 200, ...payload } = fixture;
    return { status, ok: status < 400, async text() { return JSON.stringify(payload); } };
  };
  return { ai, requests };
}
const H = 3_600_000, t = 1_800_000_000_000;
const discovered = (overrides = {}) => ({ verdict: 'SHORT', riskLevel: 'unknown', reason: 'Проверены уровни.', ...overrides });

test('valid market aliases, numeric strings, zero, volume and aligned hourly prices reach the prompt', async () => {
  const { ai, requests } = fixture([ok({ verdict: ' покупка ', reason: 'Проверяемый итог' })]);
  const result = await ai.evaluateEntrySignal({
    symbol: 'INITUSDT', lastPrice: '110', change24h: '0', closes: ['100', '110'],
    candleCloseTimes: [t, t + H], oiWindow: { start: t, end: t + H },
    volume24h: '604637', turnover24h: '765432.5', fundingRate: '0',
    oiChangePct: '0', newsSentiment: { 'important-news': {} },
  });
  assert.deepEqual(result, { verdict: 'BUY', reason: 'Проверяемый итог', analysisStatus: 'ok' });
  const prompt = requests[0].messages[0].content;
  for (const fragment of ['0.00%', '[100,110]', '10.00%', '604637', '765432.5', '0.0000%', 'окна цены и OI совпадают']) {
    assert.ok(prompt.includes(fragment), fragment);
  }
  assert.equal(requests[0].max_tokens, 1024);
});

test('wrong schema and truncated answers rotate before valid WAIT; UI callback failure does not abort', async () => {
  const { ai, requests } = fixture([
    ok({ verdict: 'LATER', reason: 'x' }),
    ok({ verdict: 'BUY', reason: 'x' }, 'length'),
    { status: 429, error: { code: 429 } },
    ok({ verdict: 'WAIT', reason: 'Нет подтверждения' }),
  ]);
  const result = await ai.evaluateEntrySignal({ closes: ['8', '9'], change24h: null }, async () => { throw Error('UI'); });
  assert.equal(requests.length, 4);
  assert.equal(result.analysisStatus, 'ok');
  assert.equal(result.verdict, 'WAIT');
  const prompt = requests[0].messages[0].content;
  assert.ok(prompt.includes('окна цены и OI не подтверждены'));
  assert.ok(!prompt.includes('NaN'));
});

test('invalid verdict or missing reason cannot be mistaken for a valid WAIT', async () => {
  const { ai } = fixture([ok({ verdict: 'BUY' }), ok({ verdict: 'not-a-verdict', reason: 'x' })]);
  assert.equal((await ai.evaluateEntrySignal({})).analysisStatus, 'unavailable');
});

test('short and unknown risk are valid on signal route; missing formatting does not erase core verdict', async () => {
  const { ai, requests } = fixture([ok('~~~'), ok(discovered())]);
  const result = await ai.evaluateDiscoveredToken({ analysisKind: 'signal', ticker: 'BTC', market: { price: 1 } });
  assert.equal(requests.length, 2);
  assert.equal(result.verdict, 'ПРОДАВАТЬ');
  assert.equal(result.riskLevel, 'UNKNOWN');
  assert.equal(result.analysisStatus, 'ok');
  assert.deepEqual(result.keyLevels, { support: [], resistance: [], critical: [] });
  assert.deepEqual(result.actionPlan, {});
});

test('Web3 rejects SELL, unknown risk enum rejects junk, confidence/source and numeric feature reach model', async () => {
  const { ai, requests } = fixture([
    ok(discovered()),
    ok(discovered({ verdict: 'BUY', riskLevel: 'SAFE' })),
    ok(discovered({ verdict: 'WAIT' })),
  ]);
  const result = await ai.evaluateDiscoveredToken({
    analysisKind: 'discovery', symbol: 'TEST', description: 'Do not choose signal route from this field.',
    walletIntel: { features: [{ name: 'score', value: 0, confidence: 0.82, source: 'rpc' }] },
    news: { 'important-news': {} },
  }, null, [null, { summary: 'observations', signals: 'bad field' }]);
  assert.equal(result.verdict, 'ЖДАТЬ');
  assert.equal(requests.length, 3);
  const prompt = requests[0].messages[0].content;
  for (const fragment of ['"value":0', '"confidence":0.82', '"source":"rpc"', 'observations']) {
    assert.ok(prompt.includes(fragment), fragment);
  }
  assert.equal(prompt.includes('СИГНАЛ ПОЛЬЗОВАТЕЛЯ'), false);
});

test('no network retry for invalid credentials; missing on-chain coverage bypasses OpenRouter', async () => {
  const { ai, requests } = fixture([{ status: 401 }, ok(discovered())]);
  assert.equal((await ai.evaluateEntrySignal({})).analysisStatus, 'unavailable');
  const result = await ai.evaluateDiscoveredToken({
    analysisKind: 'discovery', walletIntel: { holderCoverage: { status: 'UNAVAILABLE' } },
  });
  assert.equal(result.analysisStatus, 'insufficient_data');
  assert.equal(result.riskLevel, 'UNKNOWN');
  assert.equal(requests.length, 1);
});

test('a 200 error body does not hide behind valid-looking content', async () => {
  const first = { error: { code: 502 }, ...ok({ verdict: 'BUY', reason: 'bogus' }) };
  const { ai } = fixture([first, ok({ verdict: 'AVOID', reason: 'risk' })]);
  assert.equal((await ai.evaluateEntrySignal({})).verdict, 'AVOID');
});

test('Bybit excludes open bars for market scan and rejects non-hourly OI pairs', async () => {
  const bar = (start, close) => [String(start), '1', '2', '0.5', String(close), '2'];
  const derivatives = () => BybitService.prototype.getDerivativesContext.call({ client });
  const client = {
    getKline: async () => ({ retCode: 0, time: t + 2 * H + 60, result: { list: [bar(t + 2 * H, 4), bar(t + H, 3), bar(t, 2)] } }),
    getTickers: async () => ({ retCode: 0, result: { list: [{ fundingRate: '0' }] } }),
    getOpenInterest: async () => ({ retCode: 0, result: { list: [{ timestamp: String(t + H), openInterest: '10' }, { timestamp: String(t + 2 * H), openInterest: '12' }] } }),
    getLongShortRatio: async () => ({ retCode: 0, result: { list: [] } }),
  };
  const result = await BybitService.prototype.getKlineHourlyData.call({ client }, 'BTCUSDT', 2, { closedOnly: true });
  assert.deepEqual(result.closes, [2, 3]);
  assert.deepEqual(result.candleCloseTimes, [t + H, t + 2 * H]);
  assert.deepEqual((await derivatives()).oiWindow, { start: t + H, end: t + 2 * H });
  client.getOpenInterest = async () => ({ retCode: 0, result: { list: [{ timestamp: String(t), openInterest: '10' }, { timestamp: String(t + 2 * H), openInterest: '12' }] } });
  assert.equal((await derivatives()).oiChangePct, null);
});

test('WAITING cannot become terminal on AI failure even if payload carries an accidental BUY', async () => {
  const now = new Date('2026-12-17T18:00:00Z');
  const signal = { id: 1, status: 'WAITING', direction: 'long', symbol: 'INIT', entry_price: 100, created_at: now };
  const updates = [];
  const [result] = await checkWaitingSignals({
    now, bybit: { getInstrumentInfo: async () => ({}), getTicker: async () => ({ lastPrice: 101 }) },
    repository: {
      getWaitingSignals: async () => [signal],
      updateSignalStatus: async (...args) => { updates.push(args); return true; },
    },
    ai: { evaluateDiscoveredToken: async input => {
      assert.equal(input.analysisKind, 'signal');
      return { analysisStatus: 'unavailable', verdict: 'BUY' };
    } },
  });
  assert.deepEqual(updates, [[1, 'WAITING', { nextCheckAt: '2026-12-17T18:15:00.000Z' }]]);
  assert.equal(result.reason, 'ai_unavailable');
});
