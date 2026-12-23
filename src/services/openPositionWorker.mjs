import { PositionVerdictError } from './openPositionVerdictAI.mjs';
import { evaluateOpenPosition, positive, positionMarketContext } from './openPositionRules.mjs';

const HOUR = 3_600_000;
const FIVE_MIN = 300_000;
const delay = ms => new Promise(resolve => setTimeout(resolve,ms));
const settled = async (promise,fallback) => Promise.resolve(promise).catch(()=>fallback);
const rows = response => response?.retCode === 0 && Array.isArray(response.result?.list) ? response.result.list : [];
const percent = x => Number.isFinite(x) ? x.toFixed(2)+'%' : 'нет данных';
const level = (known,value) => !known ? 'не проверен' : value ?? 'не задан';

function closedRange(candles, interval, now) {
  const last = candles.filter(c=>c.t+interval<=now && positive(c.h) && positive(c.l)).slice(-20);
  return last.length===20 ? {support:Math.min(...last.map(c=>c.l)),resistance:Math.max(...last.map(c=>c.h))} : null;
}

export function makePositionMarketReader(bybit, now=Date.now) {
  return {
    async quote(symbol) {
      const response = await bybit.client.getTickers({category:'linear',symbol});
      const t = rows(response).find(x=>x.symbol===symbol);
      const ts = positive(response?.time);
      if (!t || !positive(t.markPrice) || !ts) return null;
      return {mark:positive(t.markPrice),at:ts, fundingRate: t.fundingRate && Number.isFinite(Number(t.fundingRate))
        ? Number(t.fundingRate)*100 : null};
    },
    async context(symbol) {
      const [hourly,oi,fourHours,daily] = await Promise.all([
        settled(bybit.getKlines(symbol,'60',24,{category:'linear'}),[]),
        settled(bybit.client.getOpenInterest({category:'linear',symbol,intervalTime:'1h',limit:4}),null),
        settled(bybit.getKlines(symbol,'240',24,{category:'linear'}),[]),
        settled(bybit.getKlines(symbol,'D',24,{category:'linear'}),[]),
      ]);
      const clock=now();
      const hourlyContext=positionMarketContext(hourly,rows(oi),clock);
      return hourlyContext ? {...hourlyContext, fourHours:closedRange(fourHours,4*HOUR,clock),
        daily:closedRange(daily,24*HOUR,clock)} : null;
    },
  };
}

function boundedWork(task, signal) {
  if (signal.aborted) return Promise.reject(signal.reason);
  let onAbort;
  const cancelled = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, {once:true});
  });
  return Promise.race([Promise.resolve().then(task),cancelled])
    .finally(() => signal.removeEventListener('abort',onAbort));
}

export function makePositionAlertWorker({list,sync,quote,context,notify,explain,loadBehavior,setAlert=async()=>{},
  now=Date.now, pause=delay, onError=console.error, active=()=>true,
  reportVerdict, isPositionOpen=()=>true, verdictTimeoutMs=100000}) {
  const seen=new Map();
  const entryVerdicts=new Set();
  const markets=new Map();
  const retryAfter=new Map();
  let lastSyncHour=null;
  let busy=false;
  let analysis=null;
  let stopped=false;
  let controller=null;
  const verdicts=[];
  const current=({position,kind}) => !stopped && active() && seen.get(position.id)===kind && isPositionOpen(position);

  function enqueueVerdict(job) {
    if (!explain || !current(job)) return;
    if (job.kind==='ENTRY_WARNING') {
      if (entryVerdicts.has(job.position.id)) return;
      entryVerdicts.add(job.position.id);
    }
    const index=verdicts.findIndex(x=>x.position.id===job.position.id);
    if (index!==-1) verdicts.splice(index,1);
    if (job.kind==='ENTRY_WARNING') {
      // Run urgent verdicts ahead of softer notes, preserving their arrival order.
      const softer=verdicts.findIndex(x=>x.kind!=='ENTRY_WARNING');
      verdicts.splice(softer===-1 ? verdicts.length : softer,0,job);
    } else if (verdicts.length < 20) verdicts.push(job);
    if (analysis) return;
    analysis=(async () => {
      while (!stopped && active() && verdicts.length) {
        const next=verdicts.shift();
        if (!current(next)) continue;
        const {position,kind,symbol,q,market,adversePct} = next;
        controller=new AbortController();
        const local=controller;
        const run=async () => {
          const timer=setTimeout(()=>local.abort(new Error('position verdict timeout')),verdictTimeoutMs);
          try {
            if (!current(next)) return 'Анализ отменён: состояние позиции изменилось.';
            if (now()-q.at>120000) return 'Вердикт недоступен: котировка устарела. Предупреждение относится к моменту срабатывания.';
            const cached=markets.get(symbol);
            const snapshot=market ?? (cached?.end===Math.floor(now()/HOUR)*HOUR ? cached : null);
            const [m,patterns]=await boundedWork(()=>Promise.all([
              snapshot ?? settled(Promise.resolve().then(()=>context(symbol)),null),
              settled(Promise.resolve().then(()=>loadBehavior?.()),null),
            ]),local.signal);
            if (!current(next)) return 'Анализ отменён: состояние позиции изменилось.';
            const summary=await boundedWork(()=>explain({kind,symbol,
              market:{ ...m, mark:q.mark, markAt:q.at, fundingRate:q.fundingRate },
              position:{side:position.side,entryPrice:position.entry_price, adversePct,
                stopLoss:position.stop_loss,stopLossKnown:position.stop_loss_known,
                takeProfit:position.take_profit,takeProfitKnown:position.take_profit_known},
              behaviorPatterns:patterns}, {signal:local.signal}),local.signal);
            if (!current(next)) return 'Анализ отменён: состояние позиции изменилось.';
            return summary || 'Вердикт недоступен: модель не вернула надёжный ответ. Предупреждение остаётся в силе.';
          } catch (error) {
            if (!current(next)) return 'Анализ отменён: состояние позиции изменилось.';
            if (error instanceof PositionVerdictError) return error.message;
            return 'Вердикт недоступен: не удалось завершить анализ вовремя. Предупреждение остаётся в силе.';
          } finally { clearTimeout(timer); }
        };
        try {
          if (kind==='ENTRY_WARNING' && reportVerdict) await reportVerdict({symbol,side:position.side,run});
          else {
            const summary=await run();
            if (current(next)) await notify('Комментарий к '+symbol+': '+summary);
          }
        } catch(error) { onError(error); }
        finally { controller=null; }
      }
    })().catch(onError).finally(() => { analysis=null; });
  }

  async function run() {
    if (busy || stopped || !active()) return;
    busy=true;
    try {
      const hour=Math.floor(now()/HOUR);
      if (hour!==lastSyncHour) { await sync(); lastSyncHour=hour; }
      const positions=await list();
      const groups=new Map();
      for (const p of positions) {
        const group=groups.get(p.symbol) ?? [];
        group.push(p);
        groups.set(p.symbol,group);
      }
      const ids=new Set(positions.map(p=>p.id));
      for (const p of positions) if (!seen.has(p.id)) seen.set(p.id,p.alert_kind??null);
      for (const id of seen.keys()) if (!ids.has(id)) {
        seen.delete(id);
        entryVerdicts.delete(id);
      }
      for (const symbol of markets.keys()) if (!groups.has(symbol)) { markets.delete(symbol); retryAfter.delete(symbol); }
      for (const [symbol,group] of groups) {
        if (!active()) return;
        try {
          const q=await quote(symbol);
          if (!q) continue;
          // Mark-price warnings do not wait for data collection or the model.
          async function send(position,evaluation,m=null) {
            const {kind,adversePct}=evaluation;
            if (!active() || kind==='NO_DATA') return;
            if (kind==='QUIET') {
              // Hysteresis: an entry alert can only re-arm below 4%.
              if (seen.get(position.id) && (seen.get(position.id)!=='ENTRY_WARNING' || adversePct<4)) {
                await setAlert(position.id,null);
                seen.set(position.id,null);
                entryVerdicts.delete(position.id);
              }
              return;
            }
            if (seen.get(position.id)===kind ||
                (seen.get(position.id)==='ENTRY_WARNING' && adversePct>=4)) {
              // A persisted price warning may predate the AI option. Do not resend the warning.
              if (kind==='ENTRY_WARNING') enqueueVerdict({position,kind,symbol,q,market:m,adversePct});
              return;
            }
            const tag=kind==='WATCH' ? 'Наблюдение' : 'Предупреждение';
            const text=[`${tag}: ${symbol} ${position.side}`,
              `Вход ${position.entry_price} · mark ${q.mark} · против входа ${percent(Math.max(0,adversePct))}`,
              `SL: ${level(position.stop_loss_known,position.stop_loss)} · TP: ${level(position.take_profit_known,position.take_profit)}`,
              ...(kind==='ENTRY_WARNING' ? ['Движение против входа больше 5%.']
                : [`1ч: цена ${percent(m.price1h)} · OI ${percent(m.oi1h)} · объём ${m.relativeVolume.toFixed(2)}×`]),
              ...(kind==='WATCH' ? [`После пробоя ${m.breakout==='UP'?m.resistance:m.support} следи, удержится ли цена за уровнем.`] : []),
            ].join('\n');
            await notify(text);
            seen.set(position.id,kind);
            // Saving the dedupe state must not stop an already delivered alert from getting a verdict.
            enqueueVerdict({position,kind,symbol,q,market:m,adversePct});
            await setAlert(position.id,kind);
          }
          const quick=new Map(group.map(p=>[p.id,evaluateOpenPosition(p,q.mark,q.at,null,now())]));
          for (const p of group) if (quick.get(p.id).kind==='ENTRY_WARNING') await send(p,quick.get(p.id));
          const monitored=group.filter(p=>quick.get(p.id).kind==='QUIET');
          if (!monitored.length) continue;
          // Evaluate a closed hour once; re-use its snapshot across all positions/checks.
          let m=markets.get(symbol);
          const newHour=m && m.end!==hour*HOUR;
          if (newHour || ((!m || m.oi1h==null) && (retryAfter.get(symbol)??0)<=now())) {
            m=await context(symbol);
            markets.set(symbol,m);
            retryAfter.set(symbol,now() + (m?.oi1h==null ? 10*60_000 : HOUR));
          }
          for (const p of monitored) await send(p,evaluateOpenPosition(p,q.mark,q.at,m,now()),m);
        } catch (error) { onError(error); }
        finally { await pause(125); }
      }
    } catch (error) { onError(error); }
    finally { busy=false; }
  }
  return {
    run, intervalMs:FIVE_MIN,
    drainVerdicts: () => analysis ?? Promise.resolve(),
    stop() { stopped=true; verdicts.length=0; controller?.abort(); },
  };
}
