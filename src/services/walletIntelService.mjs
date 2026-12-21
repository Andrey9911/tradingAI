import { buildDexWalletEvidence } from './dexWalletEvidence.mjs';
import { TonService } from './tonService.mjs';
import { AIService } from './aiService.mjs';
import { getLiquidityLine } from './bybitService.mjs';
import { GeckoOhlcvService } from './geckoOhlcvService.mjs';
import { getTopTrades, normalizeIndexedSwap } from './topTradesService.mjs';

const DEFAULT_TIMEOUT_MS = parseInt(process.env.WALLET_INTEL_TIMEOUT_MS || '8000', 10);
const PUBLIC_SOLANA_RPC_URL = 'https://api.mainnet-beta.solana.com';

function defaultSolanaRpcUrl() {
  const configured = process.env.SOLANA_RPC_URL?.trim();
  if (!configured) return PUBLIC_SOLANA_RPC_URL;
  const key = process.env.SOLANA_RPC_KEY?.trim();
  if (!key) return configured;
  try {
    const url = new URL(configured);
    if (!url.searchParams.has('api-key')) url.searchParams.set('api-key', key);
    return url.toString();
  } catch {
    // Preserve a malformed configured endpoint as a configuration error.
    return configured;
  }
}
const DEFAULT_MAX_HOLDER_WALLETS = parseInt(process.env.WALLET_INTEL_MAX_HOLDER_WALLETS || '9', 10);
const CLUSTER_TIME_WINDOW_MINUTES = parseFloat(process.env.WALLET_INTEL_CLUSTER_WINDOW_MINUTES || '3');
const HIGH_SUPPLY_SHARE = parseFloat(process.env.WALLET_INTEL_HIGH_SUPPLY_SHARE || '5');
const REALIZED_PROFIT_UNAVAILABLE = 'needs-indexer';

function toNumber(value, fallback = 0) {
  const num = Number(value);
  return Number.isFinite(num) ? num : fallback;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function shortAddress(address) {
  if (!address) return '—';
  if (address.length <= 12) return address;
  return `${address.slice(0, 6)}…${address.slice(-4)}`;
}

function compactAddress(address) {
  return address ? String(address).trim() : '';
}

function minutesBetween(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return Infinity;
  return Math.abs(a - b) / 60;
}

function daysSince(unixSeconds) {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return null;
  return Math.max(0, Math.round((Date.now() / 1000 - unixSeconds) / 86400));
}

function unique(values) {
  return [...new Set(values.filter(Boolean))];
}

function median(values) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return sorted[Math.floor(sorted.length / 2)];
}

function tokenAmount(row) {
  if (row?.uiAmountString != null || row?.uiAmount != null) {
    return toNumber(row.uiAmountString ?? row.uiAmount, 0);
  }
  const decimals = Number(row?.decimals);
  return row?.amount != null && Number.isInteger(decimals) && decimals >= 0 && decimals <= 255
    ? decimalToNumber(row.amount, decimals)
    : 0;
}

function unknownSolanaIntel(reason, coverage = {}) {
  return {
    ...fallbackIntel(reason),
    previousTokens: null,
    previousRugpulls: null,
    connectedWallets: null,
    holderDistribution: {
      topHolderPct: null,
      top5Pct: null,
      highSupplyWallets: null,
      analyzedWallets: 0,
    },
    fundingCluster: { value: 'UNKNOWN', isClustered: null, source: '', wallets: [], reason },
    transferPattern: { value: 'unknown', reason },
    sniperBehavior: { value: 'UNKNOWN', reason },
    holderCoverage: {
      status: 'UNKNOWN',
      sampledAccounts: 0,
      resolvedAccounts: 0,
      sampledOwners: 0,
      ...coverage,
    },
  };
}

async function fetchJson(url, { timeoutMs = DEFAULT_TIMEOUT_MS, method = 'GET', body = null, headers = {} } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      method,
      headers: {
        accept: 'application/json',
        'content-type': 'application/json',
        'user-agent': 'tradingai-wallet-intel/1.0',
        ...headers,
      },
      body: body ? JSON.stringify(body) : null,
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    return await response.json();
  } finally {
    clearTimeout(timeout);
  }
}

export function parseSystemFunding(tx, wallet) {
  const target = compactAddress(wallet);
  const signature = tx?.transaction?.signatures?.[0];
  if (!target || typeof signature !== 'string' || !signature
      || tx?.meta?.err !== null || !Number.isFinite(tx.blockTime) || tx.blockTime <= 0) return null;
  const outer = tx.transaction.message?.instructions ?? [];
  const inner = (tx.meta.innerInstructions ?? []).flatMap(group => group.instructions ?? []);
  const matching = [...outer, ...inner].filter(instruction => {
    const { type, info } = instruction?.parsed ?? {};
    return instruction?.program === 'system' && ['transfer', 'transferWithSeed'].includes(type)
      && compactAddress(info?.destination) === target
      && compactAddress(info?.source) && compactAddress(info?.source) !== target
      && Number.isFinite(Number(info?.lamports)) && Number(info.lamports) > 0;
  });
  const sources = unique(matching.map(item => compactAddress(item.parsed.info.source)));
  // More than one sender in the transaction cannot be summarized as one funding source.
  if (sources.length !== 1) return null;
  return {
    kind: 'native_transfer', provider: 'solana_rpc', txId: signature,
    from: sources[0], to: target, atSec: tx.blockTime,
  };
}

function decimalToNumber(rawValue, decimals = 18) {
  try {
    if (!rawValue) return 0;
    const raw = BigInt(rawValue);
    const scale = 10n ** BigInt(Math.max(0, decimals));
    const integer = raw / scale;
    const fraction = raw % scale;
    return Number(integer) + Number(fraction) / Number(scale);
  } catch {
    return Number(rawValue || 0) / (10 ** decimals);
  }
}

async function getContractDeployer(contractAddress, explorerApiUrl, apiKey = '') {
  if (!contractAddress || !explorerApiUrl) return '';
  try {
    const apiKeyParam = apiKey ? `&apikey=${apiKey}` : '';
    const url = `${explorerApiUrl}?module=account&action=txlist&address=${contractAddress}&startblock=0&endblock=99999999&page=1&offset=1&sort=asc${apiKeyParam}`;
    const data = await fetchJson(url);
    if (data?.status === '1' && Array.isArray(data?.result) && data?.result.length > 0) {
      const row = data.result[0];
      const success = (row.isError === '0' || row.txreceipt_status === '1')
        && row.isError !== '1' && row.txreceipt_status !== '0';
      if (success && compactAddress(row.contractAddress).toLowerCase() === contractAddress.toLowerCase()
          && compactAddress(row.hash)) return compactAddress(row.from).toLowerCase();
    }
  } catch (err) {
    console.warn(`⚠️ Error getting contract deployer for ${contractAddress}:`, err.message);
  }
  return '';
}

async function getFundingSource(wallet, explorerApiUrl, apiKey = '') {
  if (!wallet || !explorerApiUrl) {
    return { fundingSource: '', fundedAtSec: null, walletAgeDays: null };
  }
  try {
    const apiKeyParam = apiKey ? `&apikey=${apiKey}` : '';
    const url = `${explorerApiUrl}?module=account&action=txlist&address=${wallet}&startblock=0&endblock=99999999&page=1&offset=10&sort=asc${apiKeyParam}`;
    const data = await fetchJson(url);
    if (data?.status === '1' && Array.isArray(data?.result)) {
      const target = wallet.toLowerCase();
      const firstTx = data.result.find(tx => {
        const from = compactAddress(tx.from).toLowerCase();
        const positiveValue = typeof tx.value === 'string' && /^\d+$/.test(tx.value) && BigInt(tx.value) > 0n;
        const success = (tx.isError === '0' || tx.txreceipt_status === '1')
          && tx.isError !== '1' && tx.txreceipt_status !== '0';
        return compactAddress(tx.to).toLowerCase() === target && from && from !== target
          && positiveValue && success && compactAddress(tx.hash) && Number(tx.timeStamp) > 0;
      });
      if (firstTx) {
        const timeStamp = parseInt(firstTx.timeStamp, 10);
        return {
          fundingSource: firstTx.from.toLowerCase(),
          fundedAtSec: timeStamp,
          walletAgeDays: daysSince(timeStamp),
          fundingEvidence: { kind: 'native_transfer', provider: 'blockscout',
            from: firstTx.from.toLowerCase(), to: target, txId: firstTx.hash, atSec: timeStamp }
        };
      }
    }
  } catch (err) {
    console.warn(`⚠️ Error getting funding source for wallet ${wallet}:`, err.message);
  }
  return { fundingSource: '', fundedAtSec: null, walletAgeDays: null };
}

function classifyTokenBehavior(token) {
  const buys = toNumber(token.buys24h, 0);
  const sells = toNumber(token.sells24h, 0);
  if (sells >= Math.max(3, buys * 1.25)) return 'sell_pressure';
  if (buys >= Math.max(3, sells * 1.5)) return 'buy_pressure';
  return 'balanced_flow';
}


export function classifyTransferPattern({ holderDistribution, behavior }) {
  const value = holderDistribution.topHolderPct >= 20 || holderDistribution.top5Pct >= 45
    ? 'whale_concentrated' : behavior;
  return {
    name: 'transfer_pattern_score', value,
    reason: 'Концентрация и поток по пулу; продажи отдельных кошельков не установлены',
    source: 'poolFlowAndBalances',
  };
}

function isIndexedSwap(event) {
  return event?.kind === 'indexed_swap' && Boolean(event.txId)
    && Number.isFinite(event.atSec) && event.atSec > 0;
}

function detectSniperBehavior({ holderWallets, tokenCreatedAtSec }) {
  const early = holderWallets.filter(wallet => {
    const swap = wallet.earlySwap;
    return isIndexedSwap(swap) && swap.actor === wallet.wallet && swap.side === 'buy' && Number.isFinite(tokenCreatedAtSec)
      && swap.atSec >= tokenCreatedAtSec && swap.atSec - tokenCreatedAtSec <= 180;
  });
  const observed = unique(early.map(wallet => wallet.wallet)).length;
  return {
    name: 'sniper_probability',
    value: observed ? 'EARLY_SWAPS_OBSERVED' : 'UNKNOWN',
    reason: observed
      ? 'Индексатор видит ранние покупки; адрес отправителя не доказывает контроль или прибыль'
      : 'Подтверждённых ранних покупок в имеющейся выборке нет',
    source: 'indexedTrades',
    observed,
  };
}

export function detectFundingCluster({ highSupplyWallets }) {
  const bySource = new Map();
  for (const wallet of highSupplyWallets) {
    const evidence = wallet.fundingEvidence;
    if (evidence?.kind !== 'native_transfer' || evidence.to !== wallet.wallet
        || !evidence.txId || !evidence.from || !Number.isFinite(evidence.atSec)) continue;
    const distinct = bySource.get(evidence.from) ?? new Map();
    const prev = distinct.get(wallet.wallet);
    if (!prev || evidence.atSec < prev.atSec) distinct.set(wallet.wallet, evidence);
    bySource.set(evidence.from, distinct);
  }

  let best = [];
  for (const distinct of bySource.values()) {
    const events = [...distinct.values()].sort((a, b) => a.atSec - b.atSec);
    let left = 0;
    events.forEach((event, right) => {
      while (minutesBetween(events[left].atSec, event.atSec) > CLUSTER_TIME_WINDOW_MINUTES && left < right) left++;
      if (right - left + 1 > best.length && right > left) best = events.slice(left, right + 1);
    });
  }
  const isClustered = best.length >= 2;
  return {
    name: 'funding_cluster_score', value: isClustered ? 'SHARED_SOURCE' : 'UNKNOWN',
    reason: isClustered ? 'Общий наблюдаемый источник; координация продаж и общий контроль не установлены'
      : 'Общий источник не подтверждён по доступным пополнениям',
    source: 'fundingAnalysis', isClustered: isClustered ? true : null, sourceWallet: best[0]?.from ?? '',
    wallets: best.map(event => event.to), evidence: best,
  };
}

function fallbackIntel(reason) {
  return {
    walletAgeDays: null,
    firstFundingSource: 'unknown',
    connectedWallets: 0,
    previousTokens: 0,
    previousRugpulls: 0,
    realizedProfit: REALIZED_PROFIT_UNAVAILABLE,
    sniperBehavior: { name: 'sniper_probability', value: 'NONE', confidence: 1, reason, source: 'fallback' },
    transferPattern: { name: 'transfer_pattern_score', value: 'unknown', confidence: 1, reason, source: 'fallback' },
    fundingCluster: { name: 'funding_cluster_score', value: 'NONE', confidence: 1, reason, source: 'fallback', isClustered: false, sourceWallet: '', wallets: [] },
    holderDistribution: {
      topHolderPct: 0,
      top5Pct: 0,
      highSupplyWallets: 0,
      analyzedWallets: 0,
    },
    devWallet: '',
    riskLevel: 'UNKNOWN',
    summary: reason,
    features: []
  };
}

/**
 * @typedef {Object} GraphNode
 * @property {string} address - Полный адрес (ID узла)
 * @property {string} shortAddress - Сокращенный адрес для UI
 * @property {string[]} roles - Массив ролей (например: ['developer', 'sniper', 'cluster', 'high_holder'])
 * @property {number} pct - Процент владения (0 если нет)
 * @property {string} [fundingSource] - Полный адрес источника финансирования (опционально)
 * @property {number} [enteredTokenAtSec] - Время входа (Unix timestamp)
 * @property {number} [walletAgeDays] - Возраст кошелька
 */

/**
 * @typedef {Object} GraphEdge
 * @property {string} source - Полный адрес отправителя / инициатора связи
 * @property {string} target - Полный адрес получателя
 * @property {string} type - Тип связи (строгий enum)
 * @property {Object} [metadata] - Дополнительные данные (например, разница во времени)
 */

/**
 * @typedef {Object} KnowledgeGraph
 * @property {GraphNode[]} nodes
 * @property {GraphEdge[]} edges
 */

/**
 * Чистая функция для построения Knowledge Graph на основе данных кошельков.
 * Выявляет кластеры, сети финансирования и снайперские паттерны.
 * 
 * @param {Object} params
 * @param {Array} params.holderWallets
 * @param {Object} [params.devWalletIntel]
 * @param {number} [params.tokenCreatedAtSec]
 * @returns {KnowledgeGraph}
 */
export function buildKnowledgeGraph({ holderWallets = [], devWalletIntel = null, tokenCreatedAtSec = null }) {
  const nodes = new Map();
  const edges = [];
  const fundingGroups = new Map();
  const buyers = [];
  const putNode = (address, role, data = {}) => {
    if (!address) return;
    const node = nodes.get(address) ?? { address, shortAddress: shortAddress(address), roles: [], pct: 0 };
    if (!node.roles.includes(role)) node.roles.push(role);
    Object.assign(node, data);
    nodes.set(address, node);
  };
  if (devWalletIntel?.wallet) putNode(devWalletIntel.wallet, 'developer');
  for (const wallet of holderWallets) {
    const address = wallet.wallet;
    if (!address || nodes.get(address)?.roles.includes('holder')) continue;
    const activity = wallet.entryEvidence;
    const earlySwap = wallet.earlySwap?.actor === address ? wallet.earlySwap : null;
    const funding = wallet.fundingEvidence;
    putNode(address, 'holder', {
      pct: wallet.pct ?? 0,
      ...(Number.isFinite(wallet.walletAgeDays) ? { walletAgeDays: wallet.walletAgeDays } : {}),
      ...(activity ? { activityEvidence: activity } : {}),
      ...(isIndexedSwap(earlySwap) ? { swapEvidence: earlySwap } : {}),
    });

    if (isIndexedSwap(earlySwap) && earlySwap.side === 'buy' && Number.isFinite(tokenCreatedAtSec)
        && earlySwap.atSec >= tokenCreatedAtSec && earlySwap.atSec - tokenCreatedAtSec <= 180) {
      putNode(address, 'early_swap_sender');
      buyers.push({ address, evidence: earlySwap });
    }
    if (funding?.kind !== 'native_transfer' || funding.to !== address
        || !funding.from || funding.from === address || !funding.txId
        || !Number.isFinite(funding.atSec)) continue;
    putNode(funding.from, 'funding_source');
    edges.push({
      source: funding.from, target: address,
      type: funding.from === devWalletIntel?.wallet ? 'dev_transfer' : 'native_transfer',
      evidence: funding,
    });
    const events = fundingGroups.get(funding.from) ?? [];
    events.push(funding);
    fundingGroups.set(funding.from, events);
  }

  // Same source and similar time is evidence of a relationship, not common control.
  for (const [source, events] of fundingGroups) {
    const result = detectFundingCluster({ highSupplyWallets: events.map(event => ({
      wallet: event.to, fundingEvidence: event,
    })) });
    for (const event of result.evidence) {
      edges.push({
        source, target: event.to, type: 'shared_funding_source',
        evidence: { kind: 'shared_source', provider: event.provider, txId: event.txId, atSec: event.atSec,
          inferenceOnly: true },
      });
    }
  }

  buyers.sort((a, b) => a.evidence.atSec - b.evidence.atSec);
  for (let i = 0; i < buyers.length; i++) {
    for (let j = i + 1; j < buyers.length; j++) {
      const a = buyers[i], b = buyers[j];
      const difference = b.evidence.atSec - a.evidence.atSec;
      if (difference > 15) break;
      if (a.evidence.txId === b.evidence.txId) continue;
      edges.push({
        source: a.address, target: b.address, type: 'synchronous_entry',
        metadata: { timeDifferenceSec: difference },
        evidence: { kind: 'time_coincidence', provider: a.evidence.provider === b.evidence.provider ? a.evidence.provider : 'mixed', txIds: [a.evidence.txId, b.evidence.txId],
          atSec: b.evidence.atSec, inferenceOnly: true },
      });
    }
  }
  return { nodes: [...nodes.values()], edges };
}

export class WalletIntelService {
  constructor({
    timeoutMs = DEFAULT_TIMEOUT_MS,
    solanaRpcUrl = defaultSolanaRpcUrl(),
    maxHolderWallets = DEFAULT_MAX_HOLDER_WALLETS,
    tonService = new TonService({ timeoutMs }),
  } = {}) {
    this.timeoutMs = timeoutMs;
    this.solanaRpcUrl = solanaRpcUrl;
    this.maxHolderWallets = maxHolderWallets;
    this.tonService = tonService;
  }

  //глубокий анализ отфильтрованных токенов 
  //#1 перебор токенов для анализа
  async analyzeTopTokens(tokens, onStatusUpdate = null) {
    const analyzed = [];
    const geckoOhlcv = new GeckoOhlcvService({ timeoutMs: this.timeoutMs });

    for (const token of tokens) {
      if (onStatusUpdate) await onStatusUpdate(`🕵️ Wallet Intel & TA: ${token.symbol || shortAddress(token.address)}…`);
      
      const [walletIntel, liquidityClusters, topTrades, technicalAnalysis] = await Promise.all([
        this.analyzeToken(token, onStatusUpdate).catch(err => {
          console.warn(`⚠️ WalletIntel error for ${token.symbol}:`, err.message);
          return fallbackIntel(err.message);
        }),
        (async () => {
          if (!token.symbol) return null;
          try {
            return await getLiquidityLine(token.symbol);
          } catch {
            return null;
          }
        })(),
        getTopTrades(token, token.price).catch(err => {
          console.warn(`⚠️ TopTrades error for ${token.symbol}:`, err.message);
          return [];
        }),
        geckoOhlcv.analyzeTokenTechnicalAnalysis(token.chain, token.address, token.pairAddress).catch(err => {
          console.warn(`⚠️ Gecko OHLCV TA error for ${token.symbol}:`, err.message);
          return { timeframes: {}, overallTrend: 'Neutral', error: err.message };
        }),
      ]);

      const evidence = buildDexWalletEvidence(token, walletIntel, topTrades, Math.floor(Date.now()/1000));
      analyzed.push({
        ...token,
        walletIntel: { ...walletIntel, knowledgeGraph: evidence.graph, dexEvidence: evidence.summary },
        liquidityClusters,
        topTrades,
        technicalAnalysis,
      });
    }

    return analyzed;
  }
  //#2 анализ конкретного токена
  async analyzeToken(token, onStatusUpdate = null) {
    const chain = String(token.chain || '').toLowerCase().trim();
    try {
      if (chain === 'ton') {
        return await this.tonService.analyzeTonToken(token, onStatusUpdate);
      }
      if (chain === 'robinhood' || chain === 'robinhood-chain' || chain === 'rh-evm') {
        return await this.analyzeRobinhoodEvmToken(token, onStatusUpdate);
      }
      if (chain !== 'solana' && chain !== 'sol') {
        return this.analyzeUnsupportedChain(token);
      }
      return await this.analyzeSolanaToken(token, onStatusUpdate);
    } catch (err) {
      console.error(`⛔ analyzeToken error for ${token.symbol || shortAddress(token.address)}:`, err.message);
      if (onStatusUpdate) await onStatusUpdate(`⚠️ Wallet Intel ${token.symbol || shortAddress(token.address)}: ${err.message}`);
      return chain === 'sol' || chain === 'solana'
        ? unknownSolanaIntel('Solana RPC недоступен; риск не оценён')
        : fallbackIntel(`wallet intelligence unavailable: ${err.message}`);
    }
  }

  analyzeUnsupportedChain(token) {
    const behavior = classifyTokenBehavior(token);
    const transferPattern = classifyTransferPattern({
      highSupplyWallets: [],
      holderDistribution: { topHolderPct: 0, top5Pct: 0 },
      behavior,
    });
    return {
      ...fallbackIntel(`chain ${token.chain || 'unknown'} needs holder/deployer indexer`),
      sniperBehavior: toNumber(token.ageMinutes, 0) <= 15 ? 'POSSIBLE' : 'NONE',
      transferPattern,
      riskLevel: behavior === 'sell_pressure' ? 'MEDIUM' : 'UNKNOWN',
    };
  }

  /**
   * Анализирует ERC-20 токен на Robinhood Chain (EVM / WETH пулы).
   * Собирает метрики из трех источников (DexScreener/Gecko, Bitquery, Moralis & Explorer) в параллельном режиме.
   * 
   * @param {Object} token
   * @param {Function} [onStatusUpdate]
   * @returns {Promise<Object>}
   * 
  
   */
  async analyzeRobinhoodEvmToken(token, onStatusUpdate = null) {
    const tokenAddress = compactAddress(token.address || token.tokenAddress);
    if (!tokenAddress) return fallbackIntel('EVM token address missing');

    const explorerApiUrl = process.env.EXPLORER_API_URL || 'https://robinhoodchain.blockscout.com/api';
    const explorerApiKey = process.env.EXPLORER_API_KEY || process.env.ARBISCAN_API_KEY || ''; // [SECURE_VARIABLE]
    const moralisApiKey = process.env.MORALIS_API_KEY || process.env.MORALIS_KEY || ''; // [SECURE_VARIABLE]
    const bitqueryApiKey = process.env.BITQUERY_API_KEY || process.env.BITQUERY_KEY || ''; // [SECURE_VARIABLE]

    if (onStatusUpdate) await onStatusUpdate(`🕵️ Robinhood Intel: Начало анализа токена ${shortAddress(tokenAddress)}...`);

    // Параллельный сбор данных из 3 блоков
    const [block1Res, block2Res, block3Res] = await Promise.all([
      // Блок 1: Базовая информация о пуле (DexScreener + Moralis Metadata)
      (async () => {
        try {
          if (onStatusUpdate) await onStatusUpdate('🕵️ Robinhood Intel [1/3]: Получение информации о пуле (DexScreener)...');
          const dexscreenerUrl = `https://api.dexscreener.com/latest/dex/tokens/${tokenAddress}`;
          const dexscreenerData = await fetchJson(dexscreenerUrl, { timeoutMs: this.timeoutMs });
          const pairs = dexscreenerData?.pairs || [];
          
          // Never combine Robinhood holder data with a pool on another chain.
          const matchingPools = pairs.filter(p =>
            ['robinhood', 'robinhood-chain', 'rh-evm'].includes(String(p.chainId).toLowerCase())
            && compactAddress(p.baseToken?.address).toLowerCase() === tokenAddress.toLowerCase());
          const pair = matchingPools.find(p => p.quoteToken?.symbol === 'WETH') ?? matchingPools[0];

          if (!pair) {
            throw new Error('No pairs found on DexScreener');
          }

          const liquidityUsd = toNumber(pair.liquidity?.usd, 0);
          if (liquidityUsd < 1000) {
            throw new Error(`Low liquidity ($${liquidityUsd.toFixed(0)} < $1,000)`);
          }

          let decimals = 18;
          let totalSupply = 0;

          if (moralisApiKey) {
            try {
              const metadataUrl = `https://deep-index.moralis.io/api/v2.2/erc20/metadata?addresses%5B%5D=${tokenAddress}&chain=robinhood`;
              const metadataResponse = await fetchJson(metadataUrl, {
                timeoutMs: this.timeoutMs,
                headers: { 'X-API-Key': moralisApiKey }
              });
              const metadata = metadataResponse?.[0] || {};
              decimals = parseInt(metadata.decimals || '18', 10);
              totalSupply = toNumber(metadata.total_supply_formatted || (metadata.total_supply ? decimalToNumber(metadata.total_supply, decimals) : 0), 0);
            } catch (err) {
              console.warn(`⚠️ Error fetching Moralis metadata: ${err.message}`);
            }
          }

          // Fallback to Blockscout v2 REST API for token decimals/supply
          if (totalSupply === 0) {
            try {
              const blockscoutTokenUrl = `https://robinhoodchain.blockscout.com/api/v2/tokens/${tokenAddress}`;
              const blockscoutTokenResponse = await fetchJson(blockscoutTokenUrl, { timeoutMs: this.timeoutMs });
              if (blockscoutTokenResponse) {
                decimals = parseInt(blockscoutTokenResponse.decimals || '18', 10);
                totalSupply = toNumber(blockscoutTokenResponse.total_supply, 0) / (10 ** decimals);
              }
            } catch (err) {
              console.warn(`⚠️ Error fetching Blockscout token metadata: ${err.message}`);
            }
          }

          return {
            pair,
            decimals,
            totalSupply,
            priceUsd: toNumber(pair.priceUsd, 0),
            volume24h: toNumber(pair.volume?.h24, 0),
            priceChange24h: toNumber(pair.priceChange?.h24, 0),
            buys24h: toNumber(pair.txns?.h24?.buys, 0),
            sells24h: toNumber(pair.txns?.h24?.sells, 0),
            poolCreatedAtSec: pair.pairCreatedAt ? Math.round(pair.pairCreatedAt / 1000) : null
          };
        } catch (err) {
          console.warn(`⚠️ Robinhood Block 1 Error: ${err.message}`);
          throw err; // Блок 1 критичен, если пулов нет или ликвидность низкая
        }
      })(),

      // Блок 2: История сделок и снайперы (GeckoTerminal API -> Fallback to Blockscout tokentx)
      (async () => {
        const observedActivityByWallet = new Map();
        try {
          if (onStatusUpdate) await onStatusUpdate('🕵️ Robinhood Intel [2/3]: Запрос истории торгов (GeckoTerminal)...');
          const geckoUrl = `https://api.geckoterminal.com/api/v2/networks/robinhood/tokens/${tokenAddress}/trades`;
          
          try {
            const response = await fetchJson(geckoUrl, { timeoutMs: this.timeoutMs });
            const trades = response?.data || [];
            for (const trade of trades) {
              const evidence = normalizeIndexedSwap(trade?.attributes, 'robinhood', tokenAddress);
              if (!evidence || evidence.side !== 'buy') continue;
              const prior = observedActivityByWallet.get(evidence.actor);
              if (!prior || evidence.atSec < prior.atSec) observedActivityByWallet.set(evidence.actor, evidence);
            }
          } catch (geckoErr) {
            console.warn(`⚠️ GeckoTerminal trades failed (${geckoErr.message}), falling back to Blockscout tokentx...`);
            
            const tokentxUrl = `${explorerApiUrl}?module=account&action=tokentx&contractaddress=${tokenAddress}&page=1&offset=100&sort=asc`;
            const tokentxResponse = await fetchJson(tokentxUrl, { timeoutMs: this.timeoutMs });
            const transfers = tokentxResponse?.result || [];
            for (const tx of transfers) {
              const toAddress = compactAddress(tx.to);
              const timeSec = parseInt(tx.timeStamp, 10);
              const from = compactAddress(tx.from).toLowerCase();
              const txId = compactAddress(tx.hash);
              if (toAddress && from && txId && timeSec > 0 && tx.isError !== '1') {
                const walletLower = toAddress.toLowerCase();
                const prior = observedActivityByWallet.get(walletLower);
                if (!prior || timeSec < prior.atSec) {
                  observedActivityByWallet.set(walletLower, { kind: 'token_transfer', provider: 'blockscout',
                    from, to: walletLower, txId, atSec: timeSec });
                }
              }
            }
          }
        } catch (err) {
          console.warn(`⚠️ Robinhood Block 2 Error: ${err.message}`);
        }
        return { observedActivityByWallet };
      })(),

      // Блок 3: Холдеры и графы связей (Moralis API / Explorer API)
      (async () => {
        try {
          if (onStatusUpdate) await onStatusUpdate('🕵️ Robinhood Intel [3/3]: Получение холдеров (Moralis)...');
          let owners = [];
          
          if (moralisApiKey) {
            try {
              const url = `https://deep-index.moralis.io/api/v2.2/erc20/${tokenAddress}/owners?chain=robinhood&limit=20`;
              const data = await fetchJson(url, {
                timeoutMs: this.timeoutMs,
                headers: { 'X-API-Key': moralisApiKey }
              });
              owners = data?.result || [];
            } catch (err) {
              console.warn(`⚠️ Moralis holders fetch failed: ${err.message}`);
            }
          }

          // Fallback to Blockscout v2 Holders REST API
          if (owners.length === 0) {
            try {
              const blockscoutHoldersUrl = `https://robinhoodchain.blockscout.com/api/v2/tokens/${tokenAddress}/holders`;
              const data = await fetchJson(blockscoutHoldersUrl, { timeoutMs: this.timeoutMs });
              const items = data?.items || [];
              owners = items.map(item => ({
                owner_address: item.address?.hash,
                balance: item.value
              })).filter(o => o.owner_address);
            } catch (err) {
              console.warn(`⚠️ Blockscout holders fetch failed: ${err.message}`);
            }
          }

          return { owners };
        } catch (err) {
          console.warn(`⚠️ Robinhood Block 3 Error (Holders): ${err.message}`);
          return { owners: [] };
        }
      })()
    ]).catch(err => {
      console.error(`⛔ Robinhood parallel analysis failed:`, err.message);
      return [null, { observedActivityByWallet: new Map() }, { owners: [] }];
    });

    const poolRes = block1Res;
    const observedActivityByWallet = block2Res?.observedActivityByWallet || new Map();
    const rawOwners = block3Res?.owners || [];

    if (!poolRes) {
      return fallbackIntel('failed to retrieve Robinhood pool info or low liquidity');
    }

    const { pair, decimals, totalSupply, poolCreatedAtSec } = poolRes;

    // Нормализуем холдеров
    const ownerRows = rawOwners.map(owner => {
      const amount = decimalToNumber(owner.balance, decimals);
      const pct = totalSupply > 0 ? (amount / totalSupply) * 100 : 0;
      return {
        wallet: compactAddress(owner.owner_address).toLowerCase(),
        amount,
        pct
      };
    }).filter(o => o.wallet && o.amount > 0);

    const ownerMap = new Map();
    for(const row of ownerRows) {
      if(!ownerMap.has(row.wallet) || ownerMap.get(row.wallet).amount < row.amount) ownerMap.set(row.wallet,row);
    }
    const parsedOwners=[...ownerMap.values()].sort((a,b)=>b.amount-a.amount);
    if(!(totalSupply>0) || !parsedOwners.length ||
        parsedOwners.reduce((sum,row)=>sum+row.amount,0)>totalSupply*(1+1e-9)) {
      return { ...fallbackIntel('Недостаточно проверяемых данных о холдерах Robinhood'),
        holderCoverage:{status:'UNKNOWN',sampledOwners:parsedOwners.length},
        holderDistribution:{topHolderPct:null,top5Pct:null,highSupplyWallets:null,analyzedWallets:0} };
    }

    const holderDistribution = {
      topHolderPct: toNumber(parsedOwners[0]?.pct, 0),
      top5Pct: parsedOwners.slice(0, 5).reduce((sum, o) => sum + o.pct, 0),
      highSupplyWallets: parsedOwners.filter(o => o.pct >= HIGH_SUPPLY_SHARE).length,
      analyzedWallets: Math.min(parsedOwners.length, this.maxHolderWallets)
    };

    // Запрос deployer и его пополнения (explorer)
    let devWallet = '';
    let devWalletIntel = null;
    if (onStatusUpdate) await onStatusUpdate('🕵️ Robinhood Intel: Определение кошелька разработчика...');
    devWallet = await getContractDeployer(tokenAddress, explorerApiUrl, explorerApiKey);
    if (devWallet) {
      const devFunding = await getFundingSource(devWallet, explorerApiUrl, explorerApiKey);
      devWalletIntel = {
        wallet: devWallet,
        pct: 0,
        fundingSource: devFunding.fundingSource,
        fundedAtSec: devFunding.fundedAtSec,
        walletAgeDays: devFunding.walletAgeDays,
        fundingEvidence: devFunding.fundingEvidence
      };
    }

    // Запрос пополнений для холдеров
    if (onStatusUpdate && parsedOwners.length > 0) {
      await onStatusUpdate('🕵️ Robinhood Intel: Проверка истории пополнений холдеров...');
    }

    const holderWalletsData = await Promise.all(
      parsedOwners.slice(0, this.maxHolderWallets).map(async (owner) => {
        const funding = await getFundingSource(owner.wallet, explorerApiUrl, explorerApiKey);
        const event = observedActivityByWallet.get(owner.wallet) ?? null;
        return { ...owner, ...funding,
          earlySwap: event?.kind === 'indexed_swap' ? event : null,
          entryEvidence: event?.kind === 'token_transfer' ? event : null,
        };
      })
    );
    const holderWallets = holderWalletsData.filter(Boolean);

    // Классификация и аналитика
    const behavior = classifyTokenBehavior({ buys24h: poolRes.buys24h, sells24h: poolRes.sells24h });
    const highSupplyWallets = holderWallets.filter(w => w.pct >= HIGH_SUPPLY_SHARE);
    const fundingCluster = detectFundingCluster({ highSupplyWallets });
    const transferPattern = classifyTransferPattern({ holderDistribution, behavior });
    const finalCreatedAtSec = poolCreatedAtSec ?? null;
    const sniperBehavior = detectSniperBehavior({ token: { buys24h: poolRes.buys24h, ageMinutes: token.ageMinutes }, holderWallets, tokenCreatedAtSec: finalCreatedAtSec });

    const walletAgeDays = median([
      devWalletIntel?.walletAgeDays,
      ...highSupplyWallets.map(w => w.walletAgeDays)
    ]);
    const firstFundingSource = firstString(devWalletIntel?.fundingSource, highSupplyWallets[0]?.fundingSource, 'unknown');
    const connectedWallets = fundingCluster.isClustered ? fundingCluster.wallets.length : null;

    const riskLevel = this.classifyRisk({
      fundingCluster,
      previousRugpulls: 0,
      holderDistribution,
      sniperBehavior,
      behavior,
      walletAgeDays,
      connectedWallets,
      transferPattern
    });

    const knowledgeGraph = buildKnowledgeGraph({
      holderWallets,
      devWalletIntel,
      tokenCreatedAtSec: finalCreatedAtSec
    });

    const features = [
      {
        name: 'developer_trust',
        value: 'UNKNOWN',
        confidence: 0.9,
        reason: 'No developer history available for this chain',
        source: 'developerHistory'
      },
      {
        name: 'holder_concentration',
        value: holderDistribution.topHolderPct >= 20 || holderDistribution.top5Pct >= 45 ? 'HIGH' : 'LOW',
        confidence: 0.95,
        reason: `Top holder: ${holderDistribution.topHolderPct.toFixed(1)}%, Top 5: ${holderDistribution.top5Pct.toFixed(1)}%`,
        source: 'holderDistribution'
      },
      fundingCluster,
      sniperBehavior,
      transferPattern
    ];

    return {
      walletAgeDays,
      firstFundingSource: firstFundingSource === 'unknown' ? 'unknown' : shortAddress(firstFundingSource),
      connectedWallets,
      previousTokens: 0,
      previousRugpulls: 0,
      realizedProfit: REALIZED_PROFIT_UNAVAILABLE,
      sniperBehavior,
      transferPattern,
      fundingCluster: {
        ...fundingCluster,
        source: fundingCluster.sourceWallet ? shortAddress(fundingCluster.sourceWallet) : '',
        wallets: fundingCluster.wallets.map(shortAddress)
      },
      holderDistribution,
      holderCoverage: { status:'PARTIAL', sampledOwners:parsedOwners.length, historiesFetched:holderWallets.length },
      devWallet: devWallet ? shortAddress(devWallet) : '',
      riskLevel,
      summary: this.buildSummary({
        fundingCluster,
        previousRugpulls: 0,
        holderDistribution,
        sniperBehavior,
        transferPattern
      }),
      knowledgeGraph,
      features
    };
  }

  //Анализ solana токенов
  async analyzeSolanaToken(token, onStatusUpdate = null) {
    const mint = token.address;
    if (!mint) return unknownSolanaIntel('Не указан mint токена Solana');

    const [largestAccounts, supply] = await Promise.all([
      this.getTokenLargestAccounts(mint),
      this.getTokenSupply(mint),
    ]);
    const accounts = [...new Map(largestAccounts.filter(row => row?.address)
      .map(row => [row.address, { tokenAccount: row.address, amount: tokenAmount(row) }])).values()]
      .filter(row => row.amount > 0);
    const sampledBalance = accounts.reduce((sum, row) => sum + row.amount, 0);
    if (!(supply > 0) || !accounts.length || sampledBalance > supply * (1 + 1e-9)) {
      return unknownSolanaIntel('Недостаточно данных о выпуске или балансах токена', {
        sampledAccounts: accounts.length,
      });
    }

    // The Solana RPC returns token accounts, not unique wallet owners.
    // Resolve the full RPC sample in one call before ranking or applying the 5% threshold.
    const ownerAddresses = await this.getTokenAccountOwners(accounts.map(row => row.tokenAccount));
    const byOwner = new Map();
    let resolvedAccounts = 0;
    accounts.forEach((row, index) => {
      const wallet = ownerAddresses[index];
      if (!wallet) return;
      resolvedAccounts += 1;
      const previous = byOwner.get(wallet);
      if (!previous) {
        byOwner.set(wallet, { ...row, wallet, largestAccountAmount: row.amount });
      } else {
        previous.amount += row.amount;
        if (row.amount > previous.largestAccountAmount) {
          previous.tokenAccount = row.tokenAccount;
          previous.largestAccountAmount = row.amount;
        }
      }
    });
    const rankedOwners = [...byOwner.values()]
      .map(({ largestAccountAmount, ...row }) => ({ ...row, pct: row.amount / supply * 100 }))
      .sort((left, right) => right.amount - left.amount);
    const coverage = {
      sampledAccounts: accounts.length,
      resolvedAccounts,
      sampledOwners: rankedOwners.length,
    };
    if (resolvedAccounts < accounts.length) {
      return unknownSolanaIntel('Не удалось подтвердить владельцев всех аккаунтов в выборке', {
        ...coverage,
        status: resolvedAccounts ? 'PARTIAL' : 'UNKNOWN',
      });
    }

    const historyRows = await Promise.all(rankedOwners.slice(0, this.maxHolderWallets)
      .map(async row => {
        try {
          const intel = await this.analyzeSolanaWallet(row.wallet, row.tokenAccount);
          return { ...row, ...intel };
        } catch (error) {
          console.warn(`⚠️ Error analyzing holder ${shortAddress(row.wallet)}:`, error.message);
          return row;
        }
      }));
    const holderWallets = historyRows;
    const analyzedWallets = historyRows.filter(row => row.txCountSample > 0).length;
    const holderCoverage = {
      ...coverage,
      status: analyzedWallets === historyRows.length && analyzedWallets > 0 ? 'SAMPLED' : 'PARTIAL',
    };
    const holderDistribution = {
      topHolderPct: rankedOwners[0].pct,
      top5Pct: rankedOwners.slice(0, 5).reduce((sum, row) => sum + row.pct, 0),
      highSupplyWallets: rankedOwners.filter(row => row.pct >= HIGH_SUPPLY_SHARE).length,
      analyzedWallets,
    };

    // Source hints do not establish who created the mint. Do not assign 'developer'
    // or attribute current holders' historical tokens to an unverified creator.
    const behavior = classifyTokenBehavior(token);
    const highSupplyWallets = holderWallets.filter(wallet => wallet.pct >= HIGH_SUPPLY_SHARE);
    const fundingCluster = detectFundingCluster({ highSupplyWallets });
    const transferPattern = classifyTransferPattern({ holderDistribution, behavior });
    const tokenCreatedAtSec = null; // no independently verified launch time in the Solana path
    const sniperBehavior = detectSniperBehavior({ token, holderWallets, tokenCreatedAtSec });
    const walletAgeDays = median(highSupplyWallets.map(wallet => wallet.walletAgeDays));
    const firstFundingSource = firstString(highSupplyWallets[0]?.fundingSource, 'unknown');
    const connectedWallets = holderCoverage.status === 'SAMPLED' && fundingCluster.isClustered
      ? fundingCluster.wallets.length : null;
    const previousTokens = null;
    const previousRugpulls = null;
    const riskLevel = holderCoverage.status === 'SAMPLED'
      ? this.classifyRisk({
        fundingCluster, previousRugpulls, holderDistribution, sniperBehavior,
        behavior, walletAgeDays, connectedWallets, transferPattern,
      })
      : 'UNKNOWN';

    const features = [
      {
        name: 'developer_trust',
        value: 'UNKNOWN',
        reason: 'Создатель mint не подтверждён',
        source: 'developerHistory'
      },
      {
        name: 'holder_concentration',
        value: holderDistribution.topHolderPct >= 20 || holderDistribution.top5Pct >= 45 ? 'HIGH' : 'LOW',
        reason: `Доли в выборке RPC: top-1 ${holderDistribution.topHolderPct.toFixed(1)}%, top-5 ${holderDistribution.top5Pct.toFixed(1)}%`,
        source: 'holderDistribution'
      },
      ...(holderCoverage.status === 'SAMPLED' ? [fundingCluster, sniperBehavior, transferPattern] : []),
    ];

    let aiPattern = null;
    try {
      const recentWallet = holderWallets.find(wallet => wallet.txCountSample > 0);
      if (recentWallet) {
        const sampleSize = Math.min(recentWallet.txCountSample, 5);
        if (sampleSize > 0) {
          aiPattern = {
            pattern: 'Active',
            riskLevel: 'MEDIUM',
            reason: `Wallet has at least ${sampleSize} sampled transactions`
          };
          features.push({
            name: 'wallet_activity_score',
            value: aiPattern.pattern,
            confidence: 0.7,
            reason: aiPattern.reason,
            source: 'walletActivity'
          });
        }
      }
    } catch (err) {
      console.error('AI Raw Txn error:', err.message);
    }

    //создание графов
    const knowledgeGraph = buildKnowledgeGraph({
      holderWallets,
      tokenCreatedAtSec
    });

    return {
      walletAgeDays,
      firstFundingSource: firstFundingSource === 'unknown' ? 'unknown' : shortAddress(firstFundingSource),
      connectedWallets,
      previousTokens,
      previousRugpulls,
      realizedProfit: REALIZED_PROFIT_UNAVAILABLE,
      sniperBehavior: holderCoverage.status === 'SAMPLED' ? sniperBehavior : { value: 'UNKNOWN' },
      transferPattern: holderCoverage.status === 'SAMPLED' ? transferPattern : { value: 'unknown' },
      fundingCluster: holderCoverage.status === 'SAMPLED' ? {
        ...fundingCluster,
        source: fundingCluster.sourceWallet ? shortAddress(fundingCluster.sourceWallet) : '',
        wallets: fundingCluster.wallets.map(shortAddress),
      } : { value: 'UNKNOWN', isClustered: null, source: '', wallets: [] },
      holderDistribution,
      devWallet: '',
      holderCoverage,
      riskLevel,
      summary: holderCoverage.status !== 'SAMPLED' ? 'История части кошельков недоступна; риск не оценён' : this.buildSummary({
        fundingCluster,
        previousRugpulls,
        holderDistribution,
        sniperBehavior,
        transferPattern,
      }),
      aiPattern,
      knowledgeGraph,
      features,
    };
  }

  async solanaRpc(method, params = []) {
    let endpoint;
    try {
      endpoint = new URL(this.solanaRpcUrl);
      if (endpoint.protocol !== 'https:' && endpoint.protocol !== 'http:') {
        throw new Error('Invalid protocol');
      }
    } catch {
      throw new Error('Некорректный адрес Solana RPC');
    }
    const data = await fetchJson(endpoint.toString(), {
      timeoutMs: this.timeoutMs,
      method: 'POST',
      body: {
        jsonrpc: '2.0',
        id: `${Date.now()}-${Math.random()}`,
        method,
        params,
      },
    });
    if (data.error) throw new Error(data.error.message || `Solana RPC ${method} failed`);
    return data.result;
  }

  async getTokenSupply(mint) {
    const result = await this.solanaRpc('getTokenSupply', [mint]);
    return tokenAmount(result?.value);
  }

  async getTokenLargestAccounts(mint) {
    const result = await this.solanaRpc('getTokenLargestAccounts', [mint]);
    return Array.isArray(result?.value) ? result.value : [];
  }

  async getTokenAccountOwners(tokenAccounts) {
    if (!tokenAccounts.length) return [];
    const result = await this.solanaRpc('getMultipleAccounts', [
      tokenAccounts,
      { commitment: 'confirmed', encoding: 'jsonParsed' },
    ]);
    return tokenAccounts.map((_, index) => {
      const account = result?.value?.[index];
      return firstString(account?.data?.parsed?.info?.owner);
    });
  }

  async getTokenAccountOwner(tokenAccount) {
    const result = await this.solanaRpc('getAccountInfo', [
      tokenAccount,
      { commitment: 'confirmed', encoding: 'jsonParsed' },
    ]);
    return firstString(result?.value?.data?.parsed?.info?.owner);
  }

  async getSignatures(address, limit = 1000) {
    const result = await this.solanaRpc('getSignaturesForAddress', [
      address,
      { limit },
    ]);
    return Array.isArray(result) ? result : [];
  }

  async getParsedTransaction(signature) {
    return await this.solanaRpc('getTransaction', [
      signature,
      {
        commitment: 'confirmed',
        maxSupportedTransactionVersion: 0,
        encoding: 'jsonParsed',
      },
    ]);
  }

  async analyzeSolanaWallet(wallet, tokenAccount = '') {
    const signatures = await this.getSignatures(wallet, 1000);
    const oldest = signatures.at(-1);
    const walletAgeDays = daysSince(oldest?.blockTime);
    let fundingEvidence = null;
    if (oldest?.signature) {
      fundingEvidence = parseSystemFunding(await this.getParsedTransaction(oldest.signature), wallet);
    }

    let entryEvidence = null;
    if (tokenAccount) {
      const tokenSignatures = await this.getSignatures(tokenAccount, 1000);
      const seen = tokenSignatures.at(-1);
      if (seen?.signature && seen.err === null && Number.isFinite(seen.blockTime) && seen.blockTime > 0) {
        entryEvidence = { kind: 'account_activity', provider: 'solana_rpc',
          txId: seen.signature, atSec: seen.blockTime, tokenAccount };
      }
    }

    return {
      walletAgeDays: signatures.length < 1000 ? walletAgeDays : null,
      fundingEvidence,
      fundingSource: fundingEvidence?.from ?? '',
      fundedAtSec: fundingEvidence?.atSec ?? null,
      entryEvidence,
      txCountSample: signatures.length,
    };
  }

  async fetchDevWalletHistory(devWallet) {
    if (!devWallet) return { previousTokens: 0, previousRugpulls: 0 };
    const urls = [
      `https://frontend-api-v3.pump.fun/coins/user-created-coins/${encodeURIComponent(devWallet)}?offset=0&limit=50&includeNsfw=false`,
      `https://frontend-api.pump.fun/coins/user-created-coins/${encodeURIComponent(devWallet)}?offset=0&limit=50&includeNsfw=false`,
    ];

    for (const url of urls) {
      try {
        const data = await fetchJson(url, { timeoutMs: this.timeoutMs });
        const rows = Array.isArray(data) ? data : data?.coins || data?.data || [];
        return {
          previousTokens: rows.length,
          previousRugpulls: rows.filter(row => this.looksRugpulled(row)).length,
        };
      } catch { }
    }
    return { previousTokens: 0, previousRugpulls: 0 };
  }

  looksRugpulled(row) {
    const flattened = JSON.stringify(row).toLowerCase();
    const liquidityUsd = toNumber(row.liquidityUsd ?? row.liquidity_usd, 0);
    const marketCap = toNumber(row.usd_market_cap ?? row.marketCap ?? row.market_cap, 0);
    const replies = toNumber(row.reply_count, 0);
    return (
      flattened.includes('rug') ||
      flattened.includes('scam') ||
      flattened.includes('honeypot') ||
      marketCap > 0 && marketCap < 1000 ||
      liquidityUsd > 0 && liquidityUsd < 500 ||
      replies === 0 && toNumber(row.complete, 0) === 0
    );
  }

  countConnectedWallets(wallets) {
    const byFundingSource = new Map();
    for (const wallet of wallets) {
      if (!wallet.fundingSource) continue;
      const group = byFundingSource.get(wallet.fundingSource) || [];
      group.push(wallet.wallet);
      byFundingSource.set(wallet.fundingSource, group);
    }
    return [...byFundingSource.values()]
      .filter(group => group.length > 1)
      .reduce((sum, group) => sum + group.length, 0);
  }

  classifyRisk({ fundingCluster, previousRugpulls, holderDistribution, sniperBehavior, behavior, walletAgeDays, connectedWallets, transferPattern }) {
    let score = 0;
    if (fundingCluster.value === 'SHARED_SOURCE') score += 1;
    if (previousRugpulls > 0) score += Math.min(previousRugpulls, 3);
    if (holderDistribution.topHolderPct >= 20) score += 2;
    if (holderDistribution.top5Pct >= 45) score += 2;
    if (behavior === 'sell_pressure') score += 1;
    
    if (walletAgeDays !== null && walletAgeDays <= 7) score += 1;
    if (transferPattern.value === 'whale_concentrated') score += 1;

    if (score >= 5) return 'HIGH';
    if (score >= 2) return 'MEDIUM';
    return 'LOW';
  }

  buildSummary({ fundingCluster, previousRugpulls, holderDistribution, sniperBehavior, transferPattern }) {
    const parts = [];
    if (fundingCluster.value === 'SHARED_SOURCE') parts.push('наблюдается общий источник; контроль не доказан');
    if (previousRugpulls > 0) parts.push(`rugpull-history: ${previousRugpulls}`);
    if (holderDistribution.top5Pct >= 45) parts.push(`top-5 держат ${holderDistribution.top5Pct.toFixed(1)}%`);
    if (sniperBehavior.value === 'EARLY_SWAPS_OBSERVED') parts.push('наблюдаются ранние swaps');
    if (!parts.length) parts.push(`pattern: ${transferPattern.value}`);
    return parts.join('; ');
  }
}
