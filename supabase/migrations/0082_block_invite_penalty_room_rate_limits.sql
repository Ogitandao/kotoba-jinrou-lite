-- セキュリティ修正バッチ5（G12〜G16、G26/G28/G29/G30 同根を含む）
--
-- G12 ブロック伝播:
--   - グループ／ルーム／ゲームのメッセージは、ブロック関係の相手には
--     サーバー側ビューで相互に表示しない（既存グループ・既存同席でも効く）。
--   - グループ作成・追加は、追加者対候補だけでなく全メンバー間の
--     ブロック関係を確認し、強制同席を作れない。
--   - ルーム入室は、既存メンバーとブロック関係なら拒否。既存同席のまま
--     ブロックした場合は開始を拒否する（ホストがメンバーを整理する）。
--   - DM／ギフト／フレンド申請・応答／招待／ブロック作成はペア単位
--     advisory lock で直列化し、ブロック作成との競合で素通りしない。
-- G13 キック・招待:
--   - キックを ww_room_bans に記録し、公開・非公開を問わず再入室不可。
--     解除はホストが改めて招待したときだけ（仕様判断：安全側）。
--   - 非公開ルームの招待は24時間で失効し、招待者が退室しても失効する。
-- G14 ペナルティ:
--   - 開始時に全メンバーの penalty_until を確認（既存席からの素通り防止）。
--   - 開始時に全員の heartbeat を更新し、古い heartbeat での即・放置罰を防ぐ。
-- G15 ルーム占有（上限値の根拠は各所コメント）:
--   - 同時所属（closed 以外）3ルームまで、公開ルームの同時ホスト2つまで、
--     作成10回/時、ロビー一覧は100件まで。
-- G16 流量制限（kl_rate_events＋kl__rate_limit）:
--   - DM20通/分、グループ・ルーム・ゲーム各30通/分、招待20回/時、
--     ギフト20回/分、フレンド申請30回/日＋拒否後7日クールダウン、
--     グループ作成20回/日・追加60回/時、入室60回/時、
--     会話クリア60回/時＋キー検証（UUID形式）＋500行上限、
--     メンバーID配列は50件超をループ前に拒否。
--   - DM Push は同一送信者→同一受信者の text が60秒以内に続いたら
--     2通目以降を集約（送らない）。招待・システム通知は従来どおり送る。
-- 同根: G26（入室のルーム行ロック）、G28（グループ追加の行ロック＋
--   改名の年齢確認ガード）、G29（申請応答の消費確認＋ブロック再確認）、
--   G30（ギフト受信者の年齢確認）。
--
-- 共有関数の再定義は現行定義の責務を全て引き継いだうえで上記を足す。
-- 新規内部関数は EXECUTE を全剥奪し、公開RPCの権限は既存のまま変えない。

-- ---------------------------------------------------------------------------
-- 1. 新規テーブル（レート記録・キック記録）
-- ---------------------------------------------------------------------------
create table if not exists public.kl_rate_events (
  id bigint generated always as identity primary key,
  user_id uuid not null references public.profiles (id) on delete cascade,
  bucket text not null,
  created_at timestamptz not null default now()
);
create index if not exists kl_rate_events_user_bucket_time_idx
  on public.kl_rate_events (user_id, bucket, created_at desc);
alter table public.kl_rate_events enable row level security;
revoke all on public.kl_rate_events from public, anon, authenticated;

create table if not exists public.ww_room_bans (
  room_id uuid not null references public.rooms (id) on delete cascade,
  user_id uuid not null references public.profiles (id) on delete cascade,
  kicked_by uuid references public.profiles (id) on delete set null,
  created_at timestamptz not null default now(),
  primary key (room_id, user_id)
);
alter table public.ww_room_bans enable row level security;
revoke all on public.ww_room_bans from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. 内部ヘルパー（ペアロック・レート制限）
-- ---------------------------------------------------------------------------
create or replace function public.kl__lock_pair(p_a uuid, p_b uuid)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  perform pg_advisory_xact_lock(
    hashtext('kl_pair:' || least(p_a, p_b)::text || ':' || greatest(p_a, p_b)::text));
end;
$$;

create or replace function public.kl__rate_limit(
  p_user uuid, p_bucket text, p_max integer, p_window interval)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  n integer;
begin
  perform pg_advisory_xact_lock(
    hashtext('kl_rate:' || p_user::text || ':' || p_bucket));
  delete from public.kl_rate_events
   where user_id = p_user and bucket = p_bucket
     and created_at < now() - interval '8 days';
  select count(*) into n
    from public.kl_rate_events
   where user_id = p_user and bucket = p_bucket
     and created_at > now() - p_window;
  if n >= p_max then
    raise exception 'RATE_LIMITED: 操作が多すぎます。少し待ってからお試しください'
      using errcode = 'P0001';
  end if;
  insert into public.kl_rate_events (user_id, bucket) values (p_user, p_bucket);
end;
$$;

create or replace function public.kl__rate_record(p_user uuid, p_bucket text)
returns void
language plpgsql security definer set search_path = public
as $$
begin
  delete from public.kl_rate_events
   where user_id = p_user and bucket = p_bucket
     and created_at < now() - interval '8 days';
  insert into public.kl_rate_events (user_id, bucket) values (p_user, p_bucket);
end;
$$;

revoke all on function public.kl__lock_pair(uuid, uuid) from public, anon, authenticated;
revoke all on function public.kl__rate_limit(uuid, text, integer, interval) from public, anon, authenticated;
revoke all on function public.kl__rate_record(uuid, text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 3. メッセージビューにブロック相互非表示を追加（G12）
--    ビュー所有者権限で blocks を直接参照する（kl_blocked_either の
--    EXECUTE を authenticated へ戻すと所属オラクルになるため使わない）。
-- ---------------------------------------------------------------------------
create or replace view public.kl_group_messages_v as
select
  m.id, m.group_id, m.sender_id, m.kind,
  case when m.hidden_at is not null and m.sender_id is distinct from auth.uid()
       then '（運営により非表示）' else m.body end as body,
  m.hidden_at, m.created_at
from public.kl_group_messages m
where public.kl__is_group_member(m.group_id, auth.uid())
  and (m.sender_id is null or m.sender_id = auth.uid()
       or not exists (
         select 1 from public.blocks b
          where (b.blocker_id = auth.uid() and b.blocked_id = m.sender_id)
             or (b.blocker_id = m.sender_id and b.blocked_id = auth.uid())));

create or replace view public.ww_room_messages_v as
select
  m.id, m.room_id, m.sender_id, m.kind,
  case when m.hidden_at is not null and m.sender_id is distinct from auth.uid()
       then '（運営により非表示）' else m.body end as body,
  m.created_at, m.hidden_at
from public.ww_room_messages m
where public.kl_is_room_member(m.room_id)
  and (m.sender_id is null or m.sender_id = auth.uid()
       or not exists (
         select 1 from public.blocks b
          where (b.blocker_id = auth.uid() and b.blocked_id = m.sender_id)
             or (b.blocker_id = m.sender_id and b.blocked_id = auth.uid())));

create or replace view public.ww_messages_v as
select
  m.id, m.game_id, m.sender_id,
  case when m.hidden_at is not null and m.sender_id is distinct from auth.uid()
       then '（運営により非表示）' else m.body end as body,
  m.created_at, m.kind, m.hidden_at
from public.ww_messages m
where exists (
  select 1 from public.ww_games g
  where g.id = m.game_id and public.kl_is_room_member(g.room_id)
)
  and (m.sender_id is null or m.sender_id = auth.uid()
       or not exists (
         select 1 from public.blocks b
          where (b.blocker_id = auth.uid() and b.blocked_id = m.sender_id)
             or (b.blocker_id = m.sender_id and b.blocked_id = auth.uid())));

revoke all on public.kl_group_messages_v from public, anon;
revoke all on public.ww_room_messages_v from public, anon;
revoke all on public.ww_messages_v from public, anon;
grant select on public.kl_group_messages_v to authenticated;
grant select on public.ww_room_messages_v to authenticated;
grant select on public.ww_messages_v to authenticated;

-- ---------------------------------------------------------------------------
-- 4. ブロック／解除（ペアロック＋流量。既存責務：フレンド・申請の解消）
-- ---------------------------------------------------------------------------
create or replace function public.kl_block_user(p_other uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
  pair uuid[] := public.kl_pair(me, p_other);
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  if p_other = me then
    raise exception 'SELF_ACTION: 自分はブロックできません' using errcode = 'P0001';
  end if;
  perform public.kl_require_user(p_other);
  perform public.kl__lock_pair(me, p_other);
  perform public.kl__rate_limit(me, 'block', 120, interval '1 hour');
  delete from public.friendships where user_a = pair[1] and user_b = pair[2];
  delete from public.friend_requests
   where (from_id = me and to_id = p_other)
      or (from_id = p_other and to_id = me);
  insert into public.blocks (blocker_id, blocked_id) values (me, p_other)
  on conflict do nothing;
end;
$$;

create or replace function public.kl_unblock_user(p_other uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  perform public.kl__lock_pair(me, p_other);
  perform public.kl__rate_limit(me, 'block', 120, interval '1 hour');
  delete from public.blocks where blocker_id = me and blocked_id = p_other;
end;
$$;

-- ---------------------------------------------------------------------------
-- 5. グループ作成・追加・投稿・改名
--    作成・追加は全メンバー間のブロックを確認（強制同席防止）。
--    配列は50件超をループ前に拒否（巨大配列のDB負荷防止）。
-- ---------------------------------------------------------------------------
create or replace function public.kl_create_group(p_name text, p_member_ids uuid[])
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
  ids uuid[] := '{}';
  candidate uuid;
  g public.kl_groups%rowtype;
  v_name text := trim(coalesce(p_name, ''));
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  perform public.kl__require_birthdate();
  if coalesce(array_length(p_member_ids, 1), 0) > 50 then
    raise exception 'ARRAY_TOO_LARGE: メンバー指定が多すぎます' using errcode = 'P0001';
  end if;
  -- 重複と自分自身を除く（入力順は保つ）
  foreach candidate in array coalesce(p_member_ids, '{}')
  loop
    if candidate <> me and not (candidate = any (ids)) then
      ids := ids || candidate;
    end if;
  end loop;
  if coalesce(array_length(ids, 1), 0) = 0 then
    raise exception 'GROUP_NO_MEMBERS: メンバーを1人以上選んでください' using errcode = 'P0001';
  end if;
  if array_length(ids, 1) + 1 > 50 then
    raise exception 'GROUP_FULL: グループは50人までです' using errcode = 'P0001';
  end if;
  foreach candidate in array ids
  loop
    perform public.kl_require_user(candidate);
    if not public.kl_are_friends(me, candidate) then
      raise exception 'NOT_FRIENDS: 追加できるのはフレンドだけです' using errcode = 'P0001';
    end if;
  end loop;
  -- 自分を含む全メンバー間のブロック関係を確認する
  if exists (
    select 1 from public.blocks b
     where b.blocker_id = any (ids || me)
       and b.blocked_id = any (ids || me)
  ) then
    raise exception 'BLOCKED: ブロック関係のユーザーは追加できません' using errcode = 'P0001';
  end if;
  if length(v_name) > 20 then
    raise exception 'GROUP_NAME_TOO_LONG: グループ名は20文字までです' using errcode = 'P0001';
  end if;
  perform public.kl__rate_limit(me, 'group_create', 20, interval '1 day');
  if v_name = '' then
    -- 自動名：自分＋メンバーの表示名を「、」でつなぐ（Sim と同じ）
    select string_agg(x.display_name, '、' order by x.ord) into v_name
    from (
      select p.display_name, 0 as ord
      from public.profiles p where p.id = me
      union all
      select p.display_name, array_position(ids, p.id)
      from public.profiles p where p.id = any (ids)
    ) x;
  end if;
  insert into public.kl_groups (name, created_by) values (v_name, me)
  returning * into g;
  insert into public.kl_group_members (group_id, user_id, last_read_at)
  values (g.id, me, now());
  insert into public.kl_group_members (group_id, user_id)
  select g.id, unnest(ids);
  perform public.kl__group_system_msg(g.id, 'グループが作成されました');
  return public.kl__group_view(g.id);
end;
$$;

create or replace function public.kl_add_group_members(p_group uuid, p_member_ids uuid[])
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
  candidate uuid;
  added uuid[] := '{}';
  current_count integer;
  added_names text;
begin
  perform public.kl__require_birthdate();
  perform public.kl__require_group_member(p_group);
  if coalesce(array_length(p_member_ids, 1), 0) > 50 then
    raise exception 'ARRAY_TOO_LARGE: メンバー指定が多すぎます' using errcode = 'P0001';
  end if;
  -- グループ行をロックして定員判定と同時追加を直列化する（G28）
  perform 1 from public.kl_groups where id = p_group for update;
  foreach candidate in array coalesce(p_member_ids, '{}')
  loop
    if candidate = me then continue; end if;
    if candidate = any (added) then continue; end if;
    if exists (
      select 1 from public.kl_group_members
      where group_id = p_group and user_id = candidate
    ) then continue; end if;
    perform public.kl_require_user(candidate);
    if not public.kl_are_friends(me, candidate) then
      raise exception 'NOT_FRIENDS: 追加できるのはフレンドだけです' using errcode = 'P0001';
    end if;
    added := added || candidate;
  end loop;
  if coalesce(array_length(added, 1), 0) > 0 then
    -- 候補同士・候補と既存メンバー全員のブロック関係を確認する
    if exists (
      select 1 from public.blocks b
       where (b.blocker_id = any (added)
              and (b.blocked_id = any (added)
                   or exists (select 1 from public.kl_group_members m
                               where m.group_id = p_group
                                 and m.user_id = b.blocked_id)))
          or (b.blocked_id = any (added)
              and exists (select 1 from public.kl_group_members m
                           where m.group_id = p_group
                             and m.user_id = b.blocker_id))
    ) then
      raise exception 'BLOCKED: ブロック関係のユーザーは追加できません' using errcode = 'P0001';
    end if;
    select count(*) into current_count
    from public.kl_group_members where group_id = p_group;
    if current_count + array_length(added, 1) > 50 then
      raise exception 'GROUP_FULL: グループは50人までです' using errcode = 'P0001';
    end if;
    perform public.kl__rate_limit(me, 'group_add', 60, interval '1 hour');
    insert into public.kl_group_members (group_id, user_id)
    select p_group, unnest(added);
    select string_agg(p.display_name, '、') into added_names
    from public.profiles p where p.id = any (added);
    perform public.kl__group_system_msg(
      p_group, coalesce(added_names, '') || 'さんが参加しました');
  end if;
  return public.kl__group_view(p_group);
end;
$$;

create or replace function public.kl_send_group_message(p_group uuid, p_body text)
returns public.kl_group_messages
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
  body text := trim(coalesce(p_body, ''));
  msg public.kl_group_messages%rowtype;
begin
  perform public.kl__require_birthdate();
  perform public.kl__require_group_member(p_group);
  if length(body) = 0 then
    raise exception 'EMPTY_MESSAGE: 本文が空です' using errcode = 'P0001';
  end if;
  if length(body) > 500 then
    raise exception 'MESSAGE_TOO_LONG: 500文字以内で入力してください' using errcode = 'P0001';
  end if;
  if body ~* 'https?://|www\.' then
    raise exception 'URL_NOT_ALLOWED: リンクは送れません' using errcode = 'P0001';
  end if;
  perform public.kl__assert_not_heavy(body);
  perform public.kl__rate_limit(me, 'group_msg', 30, interval '1 minute');
  insert into public.kl_group_messages (group_id, sender_id, kind, body)
  values (p_group, me, 'text', body)
  returning * into msg;
  return msg;
end;
$$;

create or replace function public.kl_rename_group(p_group uuid, p_name text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  v_name text := trim(coalesce(p_name, ''));
begin
  perform public.kl__require_birthdate();
  perform public.kl__require_group_member(p_group);
  if v_name = '' then
    raise exception 'GROUP_NAME_EMPTY: グループ名を入力してください' using errcode = 'P0001';
  end if;
  if length(v_name) > 20 then
    raise exception 'GROUP_NAME_TOO_LONG: グループ名は20文字までです' using errcode = 'P0001';
  end if;
  update public.kl_groups set name = v_name where id = p_group;
  return public.kl__group_view(p_group);
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. DM・ギフト・フレンド申請・招待・会話クリア
-- ---------------------------------------------------------------------------
create or replace function public.kl_send_dm(p_to uuid, p_body text)
returns public.dm_messages
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
  body text := trim(coalesce(p_body, ''));
  msg public.dm_messages%rowtype;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  perform public.kl__require_birthdate();
  if p_to = me then
    raise exception 'SELF_ACTION: 自分には送れません' using errcode = 'P0001';
  end if;
  perform public.kl_require_user(p_to);
  perform public.kl__lock_pair(me, p_to);
  if public.kl_blocked_either(me, p_to) then
    raise exception 'BLOCKED: このユーザーには送れません' using errcode = 'P0001';
  end if;
  if not public.kl_are_friends(me, p_to) then
    raise exception 'NOT_FRIENDS: DM はフレンド同士でのみ送れます' using errcode = 'P0001';
  end if;
  if length(body) = 0 then
    raise exception 'EMPTY_MESSAGE: 本文が空です' using errcode = 'P0001';
  end if;
  if length(body) > 500 then
    raise exception 'MESSAGE_TOO_LONG: 500文字以内で入力してください' using errcode = 'P0001';
  end if;
  if body ~* 'https?://|www\.' then
    raise exception 'URL_NOT_ALLOWED: DM ではリンクを送れません' using errcode = 'P0001';
  end if;
  perform public.kl__assert_not_heavy(body);
  perform public.kl__rate_limit(me, 'dm', 20, interval '1 minute');
  insert into public.dm_messages (sender_id, recipient_id, kind, body)
  values (me, p_to, 'text', body)
  returning * into msg;
  return msg;
end;
$$;

create or replace function public.kl_send_gift(p_to uuid, p_gift_key text)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
  g public.gift_catalog%rowtype;
  spent record;
  hist_id uuid;
  w public.coin_wallets%rowtype;
  new_popularity integer;
  v_max_price integer;
  v_sender_name text;
  v_receiver_name text;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  perform public.kl__require_birthdate();
  if p_to = me then
    raise exception 'SELF_ACTION: 自分には送れません' using errcode = 'P0001';
  end if;
  perform public.kl_require_user(p_to);
  perform public.kl__lock_pair(me, p_to);
  if public.kl_blocked_either(me, p_to) then
    raise exception 'BLOCKED: このユーザーには送れません' using errcode = 'P0001';
  end if;
  -- 受信者の年齢確認が済むまでは配送しない（G30）
  if not exists (select 1 from public.profiles
                  where id = p_to and birthdate is not null) then
    raise exception 'RECEIVER_NOT_READY: このユーザーにはまだ送れません' using errcode = 'P0001';
  end if;
  select * into g from public.gift_catalog where key = p_gift_key and active;
  if not found then
    raise exception 'GIFT_NOT_FOUND: ギフトが存在しません' using errcode = 'P0001';
  end if;
  perform public.kl__rate_limit(me, 'gift', 20, interval '1 minute');

  select * into spent from public.kl_spend_coins(me, g.price);

  insert into public.gift_history (sender_id, receiver_id, gift_key, price)
  values (me, p_to, g.key, g.price)
  returning id into hist_id;

  insert into public.coin_ledger (user_id, delta_free, delta_paid, reason, ref_id)
  values (me, -spent.spent_free, -spent.spent_paid, 'gift_sent', hist_id);

  update public.profiles
     set popularity = popularity + g.price
   where id = p_to
   returning popularity into new_popularity;

  insert into public.dm_messages (sender_id, recipient_id, kind, gift_payload)
  values (me, p_to, 'gift', jsonb_build_object(
    'historyId', hist_id, 'giftKey', g.key,
    'name', g.name, 'icon', g.icon, 'price', g.price
  ));

  -- カタログ最高額のギフトは全体ティッカーで流す（TikTok式のギフト告知）
  select max(price) into v_max_price from public.gift_catalog where active;
  if g.price >= v_max_price then
    select display_name into v_sender_name from public.profiles where id = me;
    select display_name into v_receiver_name from public.profiles where id = p_to;
    perform realtime.send(jsonb_build_object('text',
      '🎁 ' || v_sender_name || 'さんが' || v_receiver_name || 'さんに『'
      || g.name || '』をプレゼントしました！'), 'event', 'kl-ticker', false);
  end if;

  select * into w from public.coin_wallets where user_id = me;
  return jsonb_build_object(
    'historyId', hist_id,
    'price', g.price,
    'freeBalance', w.free_balance,
    'paidBalance', w.paid_balance,
    'receiverPopularity', new_popularity
  );
end;
$$;

create or replace function public.kl_send_friend_request(p_to uuid)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
  pair uuid[];
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  perform public.kl__require_birthdate();
  if p_to = me then
    raise exception 'SELF_ACTION: 自分には申請できません' using errcode = 'P0001';
  end if;
  perform public.kl_require_user(p_to);
  perform public.kl__lock_pair(me, p_to);
  if public.kl_blocked_either(me, p_to) then
    raise exception 'BLOCKED: このユーザーとは申請できません' using errcode = 'P0001';
  end if;
  if public.kl_are_friends(me, p_to) then
    raise exception 'ALREADY_FRIENDS: すでにフレンドです' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.friend_requests
              where from_id = me and to_id = p_to) then
    raise exception 'ALREADY_REQUESTED: すでに申請中です' using errcode = 'P0001';
  end if;
  -- 拒否された相手への再申請は7日間できない（拒否の墓標）
  if exists (select 1 from public.kl_rate_events
              where user_id = me
                and bucket = 'friend_rejected:' || p_to::text
                and created_at > now() - interval '7 days') then
    raise exception 'FRIEND_COOLDOWN: しばらくこのユーザーには申請できません' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.friend_requests
              where from_id = p_to and to_id = me) then
    delete from public.friend_requests where from_id = p_to and to_id = me;
    pair := public.kl_pair(me, p_to);
    insert into public.friendships (user_a, user_b) values (pair[1], pair[2]);
    return 'accepted';
  end if;
  perform public.kl__rate_limit(me, 'friend_request', 30, interval '1 day');
  insert into public.friend_requests (from_id, to_id) values (me, p_to);
  return 'requested';
end;
$$;

create or replace function public.kl_respond_friend_request(p_from uuid, p_accept boolean)
returns text
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
  pair uuid[];
  n integer;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  perform public.kl__require_birthdate();
  perform public.kl__lock_pair(me, p_from);
  if p_accept and public.kl_blocked_either(me, p_from) then
    raise exception 'BLOCKED: このユーザーとは申請できません' using errcode = 'P0001';
  end if;
  -- 申請行を実際に消費できた場合だけ成立させる（同時進行の取消・
  -- ブロックによる削除を上書きしない。G29）
  delete from public.friend_requests where from_id = p_from and to_id = me;
  get diagnostics n = row_count;
  if n = 0 then
    raise exception 'REQUEST_NOT_FOUND: 申請が存在しません' using errcode = 'P0001';
  end if;
  if p_accept then
    pair := public.kl_pair(me, p_from);
    insert into public.friendships (user_a, user_b) values (pair[1], pair[2])
    on conflict do nothing;
    return 'accepted';
  end if;
  perform public.kl__rate_record(p_from, 'friend_rejected:' || me::text);
  return 'rejected';
end;
$$;

create or replace function public.kl_send_invite(p_to uuid, p_room uuid, p_password text default null)
returns public.dm_messages
language plpgsql security definer set search_path = public, extensions
as $$
declare
  me uuid := auth.uid();
  room public.rooms%rowtype;
  msg public.dm_messages%rowtype;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  perform public.kl__require_birthdate();
  if p_to = me then
    raise exception 'SELF_ACTION: 自分には送れません' using errcode = 'P0001';
  end if;
  perform public.kl_require_user(p_to);
  perform public.kl__lock_pair(me, p_to);
  if public.kl_blocked_either(me, p_to) then
    raise exception 'BLOCKED: このユーザーには送れません' using errcode = 'P0001';
  end if;
  if not public.kl_are_friends(me, p_to) then
    raise exception 'NOT_FRIENDS: 招待はフレンドにのみ送れます' using errcode = 'P0001';
  end if;
  select * into room from public.rooms where id = p_room;
  if not found then
    raise exception 'ROOM_NOT_FOUND: ルームが存在しません' using errcode = 'P0001';
  end if;
  if room.status <> 'lobby' then
    raise exception 'ROOM_BUSY: このルームには今は招待できません' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.room_members m
                  where m.room_id = room.id and m.user_id = me) then
    raise exception 'NOT_A_MEMBER: 招待できるのはルームのメンバーだけです' using errcode = 'P0001';
  end if;
  -- 招待先と既存メンバー全員のブロック関係を確認する
  if exists (
    select 1 from public.blocks b
     where (b.blocker_id = p_to
            and exists (select 1 from public.room_members m
                         where m.room_id = room.id and m.user_id = b.blocked_id))
        or (b.blocked_id = p_to
            and exists (select 1 from public.room_members m
                         where m.room_id = room.id and m.user_id = b.blocker_id))
  ) then
    raise exception 'BLOCKED: このユーザーは招待できません' using errcode = 'P0001';
  end if;
  -- キック記録のある相手は、ホストの再招待でのみ解除される
  if exists (select 1 from public.ww_room_bans
              where room_id = room.id and user_id = p_to) then
    if room.host_id = me then
      delete from public.ww_room_bans
       where room_id = room.id and user_id = p_to;
    else
      raise exception 'INVITE_NOT_ALLOWED: このユーザーは招待できません' using errcode = 'P0001';
    end if;
  end if;
  perform public.kl__rate_limit(me, 'invite', 20, interval '1 hour');
  insert into public.dm_messages (sender_id, recipient_id, kind, invite_payload)
  values (
    me, p_to, 'invite',
    jsonb_build_object(
      'roomId', room.id,
      'roomTitle', room.title
    )
  )
  returning * into msg;
  return msg;
end;
$$;

create or replace function public.kl_clear_conversation(p_key text)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
  n integer;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  -- キーは相手ユーザーIDまたはグループID（UUID形式のみ）
  if p_key is null
     or p_key !~ '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' then
    raise exception 'BAD_KEY: 会話の指定が不正です' using errcode = 'P0001';
  end if;
  perform public.kl__rate_limit(me, 'clear_conversation', 60, interval '1 hour');
  if not exists (select 1 from public.kl_conversation_clears
                  where user_id = me and conv_key = p_key) then
    select count(*) into n from public.kl_conversation_clears where user_id = me;
    if n >= 500 then
      raise exception 'CLEAR_LIMIT: これ以上は削除できません' using errcode = 'P0001';
    end if;
  end if;
  insert into public.kl_conversation_clears (user_id, conv_key, cleared_at)
  values (me, p_key, now())
  on conflict (user_id, conv_key)
  do update set cleared_at = excluded.cleared_at;
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. ルーム作成・入室・キック・一覧
--    同時所属3つまで：通常プレイは1ルームで、待機＋非公開招待＋予備を
--    許す値。公開ホスト2つまで：ロビー洪水を1アカウント2枠に抑える。
--    作成10回/時：作っては閉じる繰り返しでもロビーを埋められない。
-- ---------------------------------------------------------------------------
create or replace function public.ww_create_room(
  p_title text, p_is_private boolean default false, p_password text default null,
  p_beginner_welcome boolean default false, p_reversal_enabled boolean default true,
  p_capacity integer default 8, p_genre text default null)
returns public.rooms
language plpgsql security definer set search_path = public, extensions
as $$
declare
  me uuid := auth.uid();
  room public.rooms%rowtype;
  spent record;
  n integer;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  perform public.kl__require_birthdate();
  perform public.kl__assert_not_penalized(me);
  perform public.kl__assert_rules_agreed(me);
  if char_length(trim(coalesce(p_title, ''))) < 1 then
    raise exception 'TITLE_REQUIRED: ルーム名を入力してください' using errcode = 'P0001';
  end if;
  if char_length(trim(coalesce(p_title, ''))) > 10 then
    raise exception 'TITLE_TOO_LONG: ルーム名は10文字までです' using errcode = 'P0001';
  end if;
  if p_genre is not null and not exists (
    select 1 from public.ww_topics t where t.active and t.category = p_genre
  ) then
    raise exception 'INVALID_GENRE: ジャンルが存在しません' using errcode = 'P0001';
  end if;
  -- 同時作成・同時入室と上限判定を直列化する
  perform pg_advisory_xact_lock(hashtext('kl_rooms:' || me::text));
  select count(*) into n
    from public.room_members m
    join public.rooms r on r.id = m.room_id
   where m.user_id = me and r.status <> 'closed';
  if n >= 3 then
    raise exception 'ROOM_LIMIT: 同時に入れるルームは3つまでです。不要なルームから退出してください'
      using errcode = 'P0001';
  end if;
  if not coalesce(p_is_private, false) then
    select count(*) into n
      from public.rooms r
     where r.host_id = me and r.status = 'lobby' and not r.is_private;
    if n >= 2 then
      raise exception 'ROOM_LIMIT: 公開ルームは同時に2つまでです' using errcode = 'P0001';
    end if;
  end if;
  perform public.kl__rate_limit(me, 'room_create', 10, interval '1 hour');

  insert into public.rooms (host_id, title, is_private, password_hash,
    beginner_welcome, capacity, reversal_enabled, genre)
  values (me, trim(p_title), p_is_private,
    null,
    p_beginner_welcome, p_capacity, p_reversal_enabled, p_genre)
  returning * into room;

  insert into public.room_members (room_id, user_id) values (room.id, me);

  if p_is_private then
    select * into spent from public.kl_spend_coins(me, 100);
    insert into public.coin_ledger (user_id, delta_free, delta_paid, reason, ref_id)
    values (me, -spent.spent_free, -spent.spent_paid, 'private_room', room.id);
  end if;
  return room;
end;
$$;

create or replace function public.ww_join_room(p_room uuid, p_password text default null)
returns void
language plpgsql security definer set search_path = public, extensions
as $$
declare
  me uuid := auth.uid();
  room public.rooms%rowtype;
  n integer;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  perform public.kl__require_birthdate();
  perform public.kl__assert_not_penalized(me);
  perform public.kl__assert_rules_agreed(me);
  -- ルーム行をロックして定員・開始・キックとの競合を直列化する（G26）
  select * into room from public.rooms where id = p_room for update;
  if not found then
    raise exception 'ROOM_NOT_FOUND: ルームが存在しません' using errcode = 'P0001';
  end if;
  if room.status <> 'lobby' then
    raise exception 'ROOM_BUSY: このルームには今は入れません' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.room_members
              where room_id = p_room and user_id = me) then
    perform public.ww__refresh_all_ready(p_room);
    return;
  end if;
  if exists (select 1 from public.ww_room_bans
              where room_id = p_room and user_id = me) then
    raise exception 'ROOM_BANNED: このルームには入れません' using errcode = 'P0001';
  end if;
  if exists (
    select 1 from public.blocks b
     where (b.blocker_id = me
            and exists (select 1 from public.room_members m
                         where m.room_id = p_room and m.user_id = b.blocked_id))
        or (b.blocked_id = me
            and exists (select 1 from public.room_members m
                         where m.room_id = p_room and m.user_id = b.blocker_id))
  ) then
    raise exception 'BLOCKED: このルームには入れません' using errcode = 'P0001';
  end if;
  -- 非公開ルームは、24時間以内で招待者が今もメンバーの招待だけ有効
  if room.is_private
     and not exists (select 1 from public.dm_messages d
                      where d.kind = 'invite' and d.recipient_id = me
                        and d.invite_payload ->> 'roomId' = p_room::text
                        and d.created_at > now() - interval '24 hours'
                        and exists (select 1 from public.room_members m
                                     where m.room_id = p_room
                                       and m.user_id = d.sender_id)) then
    raise exception 'INVITE_REQUIRED: 非公開ルームは招待からのみ入室できます' using errcode = 'P0001';
  end if;
  select count(*) into n from public.room_members where room_id = p_room;
  if n >= room.capacity then
    raise exception 'ROOM_FULL: ルームが満員です' using errcode = 'P0001';
  end if;
  perform pg_advisory_xact_lock(hashtext('kl_rooms:' || me::text));
  select count(*) into n
    from public.room_members m
    join public.rooms r on r.id = m.room_id
   where m.user_id = me and r.status <> 'closed';
  if n >= 3 then
    raise exception 'ROOM_LIMIT: 同時に入れるルームは3つまでです。不要なルームから退出してください'
      using errcode = 'P0001';
  end if;
  perform public.kl__rate_limit(me, 'room_join', 60, interval '1 hour');
  insert into public.room_members (room_id, user_id) values (p_room, me)
  on conflict do nothing;
  perform public.ww__refresh_all_ready(p_room);
end;
$$;

create or replace function public.ww_kick_member(p_room uuid, p_target uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
  room public.rooms%rowtype;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  perform public.kl__require_birthdate();
  select * into room from public.rooms where id = p_room for update;
  if not found then
    raise exception 'ROOM_NOT_FOUND: ルームが存在しません' using errcode = 'P0001';
  end if;
  if room.host_id <> me then
    raise exception 'NOT_HOST: キックできるのはルームマスターだけです' using errcode = 'P0001';
  end if;
  if room.status <> 'lobby' then
    raise exception 'ROOM_BUSY: キックは待機室でのみできます' using errcode = 'P0001';
  end if;
  if p_target = room.host_id then
    raise exception 'INVALID_TARGET: マスターはキックできません' using errcode = 'P0001';
  end if;
  if exists (
    select 1 from public.ww_sets s
     where s.room_id = p_room and s.status = 'finished'
       and s.finished_at > now() - interval '20 seconds'
       and p_target = any (s.player_ids)
  ) then
    raise exception 'IN_RESULT: 結果確認中のメンバーはキックできません' using errcode = 'P0001';
  end if;
  perform set_config('kl.leave_reason', 'kick', true);
  delete from public.room_members
   where room_id = p_room and user_id = p_target;
  if not found then
    raise exception 'NOT_A_MEMBER: 対象はこのルームのメンバーではありません' using errcode = 'P0001';
  end if;
  perform set_config('kl.leave_reason', '', true);
  -- キック記録：古い招待での再入室を防ぐ。解除はホスト再招待のみ
  insert into public.ww_room_bans (room_id, user_id, kicked_by)
  values (p_room, p_target, me)
  on conflict (room_id, user_id)
  do update set kicked_by = excluded.kicked_by, created_at = now();
  perform public.ww__refresh_all_ready(p_room);
end;
$$;

create or replace function public.ww_list_rooms()
returns jsonb
language sql stable security definer set search_path = public
as $$
  select coalesce(jsonb_agg(item order by is_member desc, created_at desc), '[]'::jsonb)
  from (
    select jsonb_build_object(
      'id', r.id,
      'title', r.title,
      'isPrivate', r.is_private,
      'beginner', r.beginner_welcome,
      'capacity', r.capacity,
      'status', r.status,
      'reversalEnabled', r.reversal_enabled,
      'genre', r.genre,
      'hostId', r.host_id,
      'hostName', hp.display_name,
      'hostIcon', hp.icon_emoji,
      'hostIconKey', hp.icon_key,
      'hostBg', hp.icon_bg,
      'memberCount', (select count(*) from public.room_members m
                       where m.room_id = r.id),
      'isMember', exists (select 1 from public.room_members m
                           where m.room_id = r.id and m.user_id = auth.uid()),
      'isHost', r.host_id = auth.uid(),
      'createdAt', r.created_at
    ) as item, r.created_at,
    exists (select 1 from public.room_members m
             where m.room_id = r.id and m.user_id = auth.uid()) as is_member
    from public.rooms r
    join public.profiles hp on hp.id = r.host_id
    where r.status <> 'closed'
      and (not r.is_private
           or r.host_id = auth.uid()
           or exists (select 1 from public.room_members m
                       where m.room_id = r.id and m.user_id = auth.uid()))
    order by is_member desc, r.created_at desc
    limit 100
  ) s
$$;

-- ---------------------------------------------------------------------------
-- 8. ゲーム開始（全員ペナルティ・ブロックペア確認、heartbeat 更新）
--    既存責務：満室・全員準備OKの確認、セット作成、playing 遷移、新ゲーム。
-- ---------------------------------------------------------------------------
create or replace function public.ww__start_game_now(p_room uuid)
returns jsonb
language plpgsql security definer set search_path = public
as $$
declare
  room public.rooms%rowtype;
  ids uuid[];
  not_ready integer;
  set_row public.ww_sets%rowtype;
  game public.ww_games%rowtype;
begin
  select * into room from public.rooms where id = p_room for update;
  if not found then
    raise exception 'ROOM_NOT_FOUND: ルームが存在しません' using errcode = 'P0001';
  end if;
  if room.status <> 'lobby' then
    raise exception 'ROOM_BUSY: すでに進行中です' using errcode = 'P0001';
  end if;
  select array_agg(user_id order by joined_at) into ids
    from public.room_members where room_id = p_room;
  if ids is null or array_length(ids, 1) <> room.capacity then
    raise exception 'ROOM_NOT_FULL: 満室にならないと開始できません（現在 % / % 人）',
      coalesce(array_length(ids, 1), 0), room.capacity using errcode = 'P0001';
  end if;
  select count(*) into not_ready
    from public.room_members
   where room_id = p_room and user_id <> room.host_id and not ready;
  if not_ready > 0 then
    raise exception 'NOT_ALL_READY: 全員が準備OKを押さないと開始できません' using errcode = 'P0001';
  end if;
  -- ペナルティ中メンバーが既存席からそのまま遊べないようにする
  if exists (
    select 1 from public.profiles p
     where p.id = any (ids)
       and p.penalty_until is not null and p.penalty_until > now()
  ) then
    raise exception 'PENALTY_ACTIVE: ペナルティ期間中のメンバーがいるため開始できません'
      using errcode = 'P0001';
  end if;
  -- ブロック関係のペアが同席したまま開始しない（名前は出さない）
  if exists (
    select 1 from public.blocks b
     where b.blocker_id = any (ids) and b.blocked_id = any (ids)
  ) then
    raise exception 'BLOCKED_PAIR: ブロック関係のメンバーがいるため開始できません。メンバーを整理してください'
      using errcode = 'P0001';
  end if;
  -- 開始直後の古い heartbeat で即・放置判定にならないよう全員分を更新
  update public.room_members set last_heartbeat_at = now()
   where room_id = p_room;

  -- ゲーム単位制：セットは「1ゲームだけのコンテナ」として作る
  insert into public.ww_sets (room_id, player_ids, games_per_set)
  values (p_room, ids, 1)
  returning * into set_row;
  update public.rooms set status = 'playing', all_ready_at = null where id = p_room;
  game := public.ww__new_game(set_row, 1);
  return jsonb_build_object('setId', set_row.id, 'gameId', game.id);
end;
$$;

-- ---------------------------------------------------------------------------
-- 9. ルーム・ゲーム内投稿のレート制限
-- ---------------------------------------------------------------------------
create or replace function public.ww_post_room_message(p_room uuid, p_body text)
returns public.ww_room_messages
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
  msg public.ww_room_messages%rowtype;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  perform public.kl__require_birthdate();
  if not exists (
    select 1 from public.room_members m
     where m.room_id = p_room and m.user_id = me
  ) then
    raise exception 'NOT_A_MEMBER: このルームに参加していません' using errcode = 'P0001';
  end if;
  if p_body is null or length(trim(p_body)) = 0 then
    raise exception 'EMPTY_MESSAGE: 本文が空です' using errcode = 'P0001';
  end if;
  if length(p_body) > 200 then
    raise exception 'MESSAGE_TOO_LONG: 文字数上限を超えています' using errcode = 'P0001';
  end if;
  perform public.kl__assert_not_heavy(p_body);
  perform public.kl__rate_limit(me, 'room_msg', 30, interval '1 minute');
  insert into public.ww_room_messages (room_id, sender_id, body)
  values (p_room, me, p_body) returning * into msg;
  return msg;
end;
$$;

create or replace function public.ww_post_message(p_game uuid, p_body text)
returns public.ww_messages
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
  game public.ww_games%rowtype;
  msg public.ww_messages%rowtype;
begin
  perform public.kl__require_birthdate();
  select * into game from public.ww_games where id = p_game;
  if not found then
    raise exception 'GAME_NOT_FOUND: ゲームが存在しません' using errcode = 'P0001';
  end if;
  if not (exists (select 1 from public.ww_sets s where s.id = game.set_id and me = any (s.player_ids))) then
    raise exception 'NOT_A_PLAYER: このゲームの参加者ではありません' using errcode = 'P0001';
  end if;
  perform public.ww__require_window(game, array['intro', 'discussion']);
  if p_body is null or length(trim(p_body)) = 0 then
    raise exception 'EMPTY_MESSAGE: 本文が空です' using errcode = 'P0001';
  end if;
  if length(p_body) > 200 then
    raise exception 'MESSAGE_TOO_LONG: 文字数上限を超えています' using errcode = 'P0001';
  end if;
  perform public.kl__assert_not_heavy(p_body);
  perform public.kl__rate_limit(me, 'game_msg', 30, interval '1 minute');
  insert into public.ww_messages (game_id, sender_id, body)
  values (p_game, me, p_body) returning * into msg;
  return msg;
end;
$$;

-- ---------------------------------------------------------------------------
-- 10. DM Push の集約（push_suppress）
--     同一送信者→同一受信者の text が60秒以内に続いたら2通目以降は
--     Push を送らない。招待・システム通知は従来どおり毎回送る。
-- ---------------------------------------------------------------------------
create or replace function public.kl__push_on_dm()
returns trigger
language plpgsql security definer set search_path = public
as $$
declare
  v_secret text;
  v_req bigint;
begin
  if new.kind not in ('text', 'invite', 'system') then
    return new;
  end if;
  if new.kind = 'text' and new.sender_id is not null and exists (
    select 1 from public.dm_messages d
     where d.sender_id = new.sender_id
       and d.recipient_id = new.recipient_id
       and d.kind = 'text'
       and d.id <> new.id
       and d.created_at > now() - interval '60 seconds'
       and d.created_at <= new.created_at
  ) then
    return new;
  end if;
  select value into v_secret from public.kl_config where key = 'push_secret';
  if v_secret is null then
    return new;
  end if;
  select net.http_post(
    url := 'https://dtdwkluanoaqiaruzbwe.supabase.co/functions/v1/push-send',
    body := jsonb_build_object('mode', 'dm', 'messageId', new.id),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-cron-secret', v_secret)
  ) into v_req;
  return new;
end;
$$;

revoke all on function public.kl__push_on_dm() from public, anon, authenticated;
