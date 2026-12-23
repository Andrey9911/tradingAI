import test from 'node:test';
import assert from 'node:assert/strict';

/** Minimal deterministic DOM/canvas harness; no browser rendering claim. */
test('chart UI renders synthetic data, unknown data, events and synchronized cursor without throwing',async()=>{
  const elements=new Map();
  class El{
    constructor(id){this.id=id;this.value='';this.children=[];this.handlers={};this.width=730;this.height=150;this.textContent='';this.draws=0;this.strokes=[];}
    addEventListener(name,fn){this.handlers[name]=fn;}
    replaceChildren(...children){this.children=children;}
    append(...children){this.children.push(...children);}
    getBoundingClientRect(){return {left:0,width:365};}
    getContext(){
      const self=this;let dash=[],path=[];
      const state={
        setLineDash(v){dash=v;},beginPath(){path=[];},
        moveTo(...p){path.push(['move',...p]);},lineTo(...p){path.push(['line',...p]);},
        arc(...p){path.push(['arc',...p]);},
        stroke(){self.strokes.push({style:state.strokeStyle,dash:[...dash],path:[...path]});}
      };
      return new Proxy(state,{get(o,k){if(k in o)return o[k];return ()=>{self.draws++;};}});
    }
  }
  const element=id=>{if(!elements.has(id))elements.set(id,new El(id));return elements.get(id);};
  const doc=globalThis.document;globalThis.document={getElementById:element,createDocumentFragment:()=>new El('fragment'),createElement:s=>new El(s)};
  try{
    for(const [id,value] of Object.entries({flowWindow:'1',flowSmooth:'1',flowLayer:'footprint',flowZoom:'6',flowTick:'',flowTimeframe:'300'}))element(id).value=value;
    const {initFlowView,renderFlow,flowStatus}=await import('../extension/popup/flowView.mjs');
    initFlowView(async()=>({data:{session:null}}),()=>({symbol:'BTCUSDT'}));
    renderFlow(null);
    const book={asks:[[100,100],[101,5],[102,5]],bids:[[99,100],[98,5],[97,5]]};
    const frames=Array.from({length:6},(_,i)=>({startMs:i*1000,endMs:(i+1)*1000,buy:i<3?10:60,sell:1,delta:i<3?9:59,cvd:0,open:100,high:100,low:100,close:100,priceStart:100,priceEnd:100,trades:2,specialVolume:0,levels:[{price:100,buy:i<3?10:60,sell:1}],bookStart:book,bookEnd:book,bookCoverage:'OBSERVED',quality:'OBSERVED'}));
    const s={frames,status:'OBSERVING',symbol:'BTCUSDT'};
    renderFlow(s);flowStatus({flow:s});assert.match(element('flowStatus').textContent,/OBSERVING/);
    for(const id of ['flowMarket','flowVelocity','flowDelta','flowAcceleration','flowCvd'])assert.ok(element(id).draws>0);
    assert.ok(element('flowEvents').children[0].children.length>0);
    assert.match(element('flowCursor').textContent,/TF 5м/);
    await element('flowEvents').children[0].children[0].handlers.click();
    assert.match(element('flowCursor').textContent,/6\/300с/);
    for(const tf of ['60','900']){
      element('flowTimeframe').value=tf;element('flowTimeframe').handlers.change();
      assert.match(element('flowCursor').textContent,new RegExp('6/'+tf+'с'));
    }
    element('flowMarket').handlers.pointermove({clientX:200});
    assert.match(element('flowCursor').textContent,/Buy\/sell/);
    element('flowLayer').value='heatmap';element('flowLayer').handlers.change();
    // Reproduce two adjacent incomplete five-minute buckets from the screenshot.
    const make=(start,n,rate)=>Array.from({length:n},(_,i)=>({...frames[0],startMs:(start+i)*1000,endMs:(start+i+1)*1000,buy:rate,sell:1,delta:rate-1,cvd:(start+i)*(rate-1)}));
    element('flowTimeframe').value='300';
    element('flowSmooth').value='1';
    for(const id of ['flowVelocity','flowDelta','flowAcceleration','flowCvd'])element(id).strokes=[];
    renderFlow({...s,frames:[...make(270,15,2),...make(285,15,6),...make(300,60,12)]});
    const segments=id=>element(id).strokes.filter(x=>['#86efac','#fda4af','#7dd3fc'].includes(x.style)&&x.path.some(p=>p[0]==='line'));
    for(const id of ['flowVelocity','flowDelta','flowAcceleration','flowCvd']){
      const strokes=segments(id);
      assert.ok(strokes.length>0,id+' missing segment');
      assert.ok(strokes.every(x=>x.dash.length>0),id+' partial segment must be dashed');
      // Partial rate samples sit at observed midpoints rather than full candle centers.
      assert.ok(strokes.every(x=>x.path[1][1]>x.path[0][1]&&x.path[1][1]-x.path[0][1]<330),id+' sample x spacing');
      element(id).strokes=[];
    }
    element('flowMarket').handlers.pointermove({clientX:200});
    assert.match(element('flowCursor').textContent,/оценка/);
    // Reset strokes after pointer redraw and insert real boundary gap.
    for(const id of ['flowVelocity','flowDelta','flowAcceleration','flowCvd'])element(id).strokes=[];
    renderFlow({...s,frames:[...make(270,20,2),...make(310,60,12)]});
    for(const id of ['flowVelocity','flowDelta','flowAcceleration','flowCvd'])assert.deepEqual(segments(id),[],id+' falsely joined gap');
    await element('flowHistory').handlers.click();assert.equal(element('flowStatus').textContent,'Истории нет');
  }finally{globalThis.document=doc;}
});
