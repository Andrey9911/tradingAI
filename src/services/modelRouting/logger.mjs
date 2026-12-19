const routes = new Set(['chat','position','vision','catalog','analysis']);
const events = new Set(['success','retry','failed','fallback','config_read_failed']);
const reasons = new Set(['NO_KEY','NO_MODEL','KEY','BUDGET','QUOTA','PROVIDER','MODEL','TIMEOUT','NETWORK','UPSTREAM','HTTP','FORMAT','TRUNCATED','MARKET','CONFIG','ANALYSIS']);
const operations = new Set(['order_advice','portfolio_advice','entry_signal','discovered_token','signal_narrative',
  'trade_behavior','signal_news','autoposting','extension_analysis']);
const numberIn = (n,min,max) => Number.isInteger(n) && n>=min && n<=max;

export function safeModelId(value) {
  return typeof value==='string' && /^[a-z0-9_~.-]{1,64}\/[a-z0-9._:-]{1,128}$/i.test(value) ? value : undefined;
}

export function logModelRouting({ route, event, model, http, code, attempt, durationMs, operation } = {}) {
  if (!routes.has(route) || !events.has(event)) return;
  const entry={route,event};
  if (safeModelId(model)) entry.model=model;
  if (numberIn(http,100,599)) entry.http=http;
  if (reasons.has(code)) entry.code=code;
  if (numberIn(attempt,1,100)) entry.attempt=attempt;
  if (numberIn(durationMs,0,600000)) entry.durationMs=durationMs;
  if (operations.has(operation)) entry.operation=operation;
  (event==='success' ? console.info : console.warn)('[OpenRouter]',entry);
}

export function logModelAnalysisFailure(operation, code='ANALYSIS') {
  logModelRouting({route:'analysis',event:'failed',operation,code});
}
