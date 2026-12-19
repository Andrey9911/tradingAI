import { positive } from './openPositionRules.mjs';

function protection(known, value) {
  return !known ? 'не проверен' : positive(value) ? value : 'не задан';
}

export function formatOpenPositionSummary(positions, limit=3500) {
  if (!positions.length) return ['Открытых USDT-фьючерсных позиций нет.'];
  const sorted=[...positions].sort((a,b)=>a.symbol.localeCompare(b.symbol) || a.side.localeCompare(b.side));
  const messages=[];
  let text=`Открытые позиции Bybit: ${sorted.length}`;
  for (const p of sorted) {
    const line=`${p.symbol} ${p.side} · вход ${p.entry_price} · SL: ${protection(p.stop_loss_known,p.stop_loss)} · TP: ${protection(p.take_profit_known,p.take_profit)}`;
    if (text.length + line.length + 1 > limit) {
      messages.push(text);
      text='Открытые позиции Bybit (продолжение)';
    }
    text+='\n'+line;
  }
  return [...messages,text];
}

export async function sendOpenPositionSummary({ list, send, onError=()=>{} }) {
  let rows;
  try { rows=await list(); }
  catch (error) {
    onError(error);
    await send('Не удалось прочитать текущие позиции из Supabase. Это не значит, что позиций нет.');
    return false;
  }
  for (const text of formatOpenPositionSummary(rows)) await send(text);
  return true;
}
