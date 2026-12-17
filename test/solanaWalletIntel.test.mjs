import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createContext, SourceTextModule, SyntheticModule } from 'node:vm';

// Test the actual production modules without loading DB, Bybit, or external clients.
async function loadModule(path, deps = {}, extraSource = '', env = {}) {
  const context = createContext({
    process: { env }, URL, console: { log() {}, warn() {}, error() {} },
    fetch() { throw new Error('Unexpected network operation in offline test'); },
  });
  const source = await readFile(new URL(path, import.meta.url), 'utf8');
  const mod = new SourceTextModule(source + extraSource, { context, identifier: path });
  await mod.link(specifier => {
    const exports = deps[specifier];
    assert.ok(exports, 'Unstubbed dependency: ' + specifier);
    return new SyntheticModule(Object.keys(exports), function init() {
      for (const [key, value] of Object.entries(exports)) this.setExport(key, value);
    }, { context });
  });
  await mod.evaluate();
  return mod.namespace;
}

const walletDeps = {
  './tonService.mjs': { TonService: class {} },
  './aiService.mjs': { AIService: class {} },
  './bybitService.mjs': { getLiquidityLine() {} },
  './geckoOhlcvService.mjs': { GeckoOhlcvService: class {} },
  './topTradesService.mjs': { getTopTrades() {} },
};
const { WalletIntelService } = await loadModule('../src/services/walletIntelService.mjs', walletDeps);

function fixture({ rows, owners, supply = 100, historyMissing = [] }) {
  const service = new WalletIntelService({ maxHolderWallets: 9 });
  const requests = [];
  const histories = [];
  service.solanaRpc = async (method, params) => {
    requests.push([method, params]);
    if (method === 'getTokenLargestAccounts') return { value: rows };
    if (method === 'getTokenSupply') return { value: { uiAmountString: String(supply) } };
    if (method === 'getMultipleAccounts') return { value: params[0].map(addr => {
      const owner = owners[addr];
      return owner ? { data: { parsed: { info: { owner } } } } : null;
    }) };
    assert.fail('Unexpected RPC method ' + method);
  };
  service.analyzeSolanaWallet = async (wallet, tokenAccount) => {
    histories.push([wallet, tokenAccount]);
    if (historyMissing.includes(wallet)) throw new Error('history unavailable');
    return { walletAgeDays: 60, txCountSample: 8, enteredTokenAtSec: null, fundingSource: '' };
  };
  service.fetchDevWalletHistory = async () => assert.fail('Unverified creator history');
  return { service, requests, histories };
}
const token = { chain: 'sol', address: 'Mint', symbol: 'TST', ageMinutes: 90 };
const row = (address, amount) => ({ address, uiAmountString: String(amount) });

test('ranks unique owners and applies the threshold after aggregating; one owner batch', async () => {
  const f = fixture({
    rows: [row('a', 3), row('b', 4), row('c', 3), row('d', 2)],
    owners: { a: 'OwnerX', b: 'OwnerY', c: 'OwnerX', d: 'ownerx' },
  });
  const result = await f.service.analyzeToken(token);
  assert.equal(result.holderCoverage.status, 'SAMPLED');
  assert.equal(result.holderCoverage.sampledOwners, 3);
  assert.equal(result.holderDistribution.topHolderPct, 6);
  assert.equal(result.holderDistribution.top5Pct, 12);
  assert.equal(result.holderDistribution.highSupplyWallets, 1);
  assert.equal(result.holderDistribution.analyzedWallets, 3);
  assert.equal(result.knowledgeGraph.nodes.filter(n => n.address === 'OwnerX').length, 1);
  assert.deepEqual(f.histories, [['OwnerX', 'a'], ['OwnerY', 'b'], ['ownerx', 'd']]);
  const [batch] = f.requests.filter(([method]) => method === 'getMultipleAccounts');
  assert.equal(f.requests.filter(([method]) => method === 'getMultipleAccounts').length, 1);
  assert.deepEqual([...batch[1][0]], ['a','b','c','d']);
  assert.equal(batch[1][1].encoding, 'jsonParsed');
});

test('uses the RPC sample before limiting wallet histories and does not invent a creator', async () => {
  const f = fixture({ rows: [row('a',30), row('b',29), row('c',23)], owners: { a:'Pool',b:'B',c:'B' } });
  f.service.maxHolderWallets = 1;
  const result = await f.service.analyzeToken({ ...token, devWallet: 'Pool' });
  assert.equal(result.holderDistribution.topHolderPct, 52);
  assert.deepEqual(f.histories, [['B','b']]);
  assert.equal(result.devWallet, '');
  assert.equal(result.previousRugpulls, null);
  assert.equal(result.features.find(x => x.name === 'developer_trust').value, 'UNKNOWN');
  assert.ok(result.knowledgeGraph.nodes.every(node => !node.roles.includes('developer')));
});

test('empty data, invalid supply and impossible amounts cannot return LOW', async () => {
  for (const config of [
    { rows: [], owners: {} },
    { rows: [row('a', 5)], owners: { a:'A' }, supply: 0 },
    { rows: [row('a', 101)], owners: { a:'A' }, supply: 100 },
  ]) {
    const f = fixture(config);
    const result = await f.service.analyzeToken(token);
    assert.equal(result.riskLevel, 'UNKNOWN');
    assert.equal(result.holderCoverage.status, 'UNKNOWN');
    assert.equal(result.holderDistribution.topHolderPct, null);
    assert.equal(result.features.some(x => x.value === 'LOW'), false);
    assert.equal(f.requests.length, 2);
  }
});

test('partially resolved owner snapshot stays unknown and does not start wallet history requests', async () => {
  const f = fixture({ rows: [row('a', 5), row('b', 4)], owners: { a:'A' } });
  const result = await f.service.analyzeToken(token);
  assert.equal(result.holderCoverage.status, 'PARTIAL');
  assert.equal(result.holderCoverage.resolvedAccounts, 1);
  assert.equal(result.riskLevel, 'UNKNOWN');
  assert.equal(result.holderDistribution.top5Pct, null);
  assert.deepEqual(f.histories, []);
});

test('missing wallet history keeps visible balances but does not assert linked wallets or low risk', async () => {
  const f = fixture({ rows: [row('a', 5), row('b', 4)], owners: { a:'A', b:'B' }, historyMissing:['B'] });
  const result = await f.service.analyzeToken(token);
  assert.equal(result.holderCoverage.status, 'PARTIAL');
  assert.equal(result.riskLevel, 'UNKNOWN');
  assert.equal(result.holderDistribution.top5Pct, 9);
  assert.equal(result.holderDistribution.analyzedWallets, 1);
  assert.equal(result.connectedWallets, null);
  assert.equal(result.fundingCluster.isClustered, null);
});

test('RPC exception returns explicit unknown; default URL never uses undefined values', async () => {
  const service = new WalletIntelService();
  assert.equal(service.solanaRpcUrl, 'https://api.mainnet-beta.solana.com');
  service.solanaRpc = async () => { throw new Error('RPC unavailable'); };
  const result = await service.analyzeToken(token);
  assert.equal(result.riskLevel, 'UNKNOWN');
  assert.equal(result.holderCoverage.status, 'UNKNOWN');
  assert.equal(result.holderDistribution.topHolderPct, null);
});

test('configured RPC retains existing query parameters and does not overwrite an explicit key', async () => {
  for (const [url, expected] of [
    ['https://rpc.example.test/path?region=1', 'secret-fake'],
    ['https://rpc.example.test/path?region=1&api-key=already-set', 'already-set'],
  ]) {
    const ns = await loadModule('../src/services/walletIntelService.mjs', walletDeps, '',
      { SOLANA_RPC_URL:url, SOLANA_RPC_KEY:'secret-fake' });
    const configured = new URL(new ns.WalletIntelService().solanaRpcUrl);
    assert.equal(configured.searchParams.get('region'), '1');
    assert.equal(configured.searchParams.get('api-key'), expected);
  }
});

test('both AI routes return WAIT and UNKNOWN without calling the model on incomplete Solana input', async () => {
  const chain = new Proxy(() => chain, { get: () => chain });
  const { AIService } = await loadModule('../src/services/aiService.mjs', { zod: { z: chain } });
  const ai = { chatWithModelFallback() { assert.fail('Unexpected model call'); } };
  for (const input of [
    { walletIntel: { holderCoverage: { status: 'UNKNOWN' } } },
    { ticker: 'TEST', onchain: { holderCoverage: { status: 'PARTIAL' } } },
  ]) {
    const result = await AIService.prototype.evaluateDiscoveredToken.call(ai, input);
    assert.equal(result.verdict, 'ЖДАТЬ');
    assert.equal(result.riskLevel, 'UNKNOWN');
    assert.ok(result.dataLimitations.length > 0);
  }
});
