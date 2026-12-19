import { z } from 'zod';

const schema=z.strictObject({
  kind:z.enum(['ENTRY_WARNING','EARLY_WARNING','WATCH']),
  assessment:z.enum(['RISK_PERSISTS','RISK_EASING','INSUFFICIENT_DATA']).optional(),
  note:z.string().trim().min(1).max(280),
});
const labels={
  KEY:'OpenRouter не принял ключ (401/403)', NO_KEY:'OPENROUTER_API_KEY не задан',
  NO_MODEL:'не настроена бесплатная текстовая модель', MODEL:'модель недоступна или не подходит для текстового ответа',
  QUOTA:'ограничение бесплатной квоты OpenRouter (429)', PROVIDER:'провайдер модели перегружен (429)',
  BUDGET:'OpenRouter отклонил запрос из-за лимита ключа или бюджета (402)',
  TIMEOUT:'таймаут OpenRouter', NETWORK:'не удалось соединиться с OpenRouter',
  UPSTREAM:'ошибка сервера OpenRouter', HTTP:'OpenRouter отклонил запрос',
  FORMAT:'ответ не прошёл проверку формата', TRUNCATED:'ответ модели обрезан',
  MARKET:'при неполных метриках модель сделала неподтверждённый вывод',
};
export class PositionVerdictError extends Error {
  constructor(codes) {
    const reasons=[...new Set(codes)].slice(-3).map(code=>labels[code]);
    super('Вердикт недоступен: '+reasons.join('; ')+'. Предупреждение остаётся в силе.');
  }
}
const freeTextModel = id => typeof id==='string' &&
  /^[a-z0-9_~.-]+\/[a-z0-9._:-]+$/i.test(id) &&
  (id.endsWith(':free') || id==='openrouter/free') && id!=='scaledown/toolcall:free';

function failure(status, body, headers) {
  if (status===401 || status===403) return ['KEY',false];
  if (status===402) return ['BUDGET',false];
  if (status===429) {
    const source=body?.error?.metadata?.limit_source;
    const upstream=source==='upstream_provider_shared_pool' || source?.startsWith?.('upstream_provider_') ||
      (!source && !headers?.get?.('x-ratelimit-reset') && /upstream/i.test(body?.error?.message ?? ''));
    return upstream ? ['PROVIDER',true] : ['QUOTA',false];
  }
  if (status===404 || (status===400 && /model|endpoint|provider/i.test(body?.error?.message ?? ''))) return ['MODEL',true];
  if (status===408) return ['TIMEOUT',true];
  if (status>=500) return ['UPSTREAM',true];
  return ['HTTP',false];
}

function decode(choice, kind, complete) {
  if (choice?.finish_reason==='length') return {code:'TRUNCATED'};
  const raw=choice?.message?.content?.trim?.();
  if (!raw || typeof raw!=='string') return {code:'FORMAT'};
  const fenced=raw.match(/^\x60\x60\x60(?:json)?\s*([\s\S]*?)\s*\x60\x60\x60$/i);
  let value;
  try { value=JSON.parse(fenced?.[1] ?? raw); } catch { return {code:'FORMAT'}; }
  const parsed=schema.safeParse(value);
  if (!parsed.success || parsed.data.kind!==kind) return {code:'FORMAT'};
  if (kind!=='ENTRY_WARNING') return {text:parsed.data.note};
  if (!parsed.data.assessment) return {code:'FORMAT'};
  if (!complete && parsed.data.assessment!=='INSUFFICIENT_DATA') return {code:'MARKET'};
  const verdict={RISK_PERSISTS:'Давление сохраняется',RISK_EASING:'Давление ослабевает',
    INSUFFICIENT_DATA:'Недостаточно данных для оценки импульса'}[parsed.data.assessment];
  return {text:`Вердикт по позиции: ${verdict}. ${parsed.data.note}`};
}

export async function reviewPositionWithFreeModels({apiUrl,apiKey,models,payload,signal,
  log=entry=>console.warn('[OpenRouter position verdict]',entry)}) {
  if (!apiKey?.trim()) throw new PositionVerdictError(['NO_KEY']);
  const configured=[...new Set(models.filter(freeTextModel))];
  if (!configured.length) throw new PositionVerdictError(['NO_MODEL']);
  // Two explicit models plus the free router, not three paid/unknown fallbacks.
  const explicit=configured.filter(id=>id!=='openrouter/free');
  const candidates=configured[0]==='openrouter/free' ? configured.slice(0,3) : [...explicit.slice(0,2),'openrouter/free'];
  const hourly=b=>Number.isFinite(payload.market?.[b]);
  const missing=['price1h','oi1h','relativeVolume'].filter(key=>!hourly(key));
  const complete=!missing.length;
  const instruction='Ты оцениваешь уже открытую позицию. Не отменяй ценовое предупреждение, не выдумывай числа, '+
    'не давай команд покупать, продавать или менять стоп. Психологические паттерны — только исторический контекст. '+
    (payload.kind==='ENTRY_WARNING'
      ? (complete ? 'Опирайся только на переданные цену, OI, объём и уровни. ' :
         'Обязательное assessment: INSUFFICIENT_DATA. Укажи, чего не хватает. ') +
        'Верни JSON {"kind":"ENTRY_WARNING","assessment":"RISK_PERSISTS|RISK_EASING|INSUFFICIENT_DATA","note":"до 280 символов"}.'
      : 'Верни JSON с тем же kind и коротким note (до 280 символов).');
  const messages=[{role:'system',content:instruction},{
    role:'user',content:JSON.stringify({...payload,missingHourlyMetrics:missing}),
  }];
  const failed=[];
  const total=AbortSignal.timeout(19000);
  for (const model of candidates) {
    if (signal?.aborted || total.aborted) break;
    const attempt=AbortSignal.timeout(6200);
    const requestSignal=AbortSignal.any([total,attempt,...(signal?[signal]:[])]);
    let code,again=true,status;
    try {
      const response=await fetch(apiUrl,{
        method:'POST',signal:requestSignal,
        headers:{'Content-Type':'application/json',Authorization:`Bearer ${apiKey}`},
        body:JSON.stringify({model,max_tokens:384,temperature:0.1, messages,
          provider:{max_price:{prompt:0,completion:0}}}),
      });
      status=response.status;
      let body;
      try { body=await response.json(); }
      catch (error) { if (requestSignal.aborted) throw error; }
      const embedded=Number(body?.error?.code);
      if (!response.ok || body?.error) {
        [code,again]=failure(!response.ok ? status : (embedded || 502),body,response.headers);
      } else {
        const result=decode(body?.choices?.[0],payload.kind,complete);
        if (result.text) return result.text;
        code=result.code;
      }
    } catch {
      if (signal?.aborted) break;
      code=attempt.aborted || total.aborted ? 'TIMEOUT' : 'NETWORK';
    }
    failed.push(code);
    log({model,code,...(status!=null?{http:status}:{})});
    if (!again) break;
  }
  throw new PositionVerdictError(failed.length ? failed : ['TIMEOUT']);
}
