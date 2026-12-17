-- 0072: 監査ログ基盤（人狼NIGHT 0057 と同等水準）＋Google Play課金注文記録
-- 2026-12-17 おぎ指示「ログ取る話、ことば人狼にも」「課金の導線とかとくに」
--
-- 方針（docs/audit-log.md が正本）:
-- - 金額が動く操作は RPC 1トランザクション。残高前後・冪等キー・メタデータを残す
-- - 監査テーブルは追記専用（UPDATE/DELETE トリガー禁止。
--   例外: アカウント削除時の匿名化 null 化、保持期間パージ設定時）
-- - アカウント削除後も金額記録は匿名化して残す（FK cascade を set null へ）
-- - 課金は Google Play 前提。注文IDを冪等キーとし、購入→検証→付与→記録を原子化
-- - 既存RPCは書き換えず、台帳トリガーで残高前後を自動補完する
--   （共有関数 handle_new_user 等の再定義による副作用脱落を避ける）

-- ---------- 1. coin_ledger 拡張 ----------
alter table public.coin_ledger
  add column if not exists balance_free_before integer,
  add column if not exists balance_free_after integer,
  add column if not exists balance_paid_before integer,
  add column if not exists balance_paid_after integer,
  add column if not exists idempotency_key text,
  add column if not exists metadata jsonb not null default '{}'::jsonb;

create unique index if not exists coin_ledger_idempotency_uidx
  on public.coin_ledger (idempotency_key)
  where idempotency_key is not null;

-- 理由の拡張（課金返金・ガチャ・運営付与・補填）
alter table public.coin_ledger drop constraint if exists coin_ledger_reason_check;
alter table public.coin_ledger
  add constraint coin_ledger_reason_check
  check (reason = any (array[
    'welcome', 'daily_login', 'starter_login', 'purchase',
    'gift_sent', 'private_room', 'icon_purchase', 'refund',
    'purchase_refund', 'gacha', 'admin_grant', 'compensation'
  ]));

-- アカウント削除で金額記録が消えないよう匿名化保持へ
alter table public.coin_ledger alter column user_id drop not null;
alter table public.coin_ledger drop constraint if exists coin_ledger_user_id_fkey;
alter table public.coin_ledger
  add constraint coin_ledger_user_id_fkey
  foreign key (user_id) references auth.users (id) on delete set null;

-- 残高前後の自動補完: 既存RPCは財布更新→台帳INSERTの順のため、
-- INSERT時点の財布が「後」、後-delta が「前」になる
create or replace function public.kl__ledger_fill_balances()
returns trigger language plpgsql security definer set search_path = public
as $$
declare w public.coin_wallets%rowtype;
begin
  if new.balance_free_after is null and new.user_id is not null then
    select * into w from public.coin_wallets where user_id = new.user_id;
    if found then
      new.balance_free_after := w.free_balance;
      new.balance_paid_after := w.paid_balance;
      new.balance_free_before := w.free_balance - new.delta_free;
      new.balance_paid_before := w.paid_balance - new.delta_paid;
    end if;
  end if;
  return new;
end $$;

drop trigger if exists coin_ledger_fill_balances on public.coin_ledger;
create trigger coin_ledger_fill_balances
  before insert on public.coin_ledger
  for each row execute function public.kl__ledger_fill_balances();

-- ---------- 2. gift_history 拡張 ----------
alter table public.gift_history
  add column if not exists quantity integer not null default 1 check (quantity > 0),
  add column if not exists unit_price integer,
  add column if not exists via text not null default 'dm'
    check (via in ('dm', 'room', 'group')),
  add column if not exists room_id uuid,
  add column if not exists idempotency_key text,
  add column if not exists status text not null default 'completed'
    check (status in ('completed', 'refunded')),
  add column if not exists popularity_delta integer;

update public.gift_history
   set unit_price = price, popularity_delta = price
 where unit_price is null;

create unique index if not exists gift_history_idempotency_uidx
  on public.gift_history (idempotency_key)
  where idempotency_key is not null;

alter table public.gift_history alter column sender_id drop not null;
alter table public.gift_history alter column receiver_id drop not null;
alter table public.gift_history drop constraint if exists gift_history_sender_id_fkey;
alter table public.gift_history drop constraint if exists gift_history_receiver_id_fkey;
alter table public.gift_history
  add constraint gift_history_sender_id_fkey
    foreign key (sender_id) references auth.users (id) on delete set null,
  add constraint gift_history_receiver_id_fkey
    foreign key (receiver_id) references auth.users (id) on delete set null;
alter table public.gift_history drop constraint if exists gift_history_no_self;
alter table public.gift_history
  add constraint gift_history_no_self
  check (sender_id is null or receiver_id is null or sender_id <> receiver_id);

-- ---------- 3. audit_events / room_events ----------
create table if not exists public.audit_events (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid references auth.users (id) on delete set null,
  action text not null,
  target_user_id uuid references auth.users (id) on delete set null,
  target_kind text,
  target_id uuid,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists audit_events_actor_idx
  on public.audit_events (actor_id, created_at desc);
create index if not exists audit_events_action_idx
  on public.audit_events (action, created_at desc);
-- ログイン日次1件（JST日付を metadata.date に入れる）
create unique index if not exists audit_events_login_daily_uidx
  on public.audit_events (actor_id, (metadata ->> 'date'))
  where action = 'login_daily';

create table if not exists public.room_events (
  id uuid primary key default gen_random_uuid(),
  room_id uuid not null,
  event text not null check (event in (
    'room_created', 'room_closed', 'player_joined', 'player_left',
    'host_changed', 'match_started', 'match_finished')),
  actor_id uuid references auth.users (id) on delete set null,
  target_user_id uuid references auth.users (id) on delete set null,
  reason text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists room_events_room_idx
  on public.room_events (room_id, created_at);
create index if not exists room_events_actor_idx
  on public.room_events (actor_id, created_at desc);

-- ---------- 4. Google Play 注文記録（課金実装前に用意） ----------
create table if not exists public.coin_orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users (id) on delete set null,
  store text not null default 'google_play' check (store in ('google_play')),
  store_order_id text not null unique,          -- Play注文ID＝冪等キー
  product_id text not null,                     -- Play商品ID
  coins_granted integer not null check (coins_granted > 0),
  amount_minor integer not null check (amount_minor >= 0), -- 最小通貨単位（円なら円）
  currency text not null default 'JPY',
  purchase_token_hash text not null,            -- 購入トークン原文は保存しない
  verification jsonb not null default '{}'::jsonb, -- レシート検証結果（状態・検証時刻・応答要約）
  status text not null default 'granted' check (status in (
    'pending', 'granted', 'refunded', 'chargeback',
    'refunded_unrecovered', 'rejected')),
  ledger_id uuid references public.coin_ledger (id) on delete set null,
  refund_ledger_id uuid references public.coin_ledger (id) on delete set null,
  recovered_coins integer not null default 0,
  unrecovered_coins integer not null default 0,
  purchased_at timestamptz,
  refunded_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists coin_orders_user_idx
  on public.coin_orders (user_id, created_at desc);

-- 注文状態遷移の追記専用履歴（購入/検証/付与/返金/チャージバック）
create table if not exists public.coin_order_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.coin_orders (id) on delete cascade,
  event text not null check (event in (
    'received', 'verified', 'granted', 'rejected',
    'refund_received', 'coins_recovered', 'chargeback_received')),
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists coin_order_events_order_idx
  on public.coin_order_events (order_id, created_at);

-- ---------- 5. ガチャ記録（未実装・テーブル準備） ----------
create table if not exists public.gacha_draws (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users (id) on delete set null,
  banner_key text not null,
  banner_version integer not null,
  probability_version integer not null,
  draw_count integer not null check (draw_count > 0),
  cost integer not null check (cost >= 0),
  spent_free integer not null default 0,
  spent_paid integer not null default 0,
  balance_free_before integer, balance_free_after integer,
  balance_paid_before integer, balance_paid_after integer,
  idempotency_key text not null unique,
  rng_proof text,
  results jsonb not null default '[]'::jsonb,
  duplicate_conversion jsonb not null default '{}'::jsonb,
  status text not null default 'completed'
    check (status in ('completed', 'refunded')),
  ledger_id uuid references public.coin_ledger (id) on delete set null,
  created_at timestamptz not null default now()
);

-- ---------- 6. 追記専用ガード ----------
create or replace function public.kl__append_only_guard()
returns trigger language plpgsql set search_path = public
as $$
begin
  if current_setting('kl.allow_audit_purge', true) = 'on' then
    return coalesce(new, old);
  end if;
  -- アカウント削除時の匿名化（user系FKのnull化のみ）は許可
  if tg_op = 'UPDATE' then
    if tg_table_name = 'coin_ledger'
       and new.user_id is null and old.user_id is not null
       and (to_jsonb(new) - 'user_id') = (to_jsonb(old) - 'user_id') then
      return new;
    end if;
    if tg_table_name = 'gift_history'
       and (to_jsonb(new) - 'sender_id' - 'receiver_id')
         = (to_jsonb(old) - 'sender_id' - 'receiver_id') then
      return new;
    end if;
    if tg_table_name in ('audit_events', 'room_events', 'gacha_draws', 'coin_orders')
       and (to_jsonb(new) - 'actor_id' - 'target_user_id' - 'user_id')
         = (to_jsonb(old) - 'actor_id' - 'target_user_id' - 'user_id') then
      return new;
    end if;
  end if;
  raise exception 'APPEND_ONLY: % は追記専用です', tg_table_name using errcode = 'P0001';
end $$;

do $$
declare t text;
begin
  foreach t in array array['coin_ledger','gift_history','audit_events',
                           'room_events','gacha_draws','coin_order_events']
  loop
    execute format('drop trigger if exists %I_append_only on public.%I', t, t);
    execute format(
      'create trigger %I_append_only before update or delete on public.%I
         for each row execute function public.kl__append_only_guard()', t, t);
  end loop;
end $$;
-- coin_orders は状態遷移でUPDATEするため追記専用にしない（遷移は order_events に残す）

-- ---------- 7. RLS（service_roleのみ。注文は本人のSELECT可） ----------
alter table public.audit_events enable row level security;
alter table public.room_events enable row level security;
alter table public.coin_orders enable row level security;
alter table public.coin_order_events enable row level security;
alter table public.gacha_draws enable row level security;
revoke all on table public.audit_events, public.room_events,
  public.coin_orders, public.coin_order_events, public.gacha_draws
  from anon, authenticated;
drop policy if exists "coin_orders: read own only" on public.coin_orders;
create policy "coin_orders: read own only"
  on public.coin_orders for select to authenticated
  using (user_id = (select auth.uid()));
grant select on table public.coin_orders to authenticated;
drop policy if exists "gacha_draws: read own only" on public.gacha_draws;
create policy "gacha_draws: read own only"
  on public.gacha_draws for select to authenticated
  using (user_id = (select auth.uid()));
grant select on table public.gacha_draws to authenticated;

-- ---------- 8. 原子RPC（service_role専用） ----------
-- 汎用コイン取引: 残高更新＋台帳を1Tx。冪等キー再送は既存結果を返す
create or replace function public.kl_apply_coin_transaction(
  p_user uuid, p_delta_free integer, p_delta_paid integer,
  p_reason text, p_ref_id uuid default null,
  p_idempotency_key text default null, p_metadata jsonb default '{}'::jsonb)
returns uuid language plpgsql security definer set search_path = public
as $$
declare w public.coin_wallets%rowtype; v_id uuid;
begin
  if p_idempotency_key is not null then
    select id into v_id from public.coin_ledger
     where idempotency_key = p_idempotency_key;
    if found then return v_id; end if;
  end if;
  select * into w from public.coin_wallets where user_id = p_user for update;
  if not found then raise exception 'USER_NOT_FOUND' using errcode = 'P0001'; end if;
  if w.free_balance + p_delta_free < 0 or w.paid_balance + p_delta_paid < 0 then
    raise exception 'INSUFFICIENT_COINS' using errcode = 'P0001';
  end if;
  update public.coin_wallets
     set free_balance = free_balance + p_delta_free,
         paid_balance = paid_balance + p_delta_paid
   where user_id = p_user;
  insert into public.coin_ledger
    (user_id, delta_free, delta_paid, reason, ref_id, idempotency_key, metadata,
     balance_free_before, balance_free_after, balance_paid_before, balance_paid_after)
  values (p_user, p_delta_free, p_delta_paid, p_reason, p_ref_id,
          p_idempotency_key, coalesce(p_metadata, '{}'::jsonb),
          w.free_balance, w.free_balance + p_delta_free,
          w.paid_balance, w.paid_balance + p_delta_paid)
  returning id into v_id;
  return v_id;
end $$;

-- Play購入の記録＋付与（検証済みレシート前提。検証はEdge Function側で
-- Google Play Developer API を叩き、結果を p_verification に渡す）
create or replace function public.kl_record_play_purchase(
  p_user uuid, p_store_order_id text, p_product_id text,
  p_coins integer, p_amount_minor integer, p_currency text,
  p_purchase_token_hash text, p_verification jsonb,
  p_purchased_at timestamptz default null)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare o public.coin_orders%rowtype; v_ledger uuid;
begin
  select * into o from public.coin_orders where store_order_id = p_store_order_id;
  if found then
    return jsonb_build_object('orderId', o.id, 'status', o.status, 'duplicate', true);
  end if;
  insert into public.coin_orders
    (user_id, store_order_id, product_id, coins_granted, amount_minor, currency,
     purchase_token_hash, verification, status, purchased_at)
  values (p_user, p_store_order_id, p_product_id, p_coins, p_amount_minor,
          p_currency, p_purchase_token_hash, coalesce(p_verification, '{}'::jsonb),
          'pending', p_purchased_at)
  returning * into o;
  insert into public.coin_order_events (order_id, event, detail)
  values (o.id, 'received', jsonb_build_object('productId', p_product_id)),
         (o.id, 'verified', coalesce(p_verification, '{}'::jsonb));
  v_ledger := public.kl_apply_coin_transaction(
    p_user, 0, p_coins, 'purchase', o.id,
    'play:' || p_store_order_id,
    jsonb_build_object('store', 'google_play', 'productId', p_product_id,
                       'amountMinor', p_amount_minor, 'currency', p_currency));
  update public.coin_orders
     set status = 'granted', ledger_id = v_ledger, updated_at = now()
   where id = o.id;
  insert into public.coin_order_events (order_id, event, detail)
  values (o.id, 'granted', jsonb_build_object('coins', p_coins, 'ledgerId', v_ledger));
  insert into public.audit_events (actor_id, action, target_kind, target_id, metadata)
  values (p_user, 'purchase_granted', 'coin_order', o.id,
          jsonb_build_object('productId', p_product_id, 'coins', p_coins));
  return jsonb_build_object('orderId', o.id, 'status', 'granted', 'duplicate', false);
end $$;

-- 返金/チャージバック: コイン回収方針
-- 有料残高→無料残高の順に、付与分まで回収。既に消費済みで回収できない分は
-- unrecovered_coins に記録し status='refunded_unrecovered'（負債として残す。
-- 将来付与からの相殺・利用制限は運営判断。ギフト受信者の人気度は巻き戻さない）
create or replace function public.kl_record_play_refund(
  p_store_order_id text, p_kind text default 'refund',
  p_detail jsonb default '{}'::jsonb)
returns jsonb language plpgsql security definer set search_path = public
as $$
declare o public.coin_orders%rowtype; w public.coin_wallets%rowtype;
        v_recover integer; v_from_paid integer; v_from_free integer; v_ledger uuid;
begin
  if p_kind not in ('refund', 'chargeback') then
    raise exception 'BAD_KIND' using errcode = 'P0001';
  end if;
  select * into o from public.coin_orders
   where store_order_id = p_store_order_id for update;
  if not found then raise exception 'ORDER_NOT_FOUND' using errcode = 'P0001'; end if;
  if o.status in ('refunded', 'chargeback', 'refunded_unrecovered') then
    return jsonb_build_object('orderId', o.id, 'status', o.status, 'duplicate', true);
  end if;
  insert into public.coin_order_events (order_id, event, detail)
  values (o.id, case when p_kind = 'refund' then 'refund_received'
                     else 'chargeback_received' end,
          coalesce(p_detail, '{}'::jsonb));
  v_recover := 0; v_from_paid := 0; v_from_free := 0;
  if o.user_id is not null then
    select * into w from public.coin_wallets where user_id = o.user_id for update;
    if found then
      v_from_paid := least(w.paid_balance, o.coins_granted);
      v_from_free := least(w.free_balance, o.coins_granted - v_from_paid);
      v_recover := v_from_paid + v_from_free;
    end if;
  end if;
  if v_recover > 0 then
    v_ledger := public.kl_apply_coin_transaction(
      o.user_id, -v_from_free, -v_from_paid, 'purchase_refund', o.id,
      'play-refund:' || p_store_order_id,
      jsonb_build_object('kind', p_kind, 'orderId', o.id));
  end if;
  update public.coin_orders
     set status = case when v_recover >= o.coins_granted
                       then (case when p_kind = 'refund' then 'refunded'
                                  else 'chargeback' end)
                       else 'refunded_unrecovered' end,
         recovered_coins = v_recover,
         unrecovered_coins = o.coins_granted - v_recover,
         refund_ledger_id = v_ledger, refunded_at = now(), updated_at = now()
   where id = o.id returning * into o;
  insert into public.coin_order_events (order_id, event, detail)
  values (o.id, 'coins_recovered',
          jsonb_build_object('recovered', v_recover,
                             'unrecovered', o.unrecovered_coins));
  insert into public.audit_events (actor_id, action, target_kind, target_id, metadata)
  values (o.user_id, 'purchase_' || p_kind, 'coin_order', o.id,
          jsonb_build_object('recovered', v_recover,
                             'unrecovered', o.unrecovered_coins));
  return jsonb_build_object('orderId', o.id, 'status', o.status,
                            'recovered', v_recover,
                            'unrecovered', o.unrecovered_coins);
end $$;

create or replace function public.kl_audit_log(
  p_actor uuid, p_action text, p_target_user uuid default null,
  p_target_kind text default null, p_target_id uuid default null,
  p_metadata jsonb default '{}'::jsonb)
returns uuid language plpgsql security definer set search_path = public
as $$
declare v_id uuid;
begin
  insert into public.audit_events
    (actor_id, action, target_user_id, target_kind, target_id, metadata)
  values (p_actor, p_action, p_target_user, p_target_kind, p_target_id,
          coalesce(p_metadata, '{}'::jsonb))
  returning id into v_id;
  return v_id;
end $$;

revoke all on function public.kl_apply_coin_transaction(uuid, integer, integer, text, uuid, text, jsonb)
  from public, anon, authenticated;
revoke all on function public.kl_record_play_purchase(uuid, text, text, integer, integer, text, text, jsonb, timestamptz)
  from public, anon, authenticated;
revoke all on function public.kl_record_play_refund(text, text, jsonb)
  from public, anon, authenticated;
revoke all on function public.kl_audit_log(uuid, text, uuid, text, uuid, jsonb)
  from public, anon, authenticated;

-- ---------- 9. 部屋イベント（トリガーで自動記録） ----------
-- アカウント削除のcascade中はactorが消えかけているため、存在しないactorはnull化
create or replace function public.kl__actor_or_null(p uuid)
returns uuid language sql stable security definer set search_path = public
as $$ select case when exists (select 1 from auth.users where id = p)
                  then p else null end $$;

create or replace function public.kl__room_event_trigger()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if tg_table_name = 'rooms' then
    if tg_op = 'INSERT' then
      insert into public.room_events (room_id, event, actor_id, metadata)
      values (new.id, 'room_created', public.kl__actor_or_null(new.host_id),
              jsonb_build_object('isPrivate', new.is_private,
                                 'capacity', new.capacity));
    elsif tg_op = 'UPDATE' then
      if new.host_id is distinct from old.host_id then
        insert into public.room_events (room_id, event, actor_id, target_user_id)
        values (new.id, 'host_changed', public.kl__actor_or_null(old.host_id), public.kl__actor_or_null(new.host_id));
      end if;
      if new.status = 'closed' and old.status <> 'closed' then
        insert into public.room_events (room_id, event, actor_id)
        values (new.id, 'room_closed', public.kl__actor_or_null(new.host_id));
      end if;
      if new.status = 'playing' and old.status <> 'playing' then
        insert into public.room_events (room_id, event, actor_id)
        values (new.id, 'match_started', public.kl__actor_or_null(new.host_id));
      end if;
    elsif tg_op = 'DELETE' then
      insert into public.room_events (room_id, event, actor_id, reason)
      values (old.id, 'room_closed', public.kl__actor_or_null(old.host_id), 'deleted');
    end if;
  elsif tg_table_name = 'room_members' then
    if tg_op = 'INSERT' then
      insert into public.room_events (room_id, event, actor_id)
      values (new.room_id, 'player_joined', public.kl__actor_or_null(new.user_id));
    elsif tg_op = 'DELETE' then
      -- キック/自主退出の区別は、呼び出し側が
      -- set local kl.leave_reason = 'kick' 等を設定した場合のみ残る
      insert into public.room_events (room_id, event, actor_id, reason)
      values (old.room_id, 'player_left', public.kl__actor_or_null(old.user_id),
              nullif(current_setting('kl.leave_reason', true), ''));
    end if;
  end if;
  return coalesce(new, old);
end $$;

drop trigger if exists rooms_audit_event on public.rooms;
create trigger rooms_audit_event
  after insert or update or delete on public.rooms
  for each row execute function public.kl__room_event_trigger();
drop trigger if exists room_members_audit_event on public.room_members;
create trigger room_members_audit_event
  after insert or delete on public.room_members
  for each row execute function public.kl__room_event_trigger();

-- 試合終了（ww_results 初回INSERTで1件）
create or replace function public.kl__match_finished_trigger()
returns trigger language plpgsql security definer set search_path = public
as $$
declare v_room uuid;
begin
  if not exists (select 1 from public.ww_results
                  where game_id = new.game_id and id <> new.id) then
    select room_id into v_room from public.ww_games where id = new.game_id;
    insert into public.room_events (room_id, event, metadata)
    values (v_room, 'match_finished',
            jsonb_build_object('gameId', new.game_id, 'winner', new.winner));
  end if;
  return new;
end $$;
drop trigger if exists ww_results_audit_event on public.ww_results;
create trigger ww_results_audit_event
  after insert on public.ww_results
  for each row execute function public.kl__match_finished_trigger();

-- ---------- 10. ログイン日次記録（last_seen_at 更新フック） ----------
create or replace function public.kl__login_daily_trigger()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if new.last_seen_at is not null
     and (old.last_seen_at is null
          or (old.last_seen_at at time zone 'Asia/Tokyo')::date
             < (new.last_seen_at at time zone 'Asia/Tokyo')::date) then
    insert into public.audit_events (actor_id, action, metadata)
    values (new.id, 'login_daily',
            jsonb_build_object('date',
              ((new.last_seen_at at time zone 'Asia/Tokyo')::date)::text))
    on conflict do nothing;
  end if;
  return new;
end $$;
drop trigger if exists profiles_login_daily on public.profiles;
create trigger profiles_login_daily
  after update of last_seen_at on public.profiles
  for each row execute function public.kl__login_daily_trigger();

-- ---------- 11. アイコン所有に付与経路の詳細 ----------
alter table public.user_icons
  add column if not exists granted_by uuid references auth.users (id) on delete set null,
  add column if not exists price_paid integer;
