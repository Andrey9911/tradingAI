import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { selectVisionModels } from '../src/services/extensionModels.mjs';

const file=resolve(process.argv[2] ?? 'data/extension-openrouter-models.json');
let snapshot;
try { snapshot=JSON.parse(await readFile(file,'utf8')); }
catch (error) {
  if (error.code!=='ENOENT') throw new Error('Не удалось прочитать JSON списка моделей.',{cause:error});
}
if (snapshot && (!Array.isArray(snapshot.activeModels) || !snapshot.activeModels.every(id=>typeof id==='string')))
  throw new Error('В JSON нет корректного массива activeModels.');

const response=await fetch('https://openrouter.ai/api/v1/models',{signal:AbortSignal.timeout(12000)});
if (!response.ok) throw new Error('Каталог OpenRouter: HTTP '+response.status);
const {data}=await response.json();
const compatible=selectVisionModels(data,Number.MAX_SAFE_INTEGER);
const existing=new Set(data.map(model=>model.id));
const eligible=new Set(compatible.map(model=>model.id));
console.log(JSON.stringify({
  fileFound:Boolean(snapshot),
  activeModels:snapshot?.activeModels.map(id=>({
    id, status:eligible.has(id)?'eligible':existing.has(id)?'not_free_or_incompatible':'missing',
  })) ?? null,
  recommended:compatible.slice(0,5).map(({id,contextLength})=>({id,contextLength})),
},null,2));
