import { decodeGraphFragment,roleLabels,edgeLabels,isInference } from './graph-data.mjs';
const $=id=>document.getElementById(id);
const tg=globalThis.Telegram?.WebApp;
tg?.ready?.();
tg?.expand?.();

const graph=decodeGraphFragment(location.hash);
const status=$('graphStatus');
const reset=$('resetBtn');
reset.disabled=!graph;
if(!graph) {
  status.textContent='Граф не передан или недоступен. Открой его кнопкой под отчётом Trading AI.';
} else {
  const {nodes,edges}=graph;
  $('tokenSymbol').textContent=graph.symbol;
  const coverage={SAMPLED:'выборка',PARTIAL:'частичные данные',UNKNOWN:'покрытие неизвестно'}[graph.coverage];
  status.textContent=`${graph.network||'Сеть не указана'} · ${coverage} · показано ${nodes.length}/${graph.totalNodes} узлов и ${edges.length}/${graph.totalEdges} связей.`;
  const name=v=>v.length>13?`${v.slice(0,6)}…${v.slice(-5)}`:v;
  const svg=(tag,attrs={})=>{
    const el=document.createElementNS('http://www.w3.org/2000/svg',tag);
    for(const [k,v] of Object.entries(attrs))el.setAttribute(k,String(v));
    return el;
  };
  const make=(tag,label)=>{const el=document.createElement(tag);el.textContent=label;return el;};
  const canvas=svg('svg',{viewBox:'0 0 760 470',role:'img','aria-label':'Граф on-chain наблюдений'});
  const selected=new Set();
  const centre=nodes.findIndex(row=>row[2].includes('token'));
  const ring=nodes.map((_,i)=>i).filter(i=>i!==centre);
  const coords=nodes.map((_,i)=>{
    if(i===centre||nodes.length===1)return [380,235];
    const j=ring.indexOf(i),alt=ring.length>12&&j%2===1;
    const angle=Math.PI*2*j/ring.length-Math.PI/2;
    return [380+Math.cos(angle)*(alt?194:290),235+Math.sin(angle)*(alt?125:179)];
  });
  const strokes=[];
  const describe=e=>{
    const [a,b,type,source,at,txs,side]=e;
    const kind=edgeLabels[type]+(side==='buy'?' · покупка':side==='sell'?' · продажа':'');
    const date=new Date(at*1000);
    return `${name(nodes[a][0])} → ${name(nodes[b][0])} · ${kind} · ${source||'источник не указан'} · ${date.toLocaleString('ru-RU')} · tx: ${txs.join(', ')}`;
  };
  for(const edge of edges){
    const [a,b,type]=edge,[x1,y1]=coords[a],[x2,y2]=coords[b];
    const line=svg('line',{x1,y1,x2,y2,class:isInference(type)?'graph-edge indirect':'graph-edge'});
    const tip=svg('title');tip.textContent=describe(edge);line.append(tip);canvas.append(line);strokes.push(line);
    $('graphEdges').append(make('li',describe(edge)));
  }
  if(!edges.length)$('graphEdges').append(make('li','В этой выборке нет подтверждённых наблюдений о связях.'));
  function choose(index){
    const [address,pct,roles]=nodes[index];
    $('widgetRole').textContent=roles.map(x=>roleLabels[x]).join(', ');
    $('widgetAddress').textContent=address;
    $('widgetPct').textContent=pct===null?'нет данных':pct.toFixed(2)+'%';
    $('widgetEvidence').replaceChildren(...edges.filter(e=>e[0]===index||e[1]===index).map(e=>make('li',describe(e))));
    $('walletWidget').classList.remove('hidden');
    for(let i=0;i<edges.length;i++)strokes[i].classList.toggle('graph-highlight',edges[i][0]===index||edges[i][1]===index);
    for(const item of selected)item.element.setAttribute('aria-pressed',String(item.index===index));
  }
  nodes.forEach(([address,pct,roles],i)=>{
    const [x,y]=coords[i],g=svg('g',{transform:`translate(${x},${y})`});
    const circle=svg('circle',{r:pct===null?14:Math.min(31,14+pct*.5),class:'graph-node '+roles[0]});
    const label=svg('text',{x:0,y:pct===null?32:Math.min(50,32+pct*.5),'text-anchor':'middle',class:'graph-label'});
    label.textContent=name(address);
    g.append(circle,label);g.addEventListener('click',()=>choose(i));canvas.append(g);
    const button=make('button',name(address)+' · '+roleLabels[roles[0]]);
    button.type='button';button.className='btn';button.setAttribute('aria-pressed','false');
    button.addEventListener('click',()=>choose(i));$('graphNodes').append(button);selected.add({element:button,index:i});
  });
  $('network').append(canvas);
  reset.addEventListener('click',()=>{
    $('walletWidget').classList.add('hidden');
    for(const s of strokes)s.classList.remove('graph-highlight');
    for(const item of selected)item.element.setAttribute('aria-pressed','false');
  });
}
