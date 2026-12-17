import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

const finite = Number.isFinite;
const id = value => typeof value === 'string' && value.trim() === value && value.length > 0;
const median = list => {
  const sorted = [...list].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return !sorted.length ? null : sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};
const round = n => n === null ? null : Math.round(n * 100) / 100;
const mean = xs => xs.length ? xs.reduce((sum, n) => sum + n, 0) / xs.length : null;

export const DEFAULT_REPLAY_OPTIONS = Object.freeze({
  topK: 10, horizonSec: 3600, executionLagSec: 60, quoteToleranceSec: 300,
  feeBpsPerSide: 30, minClosedPositions: 8, maxBuyAgeSec: 3600,
  profileLookbackSec: 30 * 86400,
});

function replayOptions(options) {
  const o = { ...DEFAULT_REPLAY_OPTIONS, ...options };
  for (const key of Object.keys(DEFAULT_REPLAY_OPTIONS)) {
    if (!Number.isInteger(o[key]) || o[key] < 0) throw new TypeError('Invalid option: ' + key);
  }
  if (!o.topK || !o.horizonSec || !o.executionLagSec || !o.minClosedPositions || !o.profileLookbackSec
      || o.feeBpsPerSide >= 10000) throw new RangeError('Invalid replay limits');
  return o;
}

function isEligibleSwap(e, token, at, o) {
  return e?.kind === 'verified_swap' && e.walletRole === 'verified_token_owner'
    && e.network === 'solana' && e.side === 'buy'
    && e.mint === token.mint && id(e.wallet) && id(e.txId)
    && finite(e.atSec) && finite(e.availableAtSec)
    && e.atSec > 0 && e.atSec >= at - o.maxBuyAgeSec
    && e.atSec <= e.availableAtSec && e.availableAtSec <= at;
}

function walletQuality(positions, mint, at, o) {
  const eligible = new Map();
  for (const p of positions) {
    if (!id(p.positionId) || !id(p.mint) || p.mint === mint
        || ![p.openedAtSec, p.closedAtSec, p.availableAtSec, p.netReturnBps].every(finite)
        || p.openedAtSec <= 0 || p.openedAtSec >= p.closedAtSec
        || p.closedAtSec < at - o.profileLookbackSec || p.closedAtSec > p.availableAtSec
        || p.availableAtSec > at || p.netReturnBps < -10000) continue;
    const old = eligible.get(p.positionId);
    if (!old || old.availableAtSec < p.availableAtSec) eligible.set(p.positionId, p);
  }
  const returns = [...eligible.values()].map(p => p.netReturnBps);
  if (returns.length < o.minClosedPositions) return 0;
  const middle = median(returns);
  const wins = returns.filter(n => n > 0).length;
  // Simple preregistered baseline for experimentation, not a measure of skill significance.
  if (middle <= 0 || wins * 2 <= returns.length) return 0;
  return Math.min(middle, 5000) * Math.min(1, returns.length / 20);
}

function scoreEvidence(token, at, profileByWallet, o) {
  const byWallet = new Map();
  if (token.riskLevel !== 'LOW' && token.riskLevel !== 'MEDIUM') return 0;
  if (!finite(token.riskAvailableAtSec) || token.riskAvailableAtSec > at) return 0;
  for (const e of Array.isArray(token.swaps) ? token.swaps : []) {
    if (!isEligibleSwap(e, token, at, o) || byWallet.has(e.wallet)) continue;
    byWallet.set(e.wallet, walletQuality(profileByWallet.get(e.wallet) ?? [], token.mint, at, o));
  }
  // Do not sum wallets: identities/funders may not be independent.
  return [...byWallet.values()].reduce((max, value) => Math.max(max, value), 0);
}

function nextQuote(rows, target, tolerance) {
  let left = 0, right = rows.length;
  while (left < right) {
    const mid = (left + right) >>> 1;
    if (rows[mid].atSec < target) left = mid + 1;
    else right = mid;
  }
  const quote = rows[left];
  return quote && quote.atSec <= target + tolerance ? quote : null;
}

function simulate(mints, quotesByMint, at, o) {
  const values = [];
  for (const mint of mints) {
    const rows = quotesByMint.get(mint) ?? [];
    const entry = nextQuote(rows, at + o.executionLagSec, o.quoteToleranceSec);
    const exit = entry ? nextQuote(rows, entry.atSec + o.horizonSec, o.quoteToleranceSec) : null;
    if (!entry || !exit) continue;
    const fee = o.feeBpsPerSide / 10000;
    values.push((exit.sellUsd * (1 - fee) / (entry.buyUsd * (1 + fee)) - 1) * 10000);
  }
  return values;
}

export function replaySmartMoney(dataset, options = {}) {
  if (!Array.isArray(dataset?.snapshots) || !Array.isArray(dataset?.quotes)
      || !Array.isArray(dataset?.walletPositions)
      || !finite(dataset.quoteNotionalUsd) || dataset.quoteNotionalUsd <= 0) {
    throw new TypeError('Expected snapshots, quotes, walletPositions and positive quoteNotionalUsd');
  }
  const o = replayOptions(options);
  const profileByWallet = new Map(), quotesByMint = new Map();
  for (const p of dataset.walletPositions) {
    if (!id(p?.wallet)) continue;
    const group = profileByWallet.get(p.wallet) ?? [];
    group.push(p); profileByWallet.set(p.wallet, group);
  }
  for (const q of dataset.quotes) {
    if (!id(q?.mint) || ![q.atSec, q.buyUsd, q.sellUsd].every(finite)
        || q.atSec <= 0 || q.sellUsd <= 0 || q.buyUsd < q.sellUsd) continue;
    const group = quotesByMint.get(q.mint) ?? new Map();
    const old = group.get(q.atSec);
    // Conservatively merge conflicting quotes from the same timestamp.
    group.set(q.atSec, old ? { ...q, buyUsd: Math.max(old.buyUsd, q.buyUsd),
      sellUsd: Math.min(old.sellUsd, q.sellUsd) } : q);
    quotesByMint.set(q.mint, group);
  }
  for (const [mint, rows] of quotesByMint) quotesByMint.set(mint,
    [...rows.values()].sort((a, b) => a.atSec - b.atSec));

  const byMarket = (a, b) => b.marketScore - a.marketScore || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0);
  const windows = [];
  const snapshotTimes = new Set();
  for (const s of [...dataset.snapshots].sort((a,b) => a?.atSec-b?.atSec)) {
    if (!finite(s?.atSec) || s.atSec <= 0 || !Array.isArray(s.tokens)) continue;
    if (snapshotTimes.has(s.atSec)) throw new RangeError('Duplicate snapshot timestamp');
    snapshotTimes.add(s.atSec);
    const eligible = new Map();
    for (const t of s.tokens) {
      if (t?.network !== 'solana' || !id(t.mint) || !finite(t.marketScore)
          || !finite(t.availableAtSec) || t.availableAtSec <= 0 || t.availableAtSec > s.atSec) continue;
      if (eligible.has(t.mint)) throw new RangeError('Duplicate mint in snapshot');
      eligible.set(t.mint, t);
    }
    const shared = [...eligible.values()].sort(byMarket);
    const baseline = shared.slice(0,o.topK).map(t => t.mint);
    const scored = shared.map(t => ({ ...t, smartScore: scoreEvidence(t,s.atSec,profileByWallet,o) }));
    const ranked = scored.sort((a,b) => b.smartScore-a.smartScore || byMarket(a,b)).slice(0,o.topK);
    const smart = ranked.map(t => t.mint);
    const baseReturns = simulate(baseline, quotesByMint, s.atSec, o);
    const smartReturns = simulate(smart, quotesByMint, s.atSec, o);
    const complete = baseline.length === o.topK && baseReturns.length === baseline.length
      && smartReturns.length === smart.length;
    windows.push({
      atSec:s.atSec, candidates:shared.length, baseline, smart,
      evidencePicks:ranked.filter(t=>t.smartScore>0).map(t=>t.mint),
      baselineMissing:baseline.length-baseReturns.length, smartMissing:smart.length-smartReturns.length,
      baselineMeanNetBps:round(mean(baseReturns)), smartMeanNetBps:round(mean(smartReturns)),
      pairedNetDifferenceBps:complete ? round(mean(smartReturns)-mean(baseReturns)) : null,
    });
  }
  const paired = windows.filter(w => w.pairedNetDifferenceBps !== null);
  return {
    options:o, quoteNotionalUsd:dataset.quoteNotionalUsd,
    counts:{ windows:windows.length, completePaired:paired.length,
      underCapacity:windows.filter(w=>w.baseline.length<o.topK).length,
      baselineMissingQuotes:windows.reduce((n,w)=>n+w.baselineMissing,0),
      smartMissingQuotes:windows.reduce((n,w)=>n+w.smartMissing,0),
      smartEvidencePicks:windows.reduce((n,w)=>n+w.evidencePicks.length,0) },
    pairedMeanNetBps:{ baseline:round(mean(paired.map(w=>w.baselineMeanNetBps))),
      smart:round(mean(paired.map(w=>w.smartMeanNetBps))),
      difference:round(mean(paired.map(w=>w.pairedNetDifferenceBps))) },
    windows,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [path] = process.argv.slice(2);
  if (!path) {
    console.error('Usage: node scripts/replay-smart-money.mjs historical-dataset.json');
    process.exitCode = 1;
  } else {
    try {
      const dataset = JSON.parse(await readFile(path, 'utf8'));
      console.log(JSON.stringify(replaySmartMoney(dataset), null, 2));
    } catch (err) {
      console.error(err.message);
      process.exitCode = 1;
    }
  }
}
