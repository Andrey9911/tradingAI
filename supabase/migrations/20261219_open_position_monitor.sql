begin;

create table public.open_positions (
  id uuid primary key default gen_random_uuid(),
  owner_id text not null check (length(owner_id) between 1 and 32),
  account_ref text not null check (length(account_ref) between 1 and 80),
  symbol text not null check (symbol ~ '^[A-Z0-9]+USDT$'),
  position_idx integer not null check (position_idx between 0 and 2),
  side text not null check (side in ('LONG','SHORT')),
  size numeric not null check (size > 0),
  entry_price numeric not null check (entry_price > 0),
  stop_loss numeric check (stop_loss > 0),
  stop_loss_known boolean not null default false,
  take_profit numeric check (take_profit > 0),
  take_profit_known boolean not null default false,
  source_updated_ms bigint not null default 0,
  alert_kind text check (alert_kind in ('ENTRY_WARNING','EARLY_WARNING','WATCH')),
  updated_at timestamptz not null default now(),
  unique(owner_id, account_ref, symbol, position_idx, side)
);

create table public.position_behavior_snapshots (
  owner_id text primary key,
  generated_at timestamptz not null default now(),
  patterns jsonb not null check (jsonb_typeof(patterns) = 'array')
);

alter table public.open_positions enable row level security;
alter table public.position_behavior_snapshots enable row level security;
revoke all on public.open_positions, public.position_behavior_snapshots from public, anon, authenticated;
grant select, insert, update, delete on public.open_positions, public.position_behavior_snapshots to service_role;

-- Only called with a fully paginated, successfully parsed snapshot.
create function public.reconcile_open_positions(p_owner text, p_account text, p_rows jsonb)
returns void language plpgsql security invoker set search_path = '' as $$
begin
  perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtext(p_owner),pg_catalog.hashtext(p_account));
  insert into public.open_positions
    (owner_id,account_ref,symbol,position_idx,side,size,entry_price,stop_loss,stop_loss_known,take_profit,take_profit_known,source_updated_ms)
  select p_owner,p_account,x.symbol,x.position_idx,x.side,x.size,x.entry_price,
         x.stop_loss,x.stop_loss_known,x.take_profit,x.take_profit_known,x.source_updated_ms
  from pg_catalog.jsonb_to_recordset(p_rows) as x(
    symbol text, position_idx integer, side text, size numeric, entry_price numeric,
    stop_loss numeric, stop_loss_known boolean, take_profit numeric, take_profit_known boolean, source_updated_ms bigint)
  on conflict (owner_id,account_ref,symbol,position_idx,side) do update set
    size=excluded.size, entry_price=excluded.entry_price,
    stop_loss=excluded.stop_loss, stop_loss_known=excluded.stop_loss_known,
    take_profit=excluded.take_profit, take_profit_known=excluded.take_profit_known,
    source_updated_ms=excluded.source_updated_ms,updated_at=now()
  where excluded.source_updated_ms >= open_positions.source_updated_ms;
  delete from public.open_positions p
  where p.owner_id=p_owner and p.account_ref=p_account
    and not exists (select 1 from pg_catalog.jsonb_array_elements(p_rows) r
      where r.value->>'symbol'=p.symbol and (r.value->>'position_idx')::integer=p.position_idx and r.value->>'side'=p.side);
end;
$$;
revoke all on function public.reconcile_open_positions(text,text,jsonb) from public, anon, authenticated;
grant execute on function public.reconcile_open_positions(text,text,jsonb) to service_role;

commit;
