import { z } from 'zod';
import { describeModelFailures, FREE_ROUTER, isFreeModel, ModelRoutingError, routeOpenRouter } from './modelRouting/transport.mjs';

const schema=z.strictObject({
  kind:z.enum(['ENTRY_WARNING','EARLY_WARNING','WATCH']),
  assessment:z.enum(['RISK_PERSISTS','RISK_EASING','INSUFFICIENT_DATA']).optional(),
  note:z.string().trim().min(1).max(280),
});
export class PositionVerdictError extends Error {
  constructor(codes) {
    const reason=codes.length===1 && codes[0]==='NO_MODEL' ? 'не настроена бесплатная текстовая модель' : describeModelFailures(codes);
    super('Вердикт недоступен: '+reason+'. Предупреждение остаётся в силе.');
  }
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
  log}) {
  if (!apiKey?.trim()) throw new PositionVerdictError(['NO_KEY']);
  const configured=[...new Set(models.filter(isFreeModel))];
  if (!configured.length) throw new PositionVerdictError(['NO_MODEL']);
  // Preserve the saved order. Use the free router if there's a remaining attempt.
  const candidates=[...new Set([...configured,FREE_ROUTER])].slice(0,3);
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
  try {
    const {value}=await routeOpenRouter({
      route:'position',apiUrl,apiKey,models:candidates,signal,
      deadlineMs:19000,attemptMs:6200,maxAttempts:3,onAttempt:log,
      request:{messages,max_tokens:384,temperature:0.1},
      validate:body=>{
        const parsed=decode(body?.choices?.[0],payload.kind,complete);
        return parsed.text ? {value:parsed.text} : {code:parsed.code};
      },
    });
    return value;
  } catch (error) {
    if (error instanceof ModelRoutingError) throw new PositionVerdictError(error.codes);
    throw error;
  }
}
