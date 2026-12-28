-- Freo Figures — acesso do app Android e situação da sincronização automática.
-- Só cria objetos novos. Requer a migration 007. Pode ser executada mais de uma vez.
begin;

-- Cada celular usa um código próprio; aqui fica apenas o resumo criptográfico dele.
create table if not exists public.mobile_devices (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  name text not null,
  token_hash text not null unique,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz
);

create table if not exists public.auto_sync_status (
  user_id uuid primary key references auth.users(id) on delete cascade,
  orders_ok_at timestamptz,
  finance_ok_at timestamptz,
  finance_tried_at timestamptz,
  last_error text,
  last_error_at timestamptz
);

do $$
declare t text;
begin
  foreach t in array array['mobile_devices','auto_sync_status'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('drop policy if exists %I on public.%I',t||'_owner',t);
    execute format('create policy %I on public.%I for all to authenticated using((select auth.uid())=user_id) with check((select auth.uid())=user_id)',t||'_owner',t);
    execute format('revoke all on public.%I from anon',t);
    execute format('grant select,insert,update,delete on public.%I to authenticated,service_role',t);
  end loop;
end $$;

notify pgrst,'reload schema';
commit;
