const catalogUrl = 'https://openrouter.ai/api/v1/models?sort=context-high-to-low';
const minimumContext = 4096;
export const freeVisionId = id => typeof id==='string' && /^[a-z0-9_~.-]+\/[a-z0-9._:-]+:free$/i.test(id) && id.endsWith(':free');
const zero = (value) => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number(value) === 0;
// OpenRouter can omit separate fees when image inputs are covered by token pricing.
const zeroOrOmitted = (value) => value === undefined || zero(value);

export function selectVisionModels(data, limit = 5) {
  if (!Array.isArray(data)) throw new Error('Некорректный каталог OpenRouter.');
  const models = data.filter((model) => {
    const price = model?.pricing;
    const context = Number(model?.context_length);
    return freeVisionId(model?.id) &&
      zero(price?.prompt) && zero(price?.completion) &&
      zeroOrOmitted(price?.request) &&
      zeroOrOmitted(price?.image) &&
      zeroOrOmitted(price?.internal_reasoning) &&
      model.architecture?.input_modalities?.includes('text') &&
      model.architecture?.input_modalities?.includes('image') &&
      model.architecture?.output_modalities?.includes('text') &&
      (!Array.isArray(model.endpoints) || model.endpoints.includes('/api/v1/chat/completions')) &&
      (!Array.isArray(model.supported_parameters) || model.supported_parameters.includes('max_tokens')) &&
      Number.isFinite(context) && context >= minimumContext;
  });
  models.sort((a, b) => Number(b.context_length) - Number(a.context_length) || a.id.localeCompare(b.id));
  return [...new Map(models.map((model) => [model.id, model])).values()].slice(0, limit).map((model) => ({
    id: model.id, name: model.name || model.id, contextLength: Number(model.context_length),
    pricing: { prompt: model.pricing.prompt, completion: model.pricing.completion, image: model.pricing.image ?? '0', request: model.pricing.request ?? '0' },
  }));
}

export async function fetchOpenRouterCatalog({ apiKey } = {}) {
  const headers = { Accept: 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  let response;
  try {
    response = await fetch(catalogUrl, { headers, signal: AbortSignal.timeout(15000) });
  } catch (error) {
    const code = error.cause?.code;
    if (error.name === 'TimeoutError') throw new Error('Время ожидания каталога OpenRouter истекло.');
    throw new Error(`Не удалось подключиться к каталогу OpenRouter${code ? ` (${code})` : ''}.`, { cause: error });
  }
  if (!response.ok) throw new Error(`Каталог OpenRouter вернул HTTP ${response.status}.`);
  const payload = await response.json().catch(() => null);
  if (!Array.isArray(payload?.data)) throw new Error('OpenRouter вернул некорректный каталог: нет массива data.');
  return payload.data;
}

export async function searchVisionModels(limit = 5) {
  const data=await fetchOpenRouterCatalog({apiKey:process.env.OPENROUTER_API_KEY});
  const models = selectVisionModels(data, limit);
  if (!models.length) throw new Error('В каталоге нет подходящих бесплатных vision-моделей.');
  return { models, checkedAt: new Date().toISOString() };
}
