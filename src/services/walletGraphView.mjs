// Presentation only: keep transaction edges and inference edges distinct.
const roleNames = new Set(['developer','holder','funding_source','early_swap_sender','transaction_sender','token','admin']);
const edgesByType = {
  native_transfer: 'native_transfer', dev_transfer: 'native_transfer',
  token_transfer: 'token_transfer', confirmed_swap: 'indexed_swap',
  shared_funding_source: 'shared_source', synchronous_entry: 'time_coincidence',
};
const coverageNames = new Set(['SAMPLED','PARTIAL','UNKNOWN']);
const label = (v, max) => typeof v === 'string' ? v.trim().slice(0,max) : '';
const address = v => typeof v === 'string' && /^[a-z0-9_:.=-]{1,96}$/i.test(v);
const tx = v => typeof v === 'string' && /^[a-z0-9_:-]{1,128}$/i.test(v);
const cap = 3300;

export function compactWalletGraph(token, nowSec = Math.floor(Date.now()/1000)) {
  const intel = token?.walletIntel;
  const graph = intel?.knowledgeGraph;
  if (!Array.isArray(graph?.nodes) || !Array.isArray(graph?.edges)) return null;
  const unique = new Map();
  for (const item of graph.nodes) {
    if (!address(item?.address) || unique.has(item.address)) continue;
    const roles = [...new Set((Array.isArray(item.roles) ? item.roles : []).filter(role => roleNames.has(role)))];
    if (!roles.length) continue;
    const pct = roles.includes('holder') && Number.isFinite(item.pct) && item.pct >= 0 && item.pct <= 100
      ? Math.round(item.pct*100)/100 : null;
    unique.set(item.address,{ address:item.address,pct,roles });
  }
  if (!unique.size) return null;
  const admitted = [], seenEdges = new Set();
  for (const e of graph.edges) {
    const evidence = e?.evidence;
    const type = e?.type;
    if (!Object.hasOwn(edgesByType,type) || evidence?.kind !== edgesByType[type] ||
        !unique.has(e.source) || !unique.has(e.target) || e.source === e.target ||
        !Number.isFinite(evidence.atSec) || evidence.atSec < 1 || evidence.atSec > nowSec) continue;
    const ids = [...new Set((Array.isArray(evidence.txIds) ? evidence.txIds : [evidence.txId]).filter(tx))].slice(0,2);
    if (!ids.length || (type === 'synchronous_entry' && ids.length !== 2)) continue;
    const inference = type === 'shared_funding_source' || type === 'synchronous_entry';
    const provider = label(evidence.provider,24);
    const key = JSON.stringify([type,e.source,e.target,ids]);
    if (seenEdges.has(key)) continue;
    seenEdges.add(key);
    admitted.push({ source:e.source,target:e.target,type,inference,provider,atSec:Math.floor(evidence.atSec),ids,side: ['buy','sell'].includes(evidence.side) ? evidence.side : null });
  }
  const incidents=new Map();
  for(const e of admitted) for(const key of [e.source,e.target]) incidents.set(key,(incidents.get(key)??0)+1);
  admitted.sort((a,b) => Number(a.inference)-Number(b.inference) || b.atSec-a.atSec);
  const nodes=[...unique.values()].sort((a,b)=>Number(incidents.has(b.address))-Number(incidents.has(a.address))
    || (b.pct??-1)-(a.pct??-1) || (a.address < b.address ? -1 : a.address > b.address ? 1 : 0));
  const coverage = coverageNames.has(intel.holderCoverage?.status) ? intel.holderCoverage.status : 'PARTIAL';
  return {symbol:label(token.symbol,24)||'Токен',network:label(token.chain,24),coverage, nodes, edges:admitted};
}

export function makeWalletGraphUrl(config, token) {
  let url;
  try { url = new URL(config); } catch { return null; }
  if (url.protocol !== 'https:' || !/^app\d+\.tgcloud\.ai$/.test(url.hostname)
      || url.username || url.password || url.port || url.search || url.hash || url.pathname !== '/') return null;
  const view = compactWalletGraph(token);
  if (!view) return null;
  // Graph is scoped to the private chat; fragment is not sent in HTTP requests.
  // Never send positions, keys, private notes, model payloads or raw RPC records.
  let nodes = view.nodes.slice(0,20);
  let edgeBudget = 24;
  while (nodes.length) {
    const index = new Map(nodes.map((n,i)=>[n.address,i]));
    const all = view.edges.filter(e=>index.has(e.source)&&index.has(e.target));
    const edges = all.slice(0,edgeBudget);
    const wire=[1,view.symbol,view.network,view.coverage,view.nodes.length,view.edges.length,
      nodes.map(n=>[n.address,n.pct,n.roles]),
      edges.map(e=>[index.get(e.source),index.get(e.target),e.type,e.provider,e.atSec,e.ids,e.side])];
    url.hash='g='+Buffer.from(JSON.stringify(wire),'utf8').toString('base64url');
    if(url.href.length <= cap) return url.href;
    if(edgeBudget>Math.max(1, all.length-2)) edgeBudget=Math.max(1,all.length-2);
    else nodes=nodes.slice(0,-1);
  }
  return null;
}
