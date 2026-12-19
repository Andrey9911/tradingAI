import { randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, mkdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const file = join(process.cwd(), 'data', 'extension-openrouter-models.json');
const catalogUrl = 'https://openrouter.ai/api/v1/models?sort=context-high-to-low';
const minimumContext = 4096;
const freeVisionId = id => typeof id==='string' && /^[a-z0-9_~.-]+\/[a-z0-9._:-]+:free$/i.test(id) && id.endsWith(':free');
let updateQueue = Promise.resolve();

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

export async function searchVisionModels(limit = 5) {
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
  const models = selectVisionModels(payload.data, limit);
  if (!models.length) throw new Error('В каталоге нет подходящих бесплатных vision-моделей.');
  return { models, checkedAt: new Date().toISOString() };
}

export async function readVisionModels() {
  try {
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (!Array.isArray(data?.activeModels) || data.activeModels.length > 5 ||
        new Set(data.activeModels).size !== data.activeModels.length || !data.activeModels.every(freeVisionId))
      throw new Error('Повреждён сохранённый список моделей.');
    return data;
  } catch (error) {
    if (error.code === 'ENOENT') return { activeModels: [], models: [], lastUpdatedAt: null };
    throw error;
  }
}

function enqueueUpdate(work) {
  const task = updateQueue.then(work);
  updateQueue = task.catch(() => {});
  return task;
}

function validateIds(ids, allowEmpty = false) {
  if (!Array.isArray(ids) || (!allowEmpty && !ids.length) || ids.length > 5 ||
      new Set(ids).size !== ids.length || !ids.every(freeVisionId))
    throw new Error('Укажите до пяти уникальных идентификаторов бесплатных моделей формата provider/model:free.');
}

async function persistModels(ids, metadata) {
  const data = {activeModels:ids, models:metadata, lastUpdatedAt:new Date().toISOString()};
  await mkdir(dirname(file),{recursive:true});
  const temporary=`${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary,JSON.stringify(data,null,2),{flag:'wx'});
    await rename(temporary,file);
  } catch (error) {
    await unlink(temporary).catch(()=>{});
    throw error;
  }
  return data;
}

async function catalogMetadata(ids) {
  const {models} = await searchVisionModels(Number.MAX_SAFE_INTEGER);
  const byId = new Map(models.map(model=>[model.id,model]));
  if (!ids.every(id=>byId.has(id)))
    throw new Error('Одна из моделей отсутствует в каталоге или больше не является бесплатной vision-моделью.');
  return ids.map(id=>byId.get(id));
}

export function saveVisionModels(ids) {
  return enqueueUpdate(async () => {
    validateIds(ids);
    return persistModels(ids,await catalogMetadata(ids));
  });
}

// Telegram edits the same file. Read inside the shared queue so updates from the extension aren't overwritten.
export function changeVisionModels(change) {
  return enqueueUpdate(async () => {
    const previous = await readVisionModels();
    const ids = change([...previous.activeModels]);
    validateIds(ids,true);
    if (ids.length===previous.activeModels.length && ids.every((id,i)=>id===previous.activeModels[i])) return previous;
    const old = new Set(previous.activeModels);
    const metadata = ids.some(id=>!old.has(id))
      ? await catalogMetadata(ids)
      : (Array.isArray(previous.models) ? previous.models : []).filter(item=>ids.includes(item?.id));
    return persistModels(ids,metadata);
  });
}
