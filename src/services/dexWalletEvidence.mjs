import { normalizeGeckoNetwork } from './geckoOhlcvService.mjs';

export const evidenceAddress = v => typeof v === 'string' && /^[a-z0-9_:.=-]{1,96}$/i.test(v);
const addr = v => !evidenceAddress(v) ? '' : /^0x[0-9a-f]{40}$/i.test(v) ? v.toLowerCase() : v;
const acceptableTrade = (e, chain, token, observedAtSec) => e?.kind === 'indexed_swap' &&
  normalizeGeckoNetwork(e.network) === chain && addr(e.tokenAddress) === token &&
  ['buy','sell'].includes(e.side) && e.actorRole === 'transaction_sender' && Boolean(addr(e.actor)) &&
  typeof e.txId === 'string' && /^[a-z0-9_-]{1,128}$/i.test(e.txId) &&
  Number.isFinite(e.atSec) && e.atSec > 0 && e.atSec <= observedAtSec;

// Do not transform an indexer's transaction sender into owner, identity or Smart Money.
export function buildDexWalletEvidence(token, walletIntel, trades, observedAtSec) {
  const chain=normalizeGeckoNetwork(token?.chain);
  const target=addr(token?.address);
  const original=walletIntel?.knowledgeGraph;
  const nodes=Array.isArray(original?.nodes)?[...original.nodes]:[];
  const edges=Array.isArray(original?.edges)?[...original.edges]:[];
  const ids=new Set(nodes.map(x=>addr(x?.address)).filter(Boolean));
  const seen=new Set(), senders=new Set();
  for(const row of Array.isArray(trades)?trades:[]){
    const e=row?.evidence;
    if(!chain||!target||!Number.isSafeInteger(observedAtSec)||!acceptableTrade(e,chain,target,observedAtSec)) continue;
    const actor=addr(e.actor);
    if(actor===target || seen.has(e.txId))continue;
    seen.add(e.txId);senders.add(actor);
    if(!ids.has(actor)){ids.add(actor);nodes.push({address:actor,roles:['transaction_sender'],pct:null});}
    if(!ids.has(target)){ids.add(target);nodes.push({address:target,roles:['token'],pct:null});}
    edges.push({source:actor,target,type:'confirmed_swap',evidence:{
      kind:'indexed_swap',provider:'geckoterminal',network:chain,tokenAddress:target,side:e.side,
      actorRole:'transaction_sender',atSec:Math.floor(e.atSec),txId:e.txId,observedAtSec,
    }});
  }
  return {
    graph:{ nodes,edges },
    summary:{
      sample:'TOP_RECENT_TRADES', observedAtSec, indexedSwaps:seen.size, transactionSenders:senders.size,
      smartMoney:'INSUFFICIENT_DATA',
      missing:['VERIFIED_WALLET_OWNER','AS_OF_CLOSED_NET_HISTORY','REPRESENTATIVE_UNIVERSE'],
    }
  };
}
