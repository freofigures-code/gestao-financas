-- Freo Figures — estoque de peças prontas, fila de produção e chat de IA direto (sem n8n).
-- Só cria objetos novos: não altera nem apaga vendas, custos ou caixa. Pode ser executada mais de uma vez.
begin;

create table if not exists public.stock_settings (
  user_id uuid primary key default auth.uid() references auth.users(id) on delete cascade,
  printers jsonb not null default '[{"name":"K2 Plus","max_cm":35},{"name":"Ender 3 V3 KE","max_cm":24}]'::jsonb,
  day_start integer not null default 8 check(day_start between 0 and 23),
  day_end integer not null default 24 check(day_end between 1 and 24),
  cover_days integer not null default 3 check(cover_days between 1 and 14),
  orders_synced_at timestamptz,
  check(day_end > day_start)
);

-- Prazo e situação de envio de cada pedido da Shopee.
create table if not exists public.shopee_order_status (
  user_id uuid not null references auth.users(id) on delete cascade,
  order_sn text not null,
  status text not null,
  ship_by timestamptz,
  paid_at timestamptz,
  shipped_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key(user_id,order_sn)
);

-- Anúncios diferentes da mesma peça física.
create table if not exists public.stock_links (
  variant_id uuid primary key references public.product_variants(id) on delete cascade,
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  main_variant_id uuid not null references public.product_variants(id) on delete cascade,
  created_at timestamptz not null default now(),
  check(variant_id <> main_variant_id)
);

-- Contagens, produção, perdas e devoluções. As saídas por venda são calculadas pelos pedidos enviados.
create table if not exists public.stock_movements (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  variant_id uuid not null references public.product_variants(id) on delete cascade,
  kind text not null check(kind in ('count','produced','loss','return')),
  quantity integer not null check(quantity between 0 and 9999),
  source text not null default 'manual' check(source in ('manual','chat')),
  created_at timestamptz not null default clock_timestamp(),
  check(kind='count' or quantity>0)
);
create index if not exists stock_movements_user_idx on public.stock_movements(user_id,variant_id,created_at);

-- Alterações sugeridas pela IA: só valem depois da confirmação.
create table if not exists public.stock_actions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  status text not null default 'pending' check(status in ('pending','applied','cancelled')),
  summary text not null,
  payload jsonb not null,
  created_at timestamptz not null default now(),
  decided_at timestamptz
);

create table if not exists public.stock_chat_messages (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users(id) on delete cascade,
  role text not null check(role in ('user','assistant')),
  content text not null,
  action_id uuid references public.stock_actions(id) on delete set null,
  created_at timestamptz not null default clock_timestamp()
);
create index if not exists stock_chat_user_idx on public.stock_chat_messages(user_id,created_at desc);

do $$
declare t text;
begin
  foreach t in array array['stock_settings','shopee_order_status','stock_links','stock_movements','stock_actions','stock_chat_messages'] loop
    execute format('alter table public.%I enable row level security',t);
    execute format('drop policy if exists %I on public.%I',t||'_owner',t);
    execute format('create policy %I on public.%I for all to authenticated using((select auth.uid())=user_id) with check((select auth.uid())=user_id)',t||'_owner',t);
    execute format('revoke all on public.%I from anon',t);
    execute format('grant select,insert,update,delete on public.%I to authenticated,service_role',t);
  end loop;
end $$;

-- Registra um lote validando que as peças são do próprio usuário.
create or replace function public.record_stock_movements(p_items jsonb,p_source text default 'manual') returns void
language plpgsql security invoker set search_path=public
as $$
declare v jsonb;
begin
  if auth.uid() is null then raise exception 'Não autorizado'; end if;
  if jsonb_typeof(p_items) is distinct from 'array' or jsonb_array_length(p_items)=0 then raise exception 'Nenhum lançamento informado'; end if;
  for v in select value from jsonb_array_elements(p_items) loop
    if not exists(select 1 from public.product_variants where id=(v->>'variant_id')::uuid and user_id=auth.uid()) then
      raise exception 'Peça não encontrada';
    end if;
    insert into public.stock_movements(user_id,variant_id,kind,quantity,source)
    values(auth.uid(),(v->>'variant_id')::uuid,v->>'kind',(v->>'quantity')::integer,p_source);
  end loop;
end
$$;

create or replace function public.link_stock_pieces(p_variant uuid,p_main uuid) returns void
language plpgsql security invoker set search_path=public
as $$
declare v_main uuid;
begin
  if (select count(*) from public.product_variants where id in (p_variant,p_main) and user_id=auth.uid())<>2 then raise exception 'Peça não encontrada'; end if;
  select coalesce((select main_variant_id from public.stock_links where variant_id=p_main and user_id=auth.uid()),p_main) into v_main;
  if v_main=p_variant then raise exception 'Estas peças já estão unidas'; end if;
  update public.stock_links set main_variant_id=v_main where main_variant_id=p_variant and user_id=auth.uid();
  insert into public.stock_links(user_id,variant_id,main_variant_id) values(auth.uid(),p_variant,v_main)
  on conflict(variant_id) do update set main_variant_id=excluded.main_variant_id;
end
$$;

-- Aplica ou cancela uma sugestão uma única vez, tudo na mesma transação.
create or replace function public.decide_stock_action(p_action uuid,p_apply boolean) returns text
language plpgsql security invoker set search_path=public
as $$
declare v_payload jsonb; v_summary text;
begin
  update public.stock_actions set status=case when p_apply then 'applied' else 'cancelled' end,decided_at=now()
  where id=p_action and user_id=auth.uid() and status='pending'
  returning payload,summary into v_payload,v_summary;
  if not found then raise exception 'Esta sugestão já foi confirmada ou cancelada'; end if;
  if p_apply then
    if v_payload->>'type'='movements' then
      perform public.record_stock_movements(v_payload->'items','chat');
    elsif v_payload->>'type'='link' then
      perform public.link_stock_pieces((v_payload->>'variant_id')::uuid,(v_payload->>'main_variant_id')::uuid);
    else raise exception 'Sugestão inválida';
    end if;
  end if;
  return v_summary;
end
$$;

revoke all on function public.record_stock_movements(jsonb,text) from public,anon;
revoke all on function public.link_stock_pieces(uuid,uuid) from public,anon;
revoke all on function public.decide_stock_action(uuid,boolean) from public,anon;
grant execute on function public.record_stock_movements(jsonb,text) to authenticated;
grant execute on function public.link_stock_pieces(uuid,uuid) to authenticated;
grant execute on function public.decide_stock_action(uuid,boolean) to authenticated;

notify pgrst,'reload schema';
commit;
