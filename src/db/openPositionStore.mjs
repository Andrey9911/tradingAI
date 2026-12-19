import { createClient } from '@supabase/supabase-js';
import { positive } from '../services/openPositionRules.mjs';

export function normalizePosition(raw) {
  const { symbol, positionIdx, side, size, avgPrice, entryPrice, stopLoss, takeProfit, updatedTime } = raw;
  const position_idx = Number(positionIdx ?? 0);
  const direction = side === 'Buy' ? 'LONG' : side === 'Sell' ? 'SHORT' : null;
  if (!/^[A-Z0-9]+USDT$/.test(symbol ?? '') || ![0,1,2].includes(position_idx)
      || !direction || !positive(size) || !positive(avgPrice || entryPrice)) throw new Error('Некорректная позиция Bybit');
  const known = v => positive(v) !== null || /^(?:0+(?:\.0+)?|)$/.test(String(v ?? 'unknown'));
  return {
    symbol, position_idx, side:direction, size:Number(size), entry_price:positive(avgPrice || entryPrice),
    stop_loss:positive(stopLoss), stop_loss_known:known(stopLoss),
    take_profit:positive(takeProfit), take_profit_known:known(takeProfit),
    source_updated_ms:Number.isSafeInteger(Number(updatedTime)) && Number(updatedTime)>0 ? Number(updatedTime) : 0,
  };
}

export function summarizeBehavior(report) {
  return (report?.patterns ?? []).filter(p=>p.evidence_trade_ids?.length).slice(0,6).map(p=>({
    id:String(p.pattern_id).slice(0,80), name:String(p.name).slice(0,140),
    status:String(p.status).slice(0,48), evidenceCount:p.evidence_trade_ids.length,
  }));
}

function unwrap({data,error}) {
  if (error) throw new Error(error.message);
  return data;
}

export function createOpenPositionStore(env = process.env) {
  if (env.POSITION_MONITOR_ENABLED !== 'true') return null;
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY ||
      env.SUPABASE_SERVICE_ROLE_KEY === env.SUPABASE_ANON_KEY) {
    throw new Error('Для мониторинга нужны SUPABASE_URL и серверный ключ SUPABASE_SERVICE_ROLE_KEY');
  }
  const client = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, {
    auth:{persistSession:false,autoRefreshToken:false},
  });
  const scoped = (owner,account) => client.from('open_positions').select('*').eq('owner_id',owner).eq('account_ref',account);
  return {
    async reconcile(owner,account,raw) {
      const rows = raw.map(normalizePosition);
      unwrap(await client.rpc('reconcile_open_positions',{p_owner:owner,p_account:account,p_rows:rows}));
    },
    async upsert(owner,account,raw) {
      const position = normalizePosition(raw);
      unwrap(await client.from('open_positions').upsert({...position,owner_id:owner,account_ref:account,
        updated_at:new Date().toISOString()},{onConflict:'owner_id,account_ref,symbol,position_idx,side'}));
    },
    async remove(owner,account,raw) {
      const position = normalizePosition(raw);
      unwrap(await client.from('open_positions').delete().eq('owner_id',owner).eq('account_ref',account)
        .eq('symbol',position.symbol).eq('position_idx',position.position_idx).eq('side',position.side));
    },
    async setAlert(owner,account,id,kind) {
      unwrap(await client.from('open_positions').update({alert_kind:kind})
        .eq('owner_id',owner).eq('account_ref',account).eq('id',id));
    },
    async list(owner,account) { return unwrap(await scoped(owner,account)) ?? []; },
    async loadBehavior(owner) {
      const row = unwrap(await client.from('position_behavior_snapshots').select('patterns,generated_at')
        .eq('owner_id',owner).maybeSingle());
      if (!row || Date.now()-Date.parse(row.generated_at)>30*86400_000) return null;
      return row.patterns;
    },
    async saveBehavior(owner,report) {
      unwrap(await client.from('position_behavior_snapshots').upsert({
        owner_id:owner,patterns:summarizeBehavior(report),generated_at:new Date().toISOString(),
      }));
    },
  };
}
