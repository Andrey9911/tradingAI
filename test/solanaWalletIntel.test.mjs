import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { buildDexWalletEvidence } from '../src/services/dexWalletEvidence.mjs';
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
  './dexWalletEvidence.mjs': { buildDexWalletEvidence },
  './tonService.mjs': { TonService: class {} },
  './aiService.mjs': { AIService: class {} },
  './bybitService.mjs': { getLiquidityLine() {} },
  './geckoOhlcvService.mjs': { GeckoOhlcvService: class {} },
  './topTradesService.mjs': { getTopTrades() {}, normalizeIndexedSwap() {} },
};
const { WalletIntelService, buildKnowledgeGraph, detectFundingCluster, parseSystemFunding, classifyTransferPattern } = await loadModule('../src/services/walletIntelService.mjs', walletDeps);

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


test('real Solana native funding keeps transaction evidence; balance changes and failed instructions do not', () => {
  const instruction = { program: 'system', parsed: { type: 'transfer',
    info: { source: 'Source', destination: 'Target', lamports: 100 } } };
  const good = { blockTime: 123, transaction: { signatures: ['sig'], message: { instructions: [] } },
    meta: { err:null, innerInstructions: [{ instructions:[instruction] }] } };
  assert.equal(parseSystemFunding(good, 'Target').txId, 'sig');
  assert.equal(parseSystemFunding(good, 'Target').from, 'Source');
  assert.equal(parseSystemFunding({ ...good, meta: { ...good.meta, err:'Failed' } }, 'Target'), null);
  assert.equal(parseSystemFunding({ ...good, meta: { err:null, preBalances:[1,8], postBalances:[8,1] } }, 'Target'), null);
  const wrong = { ...instruction, parsed: { ...instruction.parsed, type:'createAccount' } };
  assert.equal(parseSystemFunding({ ...good, meta: { err:null, innerInstructions:[{instructions:[wrong]}] } }, 'Target'), null);
});

const funding = (wallet, from, atSec) => ({ wallet, pct: 7,
  fundingEvidence: { kind:'native_transfer', provider:'test', txId:'tx-'+wallet, from, to:wallet, atSec } });
test('funding cluster deduplicates addresses and excludes late wallets and unrelated funders', () => {
  const a = funding('A', 'X', 1000);
  const b = funding('B', 'X', 1040);
  const late = funding('C', 'X', 1900);
  const other = funding('D', 'Y', 1010);
  const result = detectFundingCluster({ highSupplyWallets:[a,a,b,late,other] });
  assert.equal(result.value, 'SHARED_SOURCE');
  assert.deepEqual([...result.wallets], ['A','B']);
  assert.equal(detectFundingCluster({ highSupplyWallets:[a,a,other] }).isClustered, null);
  const pattern = classifyTransferPattern({ behavior: 'sell_pressure', highSupplyWallets:[a,other],
    holderDistribution:{topHolderPct: 7,top5Pct:14} });
  assert.equal(pattern.value, 'sell_pressure');
});

const swap = (txId, atSec, actor) => ({ kind:'indexed_swap', provider:'geckoterminal', side:'buy',
  actorRole:'transaction_sender', txId, atSec, actor });
test('graph contains funder nodes and keeps direct transfer, common source and timing separate', () => {
  const graph = buildKnowledgeGraph({ tokenCreatedAtSec:1000, holderWallets: [
    { ...funding('A','External',1000), earlySwap:swap('buy-a',1010,'A') },
    { ...funding('B','External',1020), earlySwap:swap('buy-b',1019,'B') },
    { wallet:'C', earlySwap:swap('before',999,'C') },
    { wallet:'D', entryEvidence:{ kind:'token_transfer', txId:'airdrop', atSec:1015 } },
    { wallet:'E', entryEvidence:{ kind:'account_activity', txId:'account-init', atSec:1016 } },
    { ...funding('F','Different',1000), earlySwap:swap('buy-b',1019) },
  ] });
  assert.ok(graph.edges.every(e => graph.nodes.some(n => n.address === e.source)
    && graph.nodes.some(n => n.address === e.target)));
  assert.ok(graph.nodes.find(n => n.address === 'External').roles.includes('funding_source'));
  assert.equal(graph.edges.filter(e => e.type === 'native_transfer').length, 3);
  assert.equal(graph.edges.filter(e => e.type === 'shared_funding_source').length, 2);
  assert.ok(graph.edges.filter(e => e.type === 'shared_funding_source').every(e => e.evidence.inferenceOnly));
  assert.ok(!graph.edges.some(e => e.source === 'B' && e.target === 'F' && e.type === 'synchronous_entry'));
  assert.ok(['C','D','E'].every(address => !graph.nodes.find(n => n.address === address).roles.includes('early_swap_sender')));
  const coincidence = graph.edges.find(e => e.type === 'synchronous_entry');
  assert.deepEqual([...coincidence.evidence.txIds], ['buy-a','buy-b']);
  assert.equal(coincidence.evidence.inferenceOnly, true);
});

test('indexed swaps need a tx id, exact mint and correct direction; actor remains a sender', async () => {
  const { normalizeIndexedSwap } = await loadModule('../src/services/topTradesService.mjs');
  const row = { kind:'buy', from_token_address:'USDC', to_token_address:'MiNt',
    tx_hash:'hash', tx_from_address:'Sender', block_timestamp:'2026-12-16T10:00:00Z' };
  const event = normalizeIndexedSwap(row,'solana','MiNt');
  assert.equal(event.kind,'indexed_swap');
  assert.equal(event.actorRole,'transaction_sender');
  assert.equal(event.actor,'Sender');
  assert.equal(normalizeIndexedSwap(row,'solana','mint'),null);
  assert.equal(normalizeIndexedSwap({...row,kind:'sell'},'solana','MiNt'),null);
  assert.equal(normalizeIndexedSwap({...row,tx_hash:null},'solana','MiNt'),null);
  assert.equal(normalizeIndexedSwap({...row,from_token_address:null},'solana','MiNt'),null);
});

test('both model routes carry compact evidence, not full graphs or repeated facts', async () => {
  const chain = new Proxy(() => chain, { get: () => chain });
  const z = { ...chain, enum:chain, string:chain, object:chain, array:chain };
  const { AIService } = await loadModule('../src/services/aiService.mjs', { zod:{ z } });
  const wallet = { riskLevel:'MEDIUM', holderCoverage:{ status:'SAMPLED' },
    features:[{name:'holder_concentration', value:'MEDIUM', reason:'known', evidence:'RAW_MARKER'}],
    knowledgeGraph: { raw:'LARGE_GRAPH_MARKER',
      nodes:Array.from({length:25}, (_,i)=>({ address:'Wallet-'+i, activityEvidence:{
        kind:'account_activity',provider:'solana_rpc',txId:'account-'+i,atSec:1009 } })),
      edges:[{source:'A',target:'B', evidence:{kind:'native_transfer',txId:'fund-123',atSec:1010}}],
    },
  };
  const event = { ...swap('swap-123',1020), actor:'Wallet-0' };
  let prompt = '';
  const fake = { async chatWithModelFallback(opts) {
    prompt=opts.messages[0].content;
    return { choices:[{message:{content:'insufficient result'}}] };
  } };
  for (const input of [
    { walletIntel:wallet, topTrades:[{evidence:event}], technicalAnalysis:{ trend:'ta-marker' } },
    { ticker:'TEST', onchain:{...wallet, topRecentTrades:[{evidence:event}]} },
  ]) {
    await AIService.prototype.evaluateDiscoveredToken.call(fake,input);
    assert.match(prompt,/fund-123/);
    assert.match(prompt,/swap-123/);
    assert.match(prompt,/"account_activity":25/);
    assert.doesNotMatch(prompt,/account-24|RAW_MARKER|LARGE_GRAPH_MARKER/);
    if (!input.ticker) assert.match(prompt,/ta-marker/);
  }
});
