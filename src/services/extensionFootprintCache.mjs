import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const HEADER = 'source\tsymbol\tintervalMin\tstartMs\tupdatedMs\tcoverage\topen\thigh\tlow\tclose\tprice\tbuy\tsell\tdelta';
const WINDOWS = [1,3,5,15,30,60,120,240,360,720,1440];
const number = (v, min = 0) => typeof v === 'number' && Number.isFinite(v) && v >= min;
export function normalizeFootprint(input) {
  const x = input ?? {};
  if (x.source !== 'BYBIT_LINEAR' || typeof x.symbol !== 'string' || !/^[A-Z0-9]{2,20}USDT$/.test(x.symbol) ||
      !WINDOWS.includes(x.intervalMin) || !Number.isSafeInteger(x.startMs) || x.startMs < 0 ||
      x.startMs % (x.intervalMin * 60000) !== 0 || !Number.isSafeInteger(x.updatedMs) ||
      x.updatedMs < x.startMs || !['PARTIAL','OBSERVED'].includes(x.coverage) ||
      ![x.open,x.high,x.low,x.close].every(v => number(v,Number.MIN_VALUE)) ||
      x.low > Math.min(x.open,x.close) || x.high < Math.max(x.open,x.close) ||
      !Array.isArray(x.rows) || x.rows.length < 1 || x.rows.length > 2000) throw new RangeError('Некорректный снимок footprint.');
  const used = new Set();
  const result = x.rows.map(({price,buy,sell}={}) => {
    if (!number(price,Number.MIN_VALUE) || price < x.low || price > x.high || used.has(price) ||
        !number(buy) || !number(sell) || !Number.isFinite(buy+sell) || buy+sell<=0) throw new RangeError('Некорректная строка footprint.');
    used.add(price);
    return {price,buy,sell,delta:buy-sell};
  }).sort((a,b)=>b.price-a.price);
  const {source,symbol,intervalMin,startMs,updatedMs,coverage,open,high,low,close}=x;
  return {source,symbol,intervalMin,startMs,updatedMs,coverage,open,high,low,close,
    direction:close>open?'UP':close<open?'DOWN':'FLAT',rows:result};
}
export function encodeFootprint(input) {
  const x=normalizeFootprint(input);
  const prefix=[x.source,x.symbol,x.intervalMin,x.startMs,x.updatedMs,x.coverage,x.open,x.high,x.low,x.close];
  return HEADER+'\n'+x.rows.map(r=>[...prefix,r.price,r.buy,r.sell,r.delta].join('\t')).join('\n')+'\n';
}
export function decodeFootprint(text) {
  if(typeof text!=='string' || text.length>1_000_000) throw new RangeError('Некорректный TSV footprint.');
  const [header,...lines]=text.trimEnd().split(/\r?\n/);
  if(header!==HEADER || !lines.length || lines.length>2000) throw new RangeError('Некорректный TSV footprint.');
  const cells=lines.map(s=>s.split('\t'));
  const prefix=cells[0].slice(0,10);
  if(cells.some(row=>row.length!==14 || row.some(cell=>!cell) || row.slice(0,10).some((cell,i)=>cell!==prefix[i]) ||
      Number(row[13])!==Number(row[11])-Number(row[12]))) throw new RangeError('Некорректный TSV footprint.');
  const [source,symbol,intervalMin,startMs,updatedMs,coverage,open,high,low,close]=prefix;
  return normalizeFootprint({source,symbol,intervalMin:+intervalMin,startMs:+startMs,updatedMs:+updatedMs,coverage,
    open:+open,high:+high,low:+low,close:+close,rows:cells.map(row=>({price:+row[10],buy:+row[11],sell:+row[12]}))});
}
export function createFootprintCache(file = resolve('data','extension-footprint.tsv')) {
  let pending = Promise.resolve();
  return {
    async read() {
      await pending;
      try { return decodeFootprint(await readFile(file,'utf8')); }
      catch (error) { if (error.code==='ENOENT') return null; throw error; }
    },
    write(input) {
      const text=encodeFootprint(input);
      const job=pending.then(async()=>{
        const temp=file+'.'+randomUUID()+'.tmp';
        await mkdir(dirname(file),{recursive:true});
        try {
          await writeFile(temp,text,{flag:'wx',mode:0o600});
          await rename(temp,file);
        } finally { await rm(temp,{force:true}).catch(()=>{}); }
        return decodeFootprint(text);
      });
      pending=job.catch(()=>{});
      return job;
    }
  };
}
