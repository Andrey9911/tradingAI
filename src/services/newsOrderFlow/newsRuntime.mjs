import {classifyNews} from './newsClassifier.mjs';
import {createNewsFlowMonitor} from './flowMonitor.mjs';
import {createNewsCoordinator} from './newsCoordinator.mjs';
import {createProjectTelegramNewsIngestion} from './telegramProjectAdapter.mjs';
import {createNewsReactionNotifier} from './newsTelegramNotifier.mjs';
import {createNewsReactionHistory} from './newsReactionHistory.mjs';
import {createNativeNewsAnalyzer} from './nativeNewsAnalysis.mjs';
import {compactFlowContext} from '../orderFlowStore.mjs';

/** Production composition uses selected-channel read-only collection and deterministic analysis only. */
export function createNewsRuntime({pool,getApi,ownerId,log=()=>{},createMonitor=createNewsFlowMonitor,
  createIngestion=createProjectTelegramNewsIngestion,createCoordinator=createNewsCoordinator,history=createNewsReactionHistory(),
  authorizeModelContent=null,createAnalyzer=createNativeNewsAnalyzer}={}){
  const monitor=createMonitor({pool,notify:createNewsReactionNotifier({getApi,ownerId}),
    onError:()=>log('NEWS_FLOW_ERROR'),onEnd:async summary=>{await history.append(summary);log(`NEWS_FLOW_END ${summary.symbol} ${summary.endReason}`);}});
  // No blanket consent for ingesting Telegram content in an AI model. The native-analysis adapter is independently tested
  // and requires a separate, verified source-specific policy before invoking a model with the post.
  const analyze=typeof authorizeModelContent==='function'?createAnalyzer({getApi,ownerId,authorizeModelContent,
    getFlowContext:async symbol=>compactFlowContext(monitor.session?.(symbol),symbol)}):null;
  const coordinator=createCoordinator({classify:classifyNews,monitor,analyze,...(analyze?{authorizeModelContent}:{}),onError:code=>log(code),onResult:r=>log(`NEWS_ANALYSIS ${r.status}`)});
  const ingestion=createIngestion({onPost:(post,options)=>coordinator.onPost(post,options),onError:e=>log(`NEWS_INGESTION ${e.code}`)});
  return {start:()=>ingestion.start(),status:()=>({ingestion:ingestion.status(),coordinator:coordinator.status(),flow:monitor.status()}),
    async stop(){try{await ingestion.stop();}finally{await coordinator.stop();}}};
}
