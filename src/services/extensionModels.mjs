import { readFile, writeFile, rename, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const file = join(process.cwd(), 'data', 'extension-openrouter-models.json');
const catalogUrl = 'https://openrouter.ai/api/v1/models?sort=context-high-to-low';
const minimumContext = 4096;
let updateQueue = Promise.resolve();

const zero = (value) => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number(value) === 0;
// OpenRouter can omit separate fees when image inputs are covered by token pricing.
const zeroOrOmitted = (value) => value === undefined || zero(value);

export function selectVisionModels(data, limit = 5) {
  if (!Array.isArray(data)) throw new Error('Некорректный каталог OpenRouter.');
  const models = data.filter((model) => {
    const price = model?.pricing;
    const context = Number(model?.context_length);
    return typeof model?.id === 'string' && model.id.endsWith(':free') &&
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

export async function searchVisionModels() {
  const headers = { Accept: 'application/json' };
  if (process.env.OPENROUTER_API_KEY) headers.Authorization = `Bearer ${process.env.OPENROUTER_API_KEY}`;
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
  const models = selectVisionModels(payload.data);
  if (!models.length) throw new Error('В каталоге нет подходящих бесплатных vision-моделей.');
  return { models, checkedAt: new Date().toISOString() };
}

export async function readVisionModels() {
  try {
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(data.activeModels) || !data.activeModels.every((id) => typeof id === 'string' && id.endsWith(':free')))
      throw new Error('Повреждён сохранённый список моделей.');
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return { activeModels: [], models: [], lastUpdatedAt: null };
    throw error;
  }
}

export async function saveVisionModels(ids) {
  const task = updateQueue.then(async () => {
    if (!Array.isArray(ids) || !ids.length || ids.length > 5 || new Set(ids).size !== ids.length ||
      !ids.every((id) => typeof id === 'string' && id.endsWith(':free')))
      throw new Error('Укажите от одной до пяти уникальных бесплатных моделей.');
    const { models } = await searchVisionModels();
    const byId = new Map(models.map((model) => [model.id, model]));
    if (!ids.every((id) => byId.has(id))) throw new Error('Одна из моделей больше не подходит или отсутствует в текущем каталоге.');
    const data = { activeModels: ids, models: ids.map((id) => byId.get(id)), lastUpdatedAt: new Date().toISOString() };
    await mkdir(dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(temporary, JSON.stringify(data, null, 2), { flag: 'wx' });
    await rename(temporary, file);
    return data;
  });
  updateQueue = task.catch(() => {});
  return task;
}
