export const roleLabels = Object.freeze({developer:'Разработчик',holder:'Держатель',funding_source:'Источник пополнения',
  early_swap_sender:'Отправитель раннего свопа',transaction_sender:'Отправитель транзакции',token:'Токен',admin:'Администратор jetton'});
export const edgeLabels=Object.freeze({native_transfer:'Нативный перевод',dev_transfer:'Перевод от разработчика',
  token_transfer:'Перевод токена',confirmed_swap:'Индексированный своп',
  shared_funding_source:'Общий источник · косвенно',synchronous_entry:'Близкое время · косвенно'});
export const isInference = type => type==='shared_funding_source'||type==='synchronous_entry';
const friendly = (v,max) => typeof v==='string' && v.length<=max;
const counts = v => Number.isSafeInteger(v) && v>=0;

export function decodeGraphFragment(hash) {
  const match=typeof hash==='string' && /^#g=([a-z0-9_-]{1,3300})$/i.exec(hash);
  if(!match)return null;
  try {
    const bytes=Uint8Array.from(atob(match[1].replace(/-/g,'+').replace(/_/g,'/')), c=>c.charCodeAt(0));
    const value=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(bytes));
    if(!Array.isArray(value)||value.length!==8)return null;
    const [version,symbol,network,coverage,totalNodes,totalEdges,nodes,edges]=value;
    if(version!==1||!friendly(symbol,24)||!friendly(network,24)||
       !['SAMPLED','PARTIAL','UNKNOWN'].includes(coverage)||
       !Array.isArray(nodes)||!Array.isArray(edges)||!nodes.length||nodes.length>20||edges.length>24||
       !counts(totalNodes)||!counts(totalEdges)||totalNodes<nodes.length||totalEdges<edges.length)return null;
    const used=new Set();
    if(nodes.some(row=>{
      if(!Array.isArray(row)||row.length!==3)return true;
      const [address,pct,roles]=row;
      if(typeof address!=='string'||!/^[a-z0-9_:.=-]{1,96}$/i.test(address)||used.has(address)||
        !(pct===null||Number.isFinite(pct)&&pct>=0&&pct<=100)||!Array.isArray(roles)||!roles.length||
        roles.some(role=>!Object.hasOwn(roleLabels,role)))return true;
      used.add(address);return false;
    }))return null;
    if(edges.some(row=>{
      if(!Array.isArray(row)||row.length!==7)return true;
      const [from,to,type,provider,at,txs,side]=row;
      return !counts(from)||!counts(to)||from===to||from>=nodes.length||to>=nodes.length||
        !Object.hasOwn(edgeLabels,type)||!friendly(provider,24)||!counts(at)||at<1||
        !Array.isArray(txs)||!txs.length||txs.length>2||txs.some(tx=>typeof tx!=='string'||!/^[a-z0-9_:-]{1,128}$/i.test(tx))||
        ![null,'buy','sell'].includes(side);
    }))return null;
    return {symbol,network,coverage,totalNodes,totalEdges,nodes,edges};
  }catch{return null;}
}
