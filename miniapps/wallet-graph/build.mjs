import { copyFile,mkdir } from 'node:fs/promises';
const source=new URL('../../схема/',import.meta.url), target=new URL('./dist/',import.meta.url);
await mkdir(target,{recursive:true});
for(const file of ['index.html','script.js','graph-data.mjs','style.css']) {
  await copyFile(new URL(file,source),new URL(file,target));
}
