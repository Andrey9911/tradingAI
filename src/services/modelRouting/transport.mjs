import { performance } from 'node:perf_hooks';
import { setTimeout as sleep } from 'node:timers/promises';
import { logModelRouting, safeModelId } from './logger.mjs';

export const OPENROUTER_CHAT_URL='https://openrouter.ai/api/v1/chat/completions';
export const FREE_ROUTER='openrouter/free';

const DEFAULT_REQUEST_INTERVAL_MS=3200;
let lastRequestStarted=-Infinity;

function requestIntervalMs() {
  const value=process.env.OPENROUTER_REQUEST_INTERVAL_MS?.trim();
  const ms=Number(value);
  return value && Number.isSafeInteger(ms) && ms>0 && ms<=60_000
    ? ms : DEFAULT_REQUEST_INTERVAL_MS;
}

function retryAfterMs(headers) {
  const value=headers?.get?.('retry-after')?.trim();
  if (!value) return 0;
  if (/^\d+$/.test(value)) return Number(value)*1000;
  const date=Date.parse(value);
  return Number.isFinite(date) ? Math.max(0,date-Date.now()) : 0;
}

async function waitForRequestSlot(interval, notBefore, signal) {
  for (;;) {
    signal.throwIfAborted();
    const now=performance.now();
    const remaining=Math.max(lastRequestStarted+interval,notBefore)-now;
    if (remaining<=0) {
      // No await between checking and reserving: concurrent routes share this start time.
      lastRequestStarted=now;
      return;
    }
    await sleep(Math.min(Math.ceil(remaining),2_147_483_647),undefined,{signal});
  }
}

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
  route, apiKey, apiUrl=OPENROUTER_CHAT_URL, models, request, validate=acceptText, signal, onStatusUpdate,
  deadlineMs=35000, attemptMs=12000, maxAttempts=5, onAttempt,
}) {
  if (!apiKey?.trim()) throw new ModelRoutingError(['NO_KEY']);
  const candidates=[...new Set(models.filter(isFreeModel))].slice(0,maxAttempts);
  if (!candidates.length) throw new ModelRoutingError(['NO_MODEL']);
  const failed=[];
  const total=AbortSignal.timeout(deadlineMs);
  const queueSignal=signal ? AbortSignal.any([total,signal]) : total;
  const interval=requestIntervalMs();
  let notBefore=-Infinity;

  for (const [index,model] of candidates.entries()) {
    try {
      await waitForRequestSlot(interval,notBefore,queueSignal);
    } catch {
      break;
    }
    const attempt=AbortSignal.timeout(attemptMs);
    const combined=AbortSignal.any([total,attempt,...(signal?[signal]:[])]);
    const started=Date.now();
    let code,again=true,status;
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
        if (code==='PROVIDER') notBefore=performance.now()+retryAfterMs(response.headers);
      } else {
        const checked=validate(body);
        if ('value' in checked) {
          logModelRouting({route,event:'success',model,http:status,attempt:index+1,durationMs:Date.now()-started});
          return {body,value:checked.value,model};
        }
        code=checked.code??'FORMAT';
      }
    } catch {
      if (signal?.aborted) break;
      code=attempt.aborted || total.aborted ? 'TIMEOUT' : 'NETWORK';
    }
    failed.push(code);
    const next=again && index+1<candidates.length && !total.aborted && !signal?.aborted;
    logModelRouting({route,event:next?'retry':'failed',model,http:status,code,attempt:index+1,durationMs:Date.now()-started});
    onAttempt?.({model,code,...(status!=null?{http:status}:{})});
    if (!next) break;
    if (onStatusUpdate) {
      // UI failure never counts as a provider failure or triggers an extra model call.
      const progress=AbortSignal.any([total,AbortSignal.timeout(2000),...(signal?[signal]:[])]);
      await withAbort(()=>onStatusUpdate(`⚠️ [OpenRouter] ${model}: ${describeModelFailures([code])}. Пробую следующую модель.`),progress).catch(()=>{});
    }
  }
  throw new ModelRoutingError(failed.length ? failed : ['TIMEOUT']);
}
