import { logModelRouting, safeModelId } from './logger.mjs';

export const OPENROUTER_CHAT_URL='https://openrouter.ai/api/v1/chat/completions';
export const FREE_ROUTER='openrouter/free';

// Route-owned timing policy: callers choose the route, not timeout values.
const ROUTE_TIMEOUTS = new Map([
  ['chat', { total:190_000, request:90_000 }],
  ['vision', { total:55_000, request:25_000 }],
  ['position', { total:95_000, request:30_000 }],
]);
const DEFAULT_TIMEOUTS = { total:35_000, request:12_000 };

const reasons={
  KEY:'OpenRouter не принял ключ (401/403)', NO_KEY:'OPENROUTER_API_KEY не задан',
  NO_MODEL:'не настроена совместимая бесплатная модель', MODEL:'модель недоступна или несовместима',
  QUOTA:'ограничение бесплатной квоты OpenRouter (429)', PROVIDER:'провайдер модели перегружен (429)',
  BUDGET:'OpenRouter отклонил запрос из-за лимита ключа или бюджета (402)',
  TIMEOUT:'таймаут OpenRouter', NETWORK:'не удалось соединиться с OpenRouter',
  UPSTREAM:'ошибка сервера OpenRouter', HTTP:'OpenRouter отклонил запрос',
  FORMAT:'ответ не прошёл проверку формата', TRUNCATED:'ответ модели обрезан',
  MARKET:'при неполных метриках модель сделала неподтверждённый вывод',
};

export const describeModelFailures = (codes) => [...new Set(codes)].slice(-3).map(code=>reasons[code]??reasons.HTTP).join('; ');

export class ModelRoutingError extends Error {
  constructor(codes) {
    super(describeModelFailures(codes));
    this.codes=Object.freeze([...codes]);
  }
}

export function isFreeModel(id) {
  return Boolean(safeModelId(id) && (id.endsWith(':free') || id===FREE_ROUTER) && id!=='scaledown/toolcall:free');
}

function failure(status, body, headers) {
  if (status===401 || status===403) return ['KEY',false];
  if (status===402) return ['BUDGET',false];
  if (status===429) {
    const source=body?.error?.metadata?.limit_source;
    const upstream=(typeof source==='string' && source.startsWith('upstream_provider_')) ||
      (!source && !headers?.get?.('x-ratelimit-reset') && /upstream/i.test(body?.error?.message ?? ''));
    return upstream ? ['PROVIDER',true] : ['QUOTA',false];
  }
  if (status===404 || (status===400 && /model|endpoint|provider/i.test(body?.error?.message ?? ''))) return ['MODEL',true];
  if (status===408) return ['TIMEOUT',true];
  if (status>=500) return ['UPSTREAM',true];
  return ['HTTP',false];
}

async function waitForRetry(ms, signal) {
  signal.throwIfAborted();
  await new Promise(resolve => {
    const timer=setTimeout(done,ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort',done);
      resolve();
    }
    signal.addEventListener('abort',done,{once:true});
  });
  signal.throwIfAborted();
}

async function withAbort(task, signal) {
  signal.throwIfAborted();
  let abort;
  const cancelled = new Promise((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort',abort,{once:true});
  });
  try { return await Promise.race([Promise.resolve().then(task),cancelled]); }
  finally { signal.removeEventListener('abort',abort); }
}

export function acceptText(body) {
  const choice=body?.choices?.[0];
  if (choice?.finish_reason==='length') return {code:'TRUNCATED'};
  return typeof choice?.message?.content==='string' && choice.message.content.trim()
    ? {value:choice.message.content} : {code:'FORMAT'};
}

export async function routeOpenRouter({
  route, operation, apiKey, apiUrl=OPENROUTER_CHAT_URL, models, request, validate=acceptText, signal, onStatusUpdate,
  maxAttempts=5, onAttempt,
}) {
  if (!apiKey?.trim()) throw new ModelRoutingError(['NO_KEY']);
  const candidates=[...new Set(models.filter(isFreeModel))].slice(0,maxAttempts);
  if (!candidates.length) throw new ModelRoutingError(['NO_MODEL']);
  const failed=[];
  const timeouts=ROUTE_TIMEOUTS.get(route) ?? DEFAULT_TIMEOUTS;
  const total=AbortSignal.timeout(timeouts.total);

  for (const [index,model] of candidates.entries()) {
    if (signal?.aborted || total.aborted) break;
    const attempt=AbortSignal.timeout(timeouts.request);
    const combined=AbortSignal.any([total,attempt,...(signal?[signal]:[])]);
    const started=Date.now();
    let code,again=true,status,truncation,diagnostics,waitMs=0;
    try {
      const response=await withAbort(()=>fetch(apiUrl,{
        method:'POST',signal:combined,
        headers:{'Content-Type':'application/json',Authorization:`Bearer ${apiKey}`},
        body:JSON.stringify({...request,model,provider:{max_price:{prompt:0,completion:0}}}),
      }),combined);
      status=response.status;
      let body;
      try {
        body=await withAbort(()=>typeof response.json==='function' ? response.json() :
          Promise.resolve(response.text()).then(JSON.parse),combined);
      } catch (error) { if (combined.aborted) throw error; }
      if (!response.ok || body?.error) {
        [code,again]=failure(!response.ok ? status : (Number(body.error.code)||502),body,response.headers);
        if (status===429 || Number(body?.error?.code)===429) {
          const retry=response.headers?.get?.('retry-after');
          const seconds=retry == null ? NaN : Number(retry);
          const retryAfterMs=Number.isFinite(seconds) ? Math.max(0,seconds*1000) : Math.max(0,Date.parse(retry)-Date.now());
          diagnostics={limitSource:body?.error?.metadata?.limit_source,provider:body?.error?.metadata?.provider_name,
            retryAfterMs:Number.isFinite(retryAfterMs)?Math.ceil(retryAfterMs):undefined};
          waitMs=code==='PROVIDER' ? (diagnostics.retryAfterMs ?? 500+Math.floor(Math.random()*250)) : 0;
        }
      } else {
        const checked=validate(body);
        if ('value' in checked) {
          logModelRouting({route,event:'success',model,http:status,attempt:index+1,durationMs:Date.now()-started});
          return {body,value:checked.value,model};
        }
        code=checked.code??'FORMAT';
        if (code==='TRUNCATED') {
          truncation={
            operation,
            max_tokens:request?.max_completion_tokens??request?.max_tokens,
            completion_tokens:body?.usage?.completion_tokens,
            reasoning_tokens:body?.usage?.completion_tokens_details?.reasoning_tokens,
          };
        }
      }
    } catch {
      if (signal?.aborted) break;
      code=attempt.aborted || total.aborted ? 'TIMEOUT' : 'NETWORK';
    }
    failed.push(code);
    const next=again && index+1<candidates.length && !total.aborted && !signal?.aborted;
    logModelRouting({route,event:next?'retry':'failed',model,http:status,code,attempt:index+1,
      durationMs:Date.now()-started,...truncation,...diagnostics});
    onAttempt?.({model,code,...(status!=null?{http:status}:{})});
    if (!next) break;
    if (waitMs>0) {
      try {
        await waitForRetry(Math.min(waitMs,timeouts.total),AbortSignal.any([total,...(signal?[signal]:[])]));
      } catch { break; }
    }
    if (onStatusUpdate) {
      // UI failure never counts as a provider failure or triggers an extra model call.
      const progress=AbortSignal.any([total,AbortSignal.timeout(2000),...(signal?[signal]:[])]);
      await withAbort(()=>onStatusUpdate(`⚠️ [OpenRouter] ${model}: ${describeModelFailures([code])}. Пробую следующую модель.`),progress).catch(()=>{});
    }
  }
  throw new ModelRoutingError(failed.length ? failed : ['TIMEOUT']);
}
