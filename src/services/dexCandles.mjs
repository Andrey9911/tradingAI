const floorBin = (t,step,origin) => Math.floor((t-origin)/step)*step+origin;
export const MONDAY_UTC = 4*86400; // 1970-01-05T00:00:00Z

export function closedDexCandles(rows, step, asOf, origin = 0) {
  const valid = new Map(), conflicting = new Set();
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!Array.isArray(r) || r.length < 6) continue;
    const c=r.slice(0,6),[t,o,h,l,close,volume]=c;
    if (!c.every(Number.isFinite) || !Number.isSafeInteger(t) || t <= 0 ||
        floorBin(t,step,origin)!==t || t+step>asOf ||
        Math.min(o,h,l,close)<=0 || l>Math.min(o,close) || h<Math.max(o,close) || volume<0) continue;
    const prev=valid.get(t);
    if(prev && prev.some((v,i)=>v!==c[i])) conflicting.add(t);
    else valid.set(t,c);
  }
  return [...valid.values()].filter(c=>!conflicting.has(c[0])).sort((a,b)=>a[0]-b[0]);
}

export function completeDexBuckets(rows, partSec, count, asOf, origin = 0) {
  const byTime=new Map(closedDexCandles(rows,partSec,asOf,origin).map(c=>[c[0],c]));
  const size=partSec*count, output=[];
  for(const [t,first] of byTime){
    if(floorBin(t,size,origin)!==t || t+size>asOf)continue;
    const series=Array.from({length:count},(_,i)=>byTime.get(t+i*partSec));
    if(series.some(r=>!r))continue;
    output.push([t,first[1],Math.max(...series.map(r=>r[2])),Math.min(...series.map(r=>r[3])),
      series.at(-1)[4],series.reduce((sum,r)=>sum+r[5],0)]);
  }
  return output;
}
