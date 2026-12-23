import test from 'node:test';
import assert from 'node:assert/strict';
import {buildOrderFlowReport,buildOrderFlowSvg,buildOrderFlowReportPage} from '../src/services/orderFlowReport.mjs';

const book={asks:[[101,100],[102,5]],bids:[[99,100],[98,5]]};
function session(n,{start=0,buy=i=>i<30?2:8,sell=1,price=i=>100+i/100}={}){
  let cvd=0;
  const frames=Array.from({length:n},(_,i)=>{
    const t=(start+i)*1000,b=buy(i),p=price(i);
    cvd+=b-sell;
    return {startMs:t,endMs:t+1000,buy:b,sell,delta:b-sell,cvd,open:p,high:p+.25,low:p-.25,close:p,
      priceStart:p,priceEnd:p,trades:2,specialVolume:0,levels:[{price:p,buy:b,sell}],bookStart:book,bookEnd:book,bookCoverage:'OBSERVED',quality:'OBSERVED'};
  });
  return {symbol:'BTCUSDT',exchange:'Bybit',market:'linear',status:'OBSERVING',frames};
}
const opts={timeframeSec:60,windowSec:5,limit:6};
function segments(svg,key){
  return [...svg.matchAll(new RegExp('<line [^>]+data-series="'+key+'"[^>]+>','g'))].map(m=>m[0]);
}
test('report is standalone vector with five charts and chronology, exact-sized screenshot page',()=>{
  const s=session(180);
  const html=buildOrderFlowReport(s,opts),svg=buildOrderFlowSvg(s,opts),page=buildOrderFlowReportPage(s,opts);
  for(const label of ['Цена / Footprint','Скорость Buy / Sell','Скорость дельты','Ускорение Buy / Sell','Cumulative Volume Delta (CVD)','Причины и последовательность'])assert.ok(svg.includes(label),label);
  assert.match(svg,/полных 3, неполных 0, пропусков 0/);
  assert.match(html,/^<!doctype html>/);
  assert.match(html,/default-src 'none'/);
  assert.ok(html.includes(svg));
  assert.doesNotMatch(html,/<script\b|<link\b|<iframe\b|(?:src|href)=["']https?:/i);
  assert.ok(page.html.includes(svg));
  assert.equal(page.width,1040);
  assert.ok(page.height>1000&&page.width+page.height<10000);
  assert.match(svg,new RegExp('width="'+page.width+'" height="'+page.height+'"'));
  assert.ok(segments(svg,'buyVelocity').every(x=>x.includes('data-segment="observed"')));
});
test('reproduces screenshot: adjacent partial 5m buckets render dashed buy/sell, delta, CVD and acceleration',()=>{
  const svg=buildOrderFlowSvg(session(240,{start:180,buy:i=>i<120?2:8}),{...opts,timeframeSec:300});
  assert.match(svg,/полных 0, неполных 2, пропусков 0/);
  for(const key of ['buyVelocity','sellVelocity','deltaVelocity','cvd','buyAcceleration','sellAcceleration']){
    const lines=segments(svg,key);
    assert.ok(lines.length===1,key+' expected one segment');
    assert.match(lines[0],/stroke-dasharray="7 5"/,key);
    assert.match(lines[0],/data-segment="partial"/,key);
  }
  assert.match(svg,/data-coverage="PARTIAL"/);
  assert.match(svg,/120\/300 с/);
  assert.doesNotMatch(svg,/NaN|Infinity|undefined/);
});
test('true gap between adjacent partial buckets does not invent continuity or cross-gap CVD',()=>{
  const s=session(60,{start:30});
  s.frames=s.frames.filter(f=>f.startMs<55000||f.startMs>=65000);
  const svg=buildOrderFlowSvg(s,opts);
  for(const key of ['buyVelocity','sellVelocity','deltaVelocity','cvd','buyAcceleration','sellAcceleration'])assert.equal(segments(svg,key).length,0,key);
  assert.match(svg,/data-point="partial" data-series="cvd"/);
});
test('missing whole candle or interior hole remains explicit blank area rather than zero sample',()=>{
  const s=session(180);
  s.frames=s.frames.filter(f=>f.startMs!==15000&&(f.startMs<60000||f.startMs>=120000));
  const svg=buildOrderFlowSvg(s,opts);
  assert.match(svg,/полных 1, неполных 0, пропусков 2/);
  assert.match(svg,/data-coverage="GAP"/);
  assert.match(svg,/data-coverage="MISSING"/);
  assert.equal(segments(svg,'cvd').length,0);
  assert.equal(segments(svg,'deltaVelocity').length,0);
});
test('heatmap is last available L2 snapshot, unavailable data produces explicit label',()=>{
  const h=buildOrderFlowSvg(session(60),{...opts,layer:'heatmap'});
  assert.match(h,/Цена \/ L2 Heatmap/);
  assert.match(h,/снимок последней наблюдавшейся секунды/);
  const s=session(60);s.frames=s.frames.map(f=>({...f,bookCoverage:'INSUFFICIENT_DATA',bookStart:null,bookEnd:null}));
  assert.match(buildOrderFlowSvg(s,{...opts,layer:'heatmap'}),/L2 снимков 0\/1/);
  const empty=buildOrderFlowSvg(null,opts);
  assert.match(empty,/Нет наблюдавшихся цен/);
  assert.match(empty,/Недостаточно данных/);
  assert.doesNotMatch(empty,/NaN|Infinity|undefined/);
});
test('injected symbol/evidence escaped; gives chronological quality and limitations without remote assets',()=>{
  const s=session(30);
  s.symbol='<script>alert(1)</script>';
  const event={event:'BUY_ABSORPTION',status:'OBSERVED',score:85,dataQualityScore:90,timestamp:30000,priceZone:{low:101},evidence:['<img src=x onerror=alert(1)>'],contradictions:['<svg/onload=alert(1)>'],alternativeCauses:['Смена ликвидности'],limitations:['Нет гарантии']};
  const html=buildOrderFlowReport(s,{...opts,events:[event]});
  assert.match(html,/&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html,/&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html,/&lt;svg\/onload=alert\(1\)&gt;/);
  assert.match(html,/Поглощение покупок/);
  assert.match(html,/85\/100/);
  assert.match(html,/90\/100/);
  assert.match(html,/Нет гарантии/);
  assert.doesNotMatch(html,/<script\b|<img\b|<svg\/onload=/i);
});
