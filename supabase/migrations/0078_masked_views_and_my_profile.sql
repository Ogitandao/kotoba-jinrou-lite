-- セキュリティ修正バッチ3（G06〜G09）第1段：追加型の移行先を用意する。
-- 旧クライアントを壊さないため、この migration では権限を剥奪しない。
-- クライアントをビュー／RPC 経由へ切り替えてデプロイ確認後、0079 で
-- 元テーブルへの直接アクセスを封鎖する。
--
-- 内容:
-- 1. 非表示本文マスク済みビュー（DM／グループ／ルーム／ゲーム）。
--    hidden_at が付いた本文は送信者本人以外へサーバー側で返さない。
--    ビューは所有者権限で動き、WHERE 句に閲覧条件を内包する
--    （元テーブルの RLS と同じ条件。自己参照ポリシーは作らない）。
-- 2. kl_my_profile：本人のプロフィール全列を本人だけに返す RPC
--    （生年月日・ペナルティ・同意時刻等の非公開列の正規経路）。
-- 3. kl_clear_seen：ログアウト時の last_seen_at クリア用 RPC
--    （profiles 直接 UPDATE 封鎖の代替）。
-- 4. DM 到着のプライベート Broadcast：postgres_changes は WAL の行全体を
--    配信するため非表示本文が漏れる。INSERT 時に ID だけを本人専用
--    トピックへ流し、クライアントはマスク済みビューで本文を取り直す。

-- ---------------------------------------------------------------------------
-- 1. マスク済みビュー
-- ---------------------------------------------------------------------------
create or replace view public.kl_dm_messages_v as
select
  m.id, m.sender_id, m.recipient_id, m.kind,
  case when m.hidden_at is not null and m.sender_id is distinct from auth.uid()
       then '（運営により非表示）' else m.body end as body,
  case when m.hidden_at is not null and m.sender_id is distinct from auth.uid()
       then null else m.invite_payload end as invite_payload,
  case when m.hidden_at is not null and m.sender_id is distinct from auth.uid()
       then null else m.gift_payload end as gift_payload,
  m.read_at, m.created_at, m.hidden_at
from public.dm_messages m
where m.sender_id = auth.uid() or m.recipient_id = auth.uid();

create or replace view public.kl_group_messages_v as
select
  m.id, m.group_id, m.sender_id, m.kind,
  case when m.hidden_at is not null and m.sender_id is distinct from auth.uid()
       then '（運営により非表示）' else m.body end as body,
  m.hidden_at, m.created_at
from public.kl_group_messages m
where public.kl__is_group_member(m.group_id, auth.uid());

create or replace view public.ww_room_messages_v as
select
  m.id, m.room_id, m.sender_id, m.kind,
  case when m.hidden_at is not null and m.sender_id is distinct from auth.uid()
       then '（運営により非表示）' else m.body end as body,
  m.created_at, m.hidden_at
from public.ww_room_messages m
where public.kl_is_room_member(m.room_id);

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
);

-- グループメンバーの既読時刻は本人以外に見せない（G25 同根）
create or replace view public.kl_group_members_v as
select
  gm.group_id, gm.user_id, gm.joined_at,
  case when gm.user_id = auth.uid() then gm.last_read_at else null end as last_read_at
from public.kl_group_members gm
where public.kl__is_group_member(gm.group_id, auth.uid());

revoke all on public.kl_dm_messages_v from public, anon;
revoke all on public.kl_group_messages_v from public, anon;
revoke all on public.ww_room_messages_v from public, anon;
revoke all on public.ww_messages_v from public, anon;
revoke all on public.kl_group_members_v from public, anon;
grant select on public.kl_dm_messages_v to authenticated;
grant select on public.kl_group_messages_v to authenticated;
grant select on public.ww_room_messages_v to authenticated;
grant select on public.ww_messages_v to authenticated;
grant select on public.kl_group_members_v to authenticated;

-- ---------------------------------------------------------------------------
-- 2. 本人プロフィール RPC（非公開列はここだけ）
-- ---------------------------------------------------------------------------
create or replace function public.kl_my_profile()
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public'
as $function$
declare
  me uuid := auth.uid();
  p public.profiles%rowtype;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  select * into p from public.profiles where id = me;
  if not found then
    raise exception 'PROFILE_NOT_FOUND: プロフィールが存在しません' using errcode = 'P0001';
  end if;
  return to_jsonb(p);
end;
$function$;

revoke all on function public.kl_my_profile() from public, anon;
grant execute on function public.kl_my_profile() to authenticated;

-- ---------------------------------------------------------------------------
-- 3. last_seen_at クリア RPC
-- ---------------------------------------------------------------------------
create or replace function public.kl_clear_seen()
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  update public.profiles set last_seen_at = null where id = auth.uid();
end;
$function$;

revoke all on function public.kl_clear_seen() from public, anon;
grant execute on function public.kl_clear_seen() to authenticated;

-- ---------------------------------------------------------------------------
-- 4. DM 到着プライベート Broadcast（ID のみ。本文はビューで取り直す）
-- ---------------------------------------------------------------------------
create or replace function public.kl__dm_broadcast_trigger()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  perform realtime.send(
    jsonb_build_object('id', new.id, 'sender_id', new.sender_id, 'kind', new.kind),
    'dm_insert',
    'kl-dm-' || new.recipient_id::text,
    true
  );
  return new;
end;
$function$;

revoke all on function public.kl__dm_broadcast_trigger() from public, anon, authenticated;

drop trigger if exists dm_messages_broadcast on public.dm_messages;
create trigger dm_messages_broadcast
  after insert on public.dm_messages
  for each row execute function public.kl__dm_broadcast_trigger();

-- プライベートチャンネルの受信許可：自分の DM トピックだけ購読できる。
-- 送信（INSERT）はサーバー側 realtime.send のみで、クライアントには開けない。
drop policy if exists "kl-dm private broadcast read own" on realtime.messages;
create policy "kl-dm private broadcast read own"
  on realtime.messages
  for select
  to authenticated
  using (
    realtime.topic() = 'kl-dm-' || (select auth.uid())::text
    and extension = 'broadcast'
  );
