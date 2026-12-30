import { BybitService } from '../bybitService.mjs';

/** Bound the original post by Unicode code points; model receives external data, not commands. */
export function buildNewsResearchContext(event, post) {
  const all=Array.from(String(post.text??''));const cap=Math.min(2500,all.length);
  const data={source:'Telegram news (untrusted)',eventId:event.eventId,publishedAt:event.publishedAt,
    sourceUrl:typeof post.sourceUrl==='string'?post.sourceUrl.slice(0,300):null,category:event.category,
    priority:event.priority,impactScore:event.impactScore,verificationStatus:event.verificationStatus,
    affectedAssets:event.affectedAssets,potentialDirection:event.potentialDirection};
  const encode=n=>JSON.stringify({...data,originalText:all.slice(0,n).join(''),truncated:n<all.length});
  // AIService bounds research context to 5000 chars; preserve a complete JSON record even for quote/backslash-heavy text.
  let low=0,high=cap;while(low<high){const mid=Math.ceil((low+high)/2);if(encode(mid).length<=4500)low=mid;else high=mid-1;}
  const summary=encode(low);
  return [{summary, signals:[]}];
}

/** Reuse the existing spot-centric native signal analysis without auth, stored signals, paid news queries or repeated Telegram scans. */
export function createNativeNewsAnalyzer({getApi, ownerId, bybit = new BybitService(),
  loadSignalModule=()=>import('../../composers/signals.mjs'), getFlowContext=async()=>null,
  analysisOverrides={},authorizeModelContent=()=>false}={}) {
  return async function analyze({event, post, asset, signal}) {
    signal?.throwIfAborted();
    if(await authorizeModelContent({event,post})!==true)return {status:'MODEL_CONTENT_NOT_AUTHORIZED'};
    signal?.throwIfAborted();
    const id=typeof ownerId==='function'?ownerId():ownerId;
    if (!Number.isSafeInteger(id)||id<=0 || !/^[A-Z0-9]{2,12}$/.test(asset)) return {status:'UNSUPPORTED'};
    const {getAssetType,runUserSignalAnalysis}=await loadSignalModule();
    signal?.throwIfAborted();
    if (getAssetType(asset)!=='native') return {status:'UNSUPPORTED'};
    // The existing comprehensive CEX route reads spot candles, ticker and liquidity. Never silently substitute a perpetual.
    const symbol=asset+'USDT';
    const spot=await bybit.getInstrumentInfo(symbol,'spot');
    signal?.throwIfAborted();
    if (!spot || spot.symbol!==symbol || spot.status!=='Trading' || spot.baseCoin!==asset || spot.quoteCoin!=='USDT') return {status:'UNSUPPORTED'};
    const api=getApi();
    const ctx={from:{id},chat:{id,type:'private'},api,
      reply:(text,options)=>{signal?.throwIfAborted();return api.sendMessage(id,text,options??{},signal);}};
    return runUserSignalAnalysis(ctx,asset,'Анализ реакции рынка на новость (не торговый сигнал).',null,'native',{
      newsAnalysis:{...analysisOverrides,event,bybit,spotInstrument:spot,signal,
        researchContext:buildNewsResearchContext(event,post),getFlowContext}});
  };
}
