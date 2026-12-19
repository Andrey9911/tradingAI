import { randomUUID } from 'node:crypto';
import { readFile, writeFile, rename, mkdir, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const file = join(process.cwd(), 'data', 'extension-openrouter-models.json');
import { freeVisionId, searchVisionModels } from './catalog.mjs';
import { FREE_ROUTER } from './transport.mjs';
import { logModelRouting } from './logger.mjs';

let updateQueue = Promise.resolve();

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

// Live compatibility export. Requests refresh it from the shared JSON before routing.
export let OPENROUTER_FREE_MODELS = Object.freeze([FREE_ROUTER]);
let warnedOnRead = false;

export async function getOpenRouterFreeModels() {
  try {
    const {activeModels} = await readVisionModels();
    OPENROUTER_FREE_MODELS = Object.freeze(activeModels.length ? [...activeModels] : [FREE_ROUTER]);
    warnedOnRead = false;
  } catch {
    // A corrupt or temporarily unreadable file must not wipe the last working in-memory route.
    if (!warnedOnRead) logModelRouting({route:'catalog',event:'config_read_failed',code:'CONFIG'});
    warnedOnRead = true;
  }
  return [...OPENROUTER_FREE_MODELS];
}
