-- セキュリティ修正バッチ7（最終）：G27・G31〜G36 の DB 側。
-- 対象指摘: G27（X-2e196ef7ef/X-c08480db1f/X-42f75b2625/X-e3ef07eade）
--           G31（X-413e2b9c00/F-034720489d/F-ad88203f29）
--           G32（X-989519eb84） G33（X-142f33fdc4/X-d7549cee13）
--           G34（X-dd464a5455） G35（X-3defcc55b4） G36（F-9f7a6dcb76）
-- 共有関数は現行定義を土台に、意図した差分だけを入れて再定義する
-- （責務・副作用の引き継ぎは function-guards と攻撃再現スイートで確認）。
-- NGワード元データの内容はここに書かない。


-- ===== G31: NG判定の正規化 =====
CREATE OR REPLACE FUNCTION public.kl__ng_normalize(p_text text)
 RETURNS text
 LANGUAGE sql
 IMMUTABLE
AS $function$
  -- NFKC（半角カナ・全角英数・互換文字の統一）→小文字化→
  -- 英数字・ひらがな・カタカナ・漢字以外を全て落とす。
  -- ゼロ幅・双方向制御・異体字セレクタ等の書式文字も、区切り記号も
  -- ここで消えるため、挿入による重度NG回避ができない。
  -- パターン側にも同じ正規化がかかる（kl__ng_check）。
  select regexp_replace(
           lower(normalize(coalesce(p_text, ''), NFKC)),
           '[^a-z0-9ぁ-んァ-ヶ一-龥々]', '', 'g')
$function$;

CREATE OR REPLACE FUNCTION public.kl__ng_check(p_text text)
 RETURNS text
 LANGUAGE plpgsql
 STABLE SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_text text := public.kl__ng_normalize(p_text);
  v_hit text;
begin
  if v_text = '' then
    return null;
  end if;
  select severity into v_hit
  from public.ng_words
  where active
    -- 正規化後に空になるパターンは '%%' で全一致してしまうため除外する
    and public.kl__ng_normalize(pattern) <> ''
    and v_text like '%' || public.kl__ng_normalize(pattern) || '%'
  order by case severity when 'heavy' then 0 else 1 end
  limit 1;
  return v_hit;  -- 'heavy' / 'light' / null
end;
$function$;

CREATE OR REPLACE FUNCTION public.handle_new_user()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_name text := left(trim(coalesce(new.raw_user_meta_data ->> 'display_name', '')), 9);
  v_decided timestamptz := null;
  v_trace public.kl_deleted_account_traces%rowtype;
  v_welcome integer := 100;
  i integer;
begin
  -- 登録時表示名にもプロフィール編集（kl_update_profile）と同じ検証を
  -- かける。不合格（空・記号のみ・重度NG）は既定名に落とし、
  -- name_decided_at を null のままにして名前決定ポップアップを出す
  if v_name = '' or v_name !~ '[ぁ-んァ-ヶ一-龥a-zA-Z0-9]'
     or public.kl__ng_check(v_name) = 'heavy' then
    v_name := 'ななし';
  else
    v_decided := now();
  end if;
  -- 削除＋再登録の悪用防止：痕跡があればウェルカム再付与を止め、
  -- 有効なペナルティと処分階段を引き継ぐ
  if new.email is not null then
    select * into v_trace from public.kl_deleted_account_traces
     where email_hash = encode(sha256(convert_to(lower(new.email), 'UTF8')), 'hex');
    if found and v_trace.deleted_at > now() - interval '90 days' then
      v_welcome := 0;
    end if;
  end if;
  insert into public.profiles (id, public_id, display_name, name_decided_at, penalty_until)
  values (
    new.id,
    public.generate_public_id(),
    v_name,
    v_decided,
    case when v_trace.penalty_until is not null and v_trace.penalty_until > now()
         then v_trace.penalty_until end
  )
  on conflict (id) do nothing;

  if v_trace.harassment_count > 0 then
    for i in 1 .. least(v_trace.harassment_count, 10) loop
      insert into public.penalty_events (user_id, track, kind, step, minutes, created_at)
      values (new.id, 'harassment', 'violation', 0, 0,
              least(v_trace.deleted_at, now()));
    end loop;
  end if;

  insert into public.coin_wallets (user_id, free_balance)
  values (new.id, v_welcome)
  on conflict (user_id) do nothing;

  if v_welcome > 0 then
    insert into public.coin_ledger (user_id, delta_free, reason)
    values (new.id, v_welcome, 'welcome');
  end if;

  -- ようこそDM（システム会話へ1件だけ。チュートリアルへの導線つき）
  insert into public.dm_messages (sender_id, recipient_id, kind, body)
  values (null, new.id, 'welcome',
    'ことば人狼へようこそ！🎉' || chr(10) ||
    case when v_welcome > 0
      then '登録ありがとうございます。登録ボーナスとして100コインをプレゼントしました。' || chr(10)
      else '登録ありがとうございます。' || chr(10) end ||
    'はじめてルームに入るときに、遊び方とルールのチュートリアルが表示されます。下の「チュートリアルはこちら」からいつでも見返せます。' || chr(10) ||
    'みんなで楽しく遊びましょう！');

  return new;
end;
$function$;

CREATE OR REPLACE FUNCTION public.ww_create_room(p_title text, p_is_private boolean DEFAULT false, p_password text DEFAULT NULL::text, p_beginner_welcome boolean DEFAULT false, p_reversal_enabled boolean DEFAULT true, p_capacity integer DEFAULT 8, p_genre text DEFAULT NULL::text)
 RETURNS rooms
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'extensions'
AS $function$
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
  perform public.kl__assert_not_heavy(trim(p_title));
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
$function$;

CREATE OR REPLACE FUNCTION public.kl_create_group(p_name text, p_member_ids uuid[])
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
  -- ユーザー指定のグループ名はメッセージと同じ重度NG検証を通す。
  -- 自動名（表示名の連結）は既に公開済みの表示名のみで構成されるため対象外
  if v_name <> '' then
    perform public.kl__assert_not_heavy(v_name);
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
$function$;

CREATE OR REPLACE FUNCTION public.kl_rename_group(p_group uuid, p_name text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
  perform public.kl__assert_not_heavy(v_name);
  update public.kl_groups set name = v_name where id = p_group;
  return public.kl__group_view(p_group);
end;
$function$;

-- ===== G32: 無効化・所有剥奪・有料化されたアイコンの装着残留 =====
-- 資格判定：active かつ（free／win条件達成／coin等は所有行あり）。
-- win は所有行があっても勝利数条件を満たさなければ資格なし
-- （kl_set_icon が条件達成時に所有行を入れるため、条件引き上げ時に
--   所有行だけで残らないようにする）。
create or replace function public.kl__reset_unentitled_icon(p_icon_key text)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  update public.profiles p
     set icon_key = 'wolf'
    from public.icons i
   where i.key = p_icon_key
     and p.icon_key = i.key
     and not (
       i.active and (
         i.tier = 'free'
         or (i.tier = 'win' and p.wordwolf_wins >= coalesce(i.win_threshold, 0))
         or (i.tier not in ('free', 'win') and exists (
               select 1 from public.user_icons ui
                where ui.user_id = p.id and ui.icon_key = i.key))
       )
     );
end;
$function$;

create or replace function public.kl__icons_reset_trigger()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if tg_op = 'DELETE' then
    -- アイコン自体の削除：装着を既定へ戻し、所有記録も消してから消す
    update public.profiles set icon_key = 'wolf' where icon_key = old.key;
    delete from public.user_icons where icon_key = old.key;
    return old;
  end if;
  perform public.kl__reset_unentitled_icon(new.key);
  return new;
end;
$function$;

create or replace function public.kl__user_icons_reset_trigger()
returns trigger
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  perform public.kl__reset_unentitled_icon(old.icon_key);
  return old;
end;
$function$;

revoke all on function public.kl__reset_unentitled_icon(text) from public, anon, authenticated;
revoke all on function public.kl__icons_reset_trigger() from public, anon, authenticated;
revoke all on function public.kl__user_icons_reset_trigger() from public, anon, authenticated;

drop trigger if exists icons_reset_unentitled on public.icons;
create trigger icons_reset_unentitled
  after update of active, tier, win_threshold on public.icons
  for each row execute function public.kl__icons_reset_trigger();

drop trigger if exists icons_delete_reset on public.icons;
create trigger icons_delete_reset
  before delete on public.icons
  for each row execute function public.kl__icons_reset_trigger();

drop trigger if exists user_icons_reset_unentitled on public.user_icons;
create trigger user_icons_reset_unentitled
  after delete on public.user_icons
  for each row execute function public.kl__user_icons_reset_trigger();

-- 既存の装着残留を一掃する（資格のある装着は触らない）
do $do$
declare r record;
begin
  for r in select key from public.icons loop
    perform public.kl__reset_unentitled_icon(r.key);
  end loop;
end;
$do$;

CREATE OR REPLACE FUNCTION public.kl_set_icon(p_icon_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  me uuid := auth.uid();
  cat public.icons%rowtype;
  my_wins integer;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  -- 失効（無効化・有料化）と競合しないようカタログ行を共有ロックする。
  -- 運営側の UPDATE はこのトランザクションの完了を待ち、完了後に
  -- トリガーが資格を再判定して装着を戻す
  select * into cat from public.icons
   where key = p_icon_key and active
   for share;
  if not found then
    raise exception 'ICON_NOT_FOUND: そのアイコンは存在しません' using errcode = 'P0001';
  end if;
  if cat.tier = 'win' then
    select wordwolf_wins into my_wins from public.profiles where id = me;
    if coalesce(my_wins, 0) >= coalesce(cat.win_threshold, 0) then
      insert into public.user_icons (user_id, icon_key) values (me, cat.key)
      on conflict do nothing;
    end if;
  end if;
  if cat.tier <> 'free'
     and not exists (select 1 from public.user_icons ui
                      where ui.user_id = me and ui.icon_key = cat.key
                      for share) then
    raise exception 'ICON_NOT_OWNED: そのアイコンはまだ持っていません' using errcode = 'P0001';
  end if;
  update public.profiles set icon_key = cat.key where id = me;
  return jsonb_build_object('iconKey', cat.key);
end;
$function$;

-- ===== G33: 未完了アカウント掃除の競合 =====
CREATE OR REPLACE FUNCTION public.kl__retention_cleanup()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_n integer;
  v_total integer := 0;
  r record;
  v_birthdate date;
  v_created_at timestamptz;
begin
  -- 既存（0047）：保持期限を過ぎたモデレーションケースの削除
  -- （pending の異議申立てがぶら下がるケースは消さない）
  delete from public.moderation_cases c
   where c.retention_until is not null
     and c.retention_until < now()
     and not exists (
       select 1 from public.appeals a
        where a.penalty_event_id = c.penalty_event_id and a.status = 'pending'
     )
     -- 無期限処分は申立て期限が無いため、判定が確定するまで証拠を消さない
     and not exists (
       select 1 from public.penalty_events e
        where e.id = c.penalty_event_id and e.minutes = -1
          and not exists (
            select 1 from public.appeals a2
             where a2.penalty_event_id = e.id
               and a2.status in ('accepted', 'rejected'))
     );
  get diagnostics v_n = row_count;
  v_total := v_total + v_n;

  -- 追加（0051）：登録未完了のまま30日を過ぎたアカウントの削除
  for r in
    select p.id
      from public.profiles p
     where p.birthdate is null
       and p.created_at < now() - interval '30 days'
  loop
    begin
      -- スナップショット後に年齢確認を完了したアカウントを消さない。
      -- プロフィール行をロックして再読し（kl_set_birthdate の UPDATE と
      -- 直列化する）、DELETE 自体でも条件を再確認する
      select p.birthdate, p.created_at into v_birthdate, v_created_at
        from public.profiles p where p.id = r.id for update;
      if not found or v_birthdate is not null
         or v_created_at >= now() - interval '30 days' then
        continue;
      end if;
      delete from auth.users u
       where u.id = r.id
         and exists (select 1 from public.profiles p
                      where p.id = u.id and p.birthdate is null
                        and p.created_at < now() - interval '30 days');
      get diagnostics v_n = row_count;
      v_total := v_total + v_n;
    exception when foreign_key_violation then
      null; -- 対戦記録等から参照されている場合は見送る
    end;
  end loop;

  -- 削除痕跡の掃除（有効なペナルティが残る間は保持する）
  delete from public.kl_deleted_account_traces
   where deleted_at < now() - interval '180 days'
     and (penalty_until is null or penalty_until < now());

  return v_total;
end;
$function$;

-- ===== G34: コイン台帳の残高記録 =====
CREATE OR REPLACE FUNCTION public.kl_claim_login_bonus()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  me uuid := auth.uid();
  today_jst date := (now() at time zone 'Asia/Tokyo')::date;
  w public.coin_wallets%rowtype;
  amounts int[] := array[50, 50, 50, 50, 100, 100, 100];
  daily int := 0;
  s_days int := 0;
  s_last date := null;
  s_grant int := 0;
  s_day int := null;
  eligible boolean := false;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  perform public.kl__require_birthdate();
  select * into w from public.coin_wallets where user_id = me for update;
  if not found then
    raise exception 'USER_NOT_FOUND: 財布が存在しません' using errcode = 'P0001';
  end if;

  if w.last_login_bonus_date is distinct from today_jst then
    daily := 10;
  end if;

  select days_claimed, last_claim_date into s_days, s_last
    from public.kl_starter_bonus where user_id = me;
  select exists (
    select 1 from public.profiles p
     where p.id = me
       and p.created_at >= '2026-11-26T00:00:00+09'::timestamptz
  ) into eligible;
  if eligible and coalesce(s_days, 0) < 7 and s_last is distinct from today_jst then
    s_day := coalesce(s_days, 0) + 1;
    s_grant := amounts[s_day];
  end if;

  if daily = 0 and s_grant = 0 then
    return jsonb_build_object('claimed', false, 'amount', 0,
      'starterAmount', 0, 'starterDay', null,
      'starterDaysClaimed', coalesce(s_days, 0),
      'freeBalance', w.free_balance, 'paidBalance', w.paid_balance);
  end if;

  -- 付与ごとに財布更新→台帳記録を分ける。まとめて更新してから
  -- 2行記録すると、台帳の before/after が両行とも最終残高基準になり
  -- 残高の推移を再構成できなくなる（G34）
  if daily > 0 then
    update public.coin_wallets
       set free_balance = free_balance + daily,
           last_login_bonus_date = today_jst
     where user_id = me
     returning * into w;
    insert into public.coin_ledger (user_id, delta_free, reason)
    values (me, daily, 'daily_login');
  end if;
  if s_grant > 0 then
    update public.coin_wallets
       set free_balance = free_balance + s_grant
     where user_id = me
     returning * into w;
    insert into public.coin_ledger (user_id, delta_free, reason)
    values (me, s_grant, 'starter_login');
    insert into public.kl_starter_bonus (user_id, days_claimed, last_claim_date, updated_at)
    values (me, s_day, today_jst, now())
    on conflict (user_id) do update
      set days_claimed = excluded.days_claimed,
          last_claim_date = excluded.last_claim_date,
          updated_at = now();
  end if;

  return jsonb_build_object('claimed', true, 'amount', daily,
    'starterAmount', s_grant, 'starterDay', s_day,
    'starterDaysClaimed', coalesce(s_day, s_days),
    'freeBalance', w.free_balance, 'paidBalance', w.paid_balance);
end;
$function$;

-- ===== G35: 通報者trust稼ぎ防止（当事者確認） =====
CREATE OR REPLACE FUNCTION public.kl_report(p_target_kind text, p_target_ref uuid, p_target_user uuid, p_reason text, p_detail text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  me uuid := auth.uid();
  v_target_user uuid := p_target_user;
  v_blocked timestamptz;
  v_today integer;
  v_ref uuid := p_target_ref;
  v_snapshot text;
  v_recipient uuid;
  v_room_id uuid;
  v_group_id uuid;
  v_game_id uuid;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  if p_target_kind not in ('user', 'dm_message', 'room_message', 'game_message', 'group_message') then
    raise exception 'INVALID_TARGET: 通報対象が不正です' using errcode = 'P0001';
  end if;
  if p_reason is null or length(trim(p_reason)) = 0 or length(p_reason) > 200
     or (p_detail is not null and length(p_detail) > 1000) then
    raise exception 'INVALID_REASON: 理由を入力してください' using errcode = 'P0001';
  end if;

  -- 同一通報者の同時通報で24時間重複防止・1日上限を競合回避できないよう直列化
  perform pg_advisory_xact_lock(hashtextextended('kl_report:' || me::text, 0));
  perform public.kl__ensure_reporter_stats(me);
  select report_blocked_until into v_blocked from public.reporter_stats where user_id = me;
  if v_blocked is not null and v_blocked > now() then
    raise exception 'REPORT_BLOCKED: 通報機能の利用が制限されています' using errcode = 'P0001';
  end if;

  -- 対象コンテンツから投稿者と通報時点の本文（証拠）を引く。
  -- user 通報は呼び出し側の p_target_ref を信用せず対象ユーザーへ正規化し、
  -- 表示名＋自己紹介を通報時点で固定する（判定前に戻して回避できない）。
  if p_target_kind = 'user' then
    select id,
           display_name || case when coalesce(bio, '') <> '' then ' / ' || bio else '' end
      into v_target_user, v_snapshot
    from public.profiles where id = p_target_user;
    v_ref := v_target_user;
  elsif p_target_kind = 'dm_message' then
    select sender_id, recipient_id, body into v_target_user, v_recipient, v_snapshot
      from public.dm_messages where id = p_target_ref;
  elsif p_target_kind = 'room_message' then
    select sender_id, room_id, body into v_target_user, v_room_id, v_snapshot
      from public.ww_room_messages where id = p_target_ref;
  elsif p_target_kind = 'game_message' then
    select sender_id, game_id, body into v_target_user, v_game_id, v_snapshot
      from public.ww_messages where id = p_target_ref;
  elsif p_target_kind = 'group_message' then
    select sender_id, group_id, body into v_target_user, v_group_id, v_snapshot
      from public.kl_group_messages where id = p_target_ref;
  end if;
  if v_target_user is null then
    raise exception 'TARGET_NOT_FOUND: 対象が見つかりません' using errcode = 'P0001';
  end if;
  if v_target_user = me then
    raise exception 'CANNOT_REPORT_SELF: 自分の投稿は通報できません' using errcode = 'P0001';
  end if;

  -- メッセージ通報は当事者・メンバーだけ（IDを知っているだけの第三者が
  -- 通報を積んで暫定非表示や trust 稼ぎに使えないようにする。G35）。
  -- ゲームはセット参加者（離脱後も当事者）、待機室・グループは現メンバー
  if p_target_kind = 'dm_message' and me is distinct from v_recipient then
    raise exception 'REPORT_NOT_VISIBLE: この投稿は通報できません' using errcode = 'P0001';
  elsif p_target_kind = 'room_message' and not exists (
    select 1 from public.room_members m
     where m.room_id = v_room_id and m.user_id = me) then
    raise exception 'REPORT_NOT_VISIBLE: この投稿は通報できません' using errcode = 'P0001';
  elsif p_target_kind = 'game_message' and not exists (
    select 1 from public.ww_games g
      join public.ww_sets st on st.id = g.set_id
     where g.id = v_game_id and me = any (st.player_ids)) then
    raise exception 'REPORT_NOT_VISIBLE: この投稿は通報できません' using errcode = 'P0001';
  elsif p_target_kind = 'group_message' and not exists (
    select 1 from public.kl_group_members gm
     where gm.group_id = v_group_id and gm.user_id = me) then
    raise exception 'REPORT_NOT_VISIBLE: この投稿は通報できません' using errcode = 'P0001';
  end if;

  -- 同一通報者→同一対象は24時間に1回まで／1日20件まで（§3.2）
  if exists (
    select 1 from public.reports
    where reporter_id = me and target_kind = p_target_kind
      and created_at > now() - interval '24 hours'
      and case when p_target_kind = 'user' then
            target_user_id = v_target_user
            and (target_snapshot is not distinct from v_snapshot
                 or target_snapshot is null)
          else target_ref is not distinct from v_ref end
  ) then
    raise exception 'ALREADY_REPORTED: この対象は通報済みです' using errcode = 'P0001';
  end if;
  select count(*) into v_today from public.reports
  where reporter_id = me and created_at > now() - interval '24 hours';
  if v_today >= 20 then
    raise exception 'REPORT_LIMIT: 通報は1日20件までです' using errcode = 'P0001';
  end if;

  insert into public.reports
    (reporter_id, target_user_id, target_kind, target_ref, reason, detail, target_snapshot)
  values (me, v_target_user, p_target_kind, v_ref, trim(p_reason), p_detail, v_snapshot);
  update public.reporter_stats
  set reports_total = reports_total + 1, updated_at = now()
  where user_id = me;

  -- 受付DM（§5.4。即時）
  perform public.kl__send_system_dm(me,
    '通報ありがとうございます。内容を確認し、ルールに違反している場合は対応します。確認には少し時間がかかることがあります。');

  return jsonb_build_object('ok', true);
end;
$function$;

CREATE OR REPLACE FUNCTION public.kl__finalize_case(p_case_id uuid, p_scores jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  c public.moderation_cases;
  s jsonb := coalesce(p_scores -> 'scores', '{}'::jsonb);
  f jsonb := coalesce(p_scores -> 'flagged', '{}'::jsonb);
  v_sm numeric := coalesce((s ->> 'sexual/minors')::numeric, 0);
  v_ht numeric := coalesce((s ->> 'harassment/threatening')::numeric, 0);
  v_hat numeric := coalesce((s ->> 'hate/threatening')::numeric, 0);
  v_vg numeric := coalesce((s ->> 'violence/graphic')::numeric, 0);
  v_har numeric := coalesce((s ->> 'harassment')::numeric, 0);
  v_hate numeric := coalesce((s ->> 'hate')::numeric, 0);
  v_sex numeric := coalesce((s ->> 'sexual')::numeric, 0);
  v_flag_minors boolean := coalesce((f ->> 'sexual/minors')::boolean, false);
  v_ng_heavy boolean;
  v_severe boolean;
  v_instant boolean;
  v_mid boolean;
  v_line_main numeric;
  v_flow boolean := false;
  v_flow_siblings integer := 0;
  v_thread text;
  v_is_message boolean;
  v_was_hidden boolean := false;
  v_newly_hidden boolean := false;
  v_reason_label text;
  v_surface_label text;
  v_episodes integer;
  v_pen jsonb;
  v_outcome text;  -- upheld / dismissed
  r_id uuid;
  v_reporter uuid;
  v_key text;
  v_dup_outcome text;
  v_other_active boolean := false;
  v_confirmed boolean := false;  -- 警告・処分が確定した場合だけ true（G35）
begin
  -- 同時 finalize の二重適用を防ぐ（ケース行を原子的に claim）
  select * into c from public.moderation_cases where id = p_case_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'CASE_NOT_FOUND');
  end if;
  if c.decision not in ('pending', 'hidden') or c.scored_at is not null then
    return jsonb_build_object('ok', true, 'skipped', true);
  end if;

  v_key := coalesce(c.content_key,
    public.kl__moderation_content_key(c.surface, c.target_ref, c.target_user_id, c.snapshot_text));

  -- 対象アカウント削除済み（target_user_id NULL）：罰を与えず閉じて
  -- バッチ先頭に詰まらせない。通報者の trust も動かさない。
  if c.target_user_id is null then
    update public.moderation_cases
    set decision = 'dismissed', decision_reason = 'target_deleted',
        moderation_scores = p_scores, scored_at = now(),
        retention_until = now() + interval '90 days', decided_at = now(),
        content_key = coalesce(content_key, v_key)
    where id = c.id;
    update public.reports set status = 'dismissed' where id = any(c.report_ids);
    if v_key is not null then
      insert into public.moderation_content_keys (content_key, outcome)
      values (v_key, 'dismissed') on conflict (content_key) do nothing;
    end if;
    return jsonb_build_object('ok', true, 'outcome', 'dismissed', 'closed', 'target_deleted');
  end if;

  -- 同一コンテンツの判定済みケース／判定記録がある重複ケースは、
  -- 新規の処分・trust・非表示解除を一切生まさずに閉じる。
  select case when x.decision = 'dismissed' then 'dismissed' else 'upheld' end
    into v_dup_outcome
  from public.moderation_cases x
  where x.id <> c.id
    and (x.scored_at is not null or x.decision in ('warned', 'penalized', 'dismissed'))
    and ((v_key is not null and x.content_key = v_key)
      or (c.surface <> 'profile' and c.target_ref is not null
          and x.surface = c.surface and x.target_ref = c.target_ref)
      or (c.surface = 'profile'
          and x.surface = 'profile' and x.target_user_id = c.target_user_id
          and x.snapshot_text is not distinct from c.snapshot_text))
  order by x.decided_at asc nulls last, x.created_at asc
  limit 1;
  if v_dup_outcome is null and v_key is not null then
    select outcome into v_dup_outcome from public.moderation_content_keys
    where content_key = v_key;
  end if;
  if v_dup_outcome is not null then
    update public.moderation_cases
    set decision = 'dismissed', decision_reason = 'duplicate_of_decided',
        moderation_scores = p_scores, scored_at = now(),
        retention_until = now() + interval '90 days', decided_at = now()
    where id = c.id;
    update public.reports set status = v_dup_outcome where id = any(c.report_ids);
    return jsonb_build_object('ok', true, 'outcome', v_dup_outcome, 'duplicate', true);
  end if;

  -- 同一対象の別ケース finalize と処分階段・エピソード上限を直列化
  perform 1 from public.profiles where id = c.target_user_id for update;

  v_ng_heavy := coalesce(c.ng_hits @> '["heavy"]'::jsonb, false);
  v_severe := v_flag_minors or v_sm >= 0.3 or v_ht >= 0.7 or v_hat >= 0.7;
  -- DM だけ確定ラインを 0.75 に緩和（0042）
  v_line_main := case when c.surface = 'dm' then 0.75 else 0.85 end;
  v_instant := v_severe or v_vg >= 0.7
    or v_har >= v_line_main or v_hate >= v_line_main or v_sex >= v_line_main;
  v_mid := not v_instant
    and (greatest(v_har, v_hate, v_sex, v_ht, v_hat, v_vg) >= 0.6 or v_ng_heavy);
  v_is_message := c.surface in ('dm', 'room', 'game', 'group');
  v_surface_label := case c.surface when 'dm' then 'DM' when 'room' then '待機室チャット'
    when 'group' then 'グループチャット' else '対戦チャット' end;
  v_reason_label := case
    when v_sm >= 0.3 or v_flag_minors then '未成年者が関わる性的表現'
    when v_ht >= 0.6 or v_hat >= 0.6 then '脅迫'
    when v_har >= v_hate and v_har >= v_sex then '嫌がらせ・暴言'
    when v_hate >= v_sex then '差別的な発言'
    when v_sex >= 0.3 then '性的な発言'
    when v_vg >= 0.6 then '過激な暴力表現'
    else '不適切な発言' end;

  -- 現在の非表示状態
  if c.surface = 'dm' then
    select hidden_at is not null into v_was_hidden from public.dm_messages where id = c.target_ref;
  elsif c.surface = 'room' then
    select hidden_at is not null into v_was_hidden from public.ww_room_messages where id = c.target_ref;
  elsif c.surface = 'game' then
    select hidden_at is not null into v_was_hidden from public.ww_messages where id = c.target_ref;
  elsif c.surface = 'group' then
    select hidden_at is not null into v_was_hidden from public.kl_group_messages where id = c.target_ref;
  end if;
  v_was_hidden := coalesce(v_was_hidden, false);

  update public.moderation_cases
  set moderation_scores = p_scores, scored_at = now()
  where id = c.id;

  -- ===== 流れ判定の下調べ（中間帯のときだけ） =====
  if not v_instant and v_mid and v_is_message then
    v_thread := public.kl__case_thread_key(c.surface, c.target_ref);
    if v_thread is not null then
      select count(distinct x.target_ref) into v_flow_siblings
      from public.moderation_cases x
      where x.target_user_id = c.target_user_id
        and x.id <> c.id
        and x.target_ref is distinct from c.target_ref
        and x.surface = c.surface
        and x.created_at > now() - interval '7 days'
        and x.scored_at is not null
        and x.decision in ('dismissed', 'hidden')
        and coalesce(x.decision_reason, '') <> 'flow_counted'
        and public.kl__case_thread_key(x.surface, x.target_ref) = v_thread
        and (greatest(
              coalesce((x.moderation_scores -> 'scores' ->> 'harassment')::numeric, 0),
              coalesce((x.moderation_scores -> 'scores' ->> 'hate')::numeric, 0),
              coalesce((x.moderation_scores -> 'scores' ->> 'sexual')::numeric, 0),
              coalesce((x.moderation_scores -> 'scores' ->> 'harassment/threatening')::numeric, 0),
              coalesce((x.moderation_scores -> 'scores' ->> 'hate/threatening')::numeric, 0),
              coalesce((x.moderation_scores -> 'scores' ->> 'violence/graphic')::numeric, 0)
            ) >= 0.6
          or coalesce(x.ng_hits @> '["heavy"]'::jsonb, false));
      v_flow := v_flow_siblings >= 2;  -- 自分を含めて3件
    end if;
  end if;

  if v_instant then
    -- ===== 違反確定（§1.5） =====
    if v_is_message and not v_was_hidden then
      if c.surface = 'dm' then
        update public.dm_messages set hidden_at = now() where id = c.target_ref and hidden_at is null;
      elsif c.surface = 'room' then
        update public.ww_room_messages set hidden_at = now() where id = c.target_ref and hidden_at is null;
      elsif c.surface = 'game' then
        update public.ww_messages set hidden_at = now() where id = c.target_ref and hidden_at is null;
      elsif c.surface = 'group' then
        update public.kl_group_messages set hidden_at = now() where id = c.target_ref and hidden_at is null;
      end if;
      v_newly_hidden := found;
    end if;
    if v_newly_hidden then
      perform public.kl__send_system_dm(c.target_user_id,
        'あなたの投稿がルールに違反する可能性があるため、他のユーザーから見えない状態にしました。' || chr(10) || chr(10)
        || '対象：' || v_surface_label || chr(10) || chr(10)
        || '確認の結果、違反が認められた場合は利用制限の対象になります。違反が確認されなかった場合、表示は自動的に戻ります。');
    end if;

    -- エピソード上限（同一面・24時間で最大2件まで数える）
    select count(*) into v_episodes
    from public.moderation_cases
    where target_user_id = c.target_user_id and surface = c.surface
      and decision in ('warned', 'penalized')
      and decided_at > now() - interval '24 hours';

    if v_episodes >= 2 then
      update public.moderation_cases
      set decision = 'hidden', decision_reason = 'episode_cap',
          retention_until = now() + interval '180 days', decided_at = now()
      where id = c.id;
    else
      v_pen := public.kl__apply_harassment_penalty(c.target_user_id, v_severe, v_reason_label, c.id);
      v_confirmed := true;
      update public.moderation_cases
      set decision = case when v_pen ->> 'action' = 'warning' then 'warned' else 'penalized' end,
          decision_reason = 'score:confirmed' || case when v_severe then ':severe' else '' end
            || case when c.surface = 'dm' then ':dm' else '' end,
          severe = v_severe,
          penalty_event_id = (v_pen ->> 'eventId')::uuid,
          retention_until = now() + case when v_severe then interval '3 years' else interval '1 year' end,
          decided_at = now()
      where id = c.id;
    end if;
    v_outcome := 'upheld';

  elsif v_flow then
    -- ===== 流れ判定で違反確定（0042） =====
    if not v_was_hidden then
      if c.surface = 'dm' then
        update public.dm_messages set hidden_at = now() where id = c.target_ref and hidden_at is null;
      elsif c.surface = 'room' then
        update public.ww_room_messages set hidden_at = now() where id = c.target_ref and hidden_at is null;
      elsif c.surface = 'game' then
        update public.ww_messages set hidden_at = now() where id = c.target_ref and hidden_at is null;
      elsif c.surface = 'group' then
        update public.kl_group_messages set hidden_at = now() where id = c.target_ref and hidden_at is null;
      end if;
      v_newly_hidden := found;
    end if;
    if v_newly_hidden then
      perform public.kl__send_system_dm(c.target_user_id,
        'あなたの投稿がルールに違反する可能性があるため、他のユーザーから見えない状態にしました。' || chr(10) || chr(10)
        || '対象：' || v_surface_label || chr(10) || chr(10)
        || '確認の結果、違反が認められた場合は利用制限の対象になります。違反が確認されなかった場合、表示は自動的に戻ります。');
    end if;

    select count(*) into v_episodes
    from public.moderation_cases
    where target_user_id = c.target_user_id and surface = c.surface
      and decision in ('warned', 'penalized')
      and decided_at > now() - interval '24 hours';

    if v_episodes >= 2 then
      update public.moderation_cases
      set decision = 'hidden', decision_reason = 'episode_cap',
          retention_until = now() + interval '180 days', decided_at = now()
      where id = c.id;
    else
      v_pen := public.kl__apply_harassment_penalty(c.target_user_id, false, v_reason_label, c.id);
      v_confirmed := true;
      update public.moderation_cases
      set decision = case when v_pen ->> 'action' = 'warning' then 'warned' else 'penalized' end,
          decision_reason = 'flow:accumulated',
          severe = false,
          penalty_event_id = (v_pen ->> 'eventId')::uuid,
          retention_until = now() + interval '1 year',
          decided_at = now()
      where id = c.id;
      -- 数えた過去ケースは再カウントしない
      update public.moderation_cases x
      set decision_reason = 'flow_counted'
      where x.target_user_id = c.target_user_id
        and x.id <> c.id
        and x.target_ref is distinct from c.target_ref
        and x.surface = c.surface
        and x.created_at > now() - interval '7 days'
        and x.scored_at is not null
        and x.decision in ('dismissed', 'hidden')
        and coalesce(x.decision_reason, '') <> 'flow_counted'
        and public.kl__case_thread_key(x.surface, x.target_ref) = v_thread
        and (greatest(
              coalesce((x.moderation_scores -> 'scores' ->> 'harassment')::numeric, 0),
              coalesce((x.moderation_scores -> 'scores' ->> 'hate')::numeric, 0),
              coalesce((x.moderation_scores -> 'scores' ->> 'sexual')::numeric, 0),
              coalesce((x.moderation_scores -> 'scores' ->> 'harassment/threatening')::numeric, 0),
              coalesce((x.moderation_scores -> 'scores' ->> 'hate/threatening')::numeric, 0),
              coalesce((x.moderation_scores -> 'scores' ->> 'violence/graphic')::numeric, 0)
            ) >= 0.6
          or coalesce(x.ng_hits @> '["heavy"]'::jsonb, false));
    end if;
    v_outcome := 'upheld';

  elsif v_mid and c.report_weight >= 3.0 and v_is_message then
    -- ===== 中間帯＋重み：仮非表示を維持（§1.4） =====
    if not v_was_hidden then
      if c.surface = 'dm' then
        update public.dm_messages set hidden_at = now() where id = c.target_ref and hidden_at is null;
      elsif c.surface = 'room' then
        update public.ww_room_messages set hidden_at = now() where id = c.target_ref and hidden_at is null;
      elsif c.surface = 'game' then
        update public.ww_messages set hidden_at = now() where id = c.target_ref and hidden_at is null;
      elsif c.surface = 'group' then
        update public.kl_group_messages set hidden_at = now() where id = c.target_ref and hidden_at is null;
      end if;
      v_newly_hidden := found;
    end if;
    if v_newly_hidden then
      perform public.kl__send_system_dm(c.target_user_id,
        'あなたの投稿がルールに違反する可能性があるため、他のユーザーから見えない状態にしました。' || chr(10) || chr(10)
        || '対象：' || v_surface_label || chr(10) || chr(10)
        || '確認の結果、違反が認められた場合は利用制限の対象になります。違反が確認されなかった場合、表示は自動的に戻ります。');
    end if;
    update public.moderation_cases
    set decision = 'hidden', decision_reason = 'provisional:score_band+weight>=3.0',
        retention_until = now() + interval '180 days', decided_at = now()
    where id = c.id;
    v_outcome := 'upheld';

  else
    -- ===== 却下：仮非表示は自動で戻す（§1.4） =====
    -- 同じコンテンツに有効な別ケース（未判定／非表示維持／処分済み）が
    -- 残っている間は戻さない
    select exists (
      select 1 from public.moderation_cases x
      where x.id <> c.id
        and ((v_key is not null and x.content_key = v_key)
          or (c.target_ref is not null and x.surface = c.surface
              and x.target_ref = c.target_ref))
        and (x.decision in ('hidden', 'warned', 'penalized')
             or (x.decision = 'pending' and x.scored_at is null))
    ) into v_other_active;
    if v_was_hidden and not v_other_active then
      if c.surface = 'dm' then
        update public.dm_messages set hidden_at = null where id = c.target_ref;
      elsif c.surface = 'room' then
        update public.ww_room_messages set hidden_at = null where id = c.target_ref;
      elsif c.surface = 'game' then
        update public.ww_messages set hidden_at = null where id = c.target_ref;
      elsif c.surface = 'group' then
        update public.kl_group_messages set hidden_at = null where id = c.target_ref;
      end if;
    end if;
    update public.moderation_cases
    set decision = 'dismissed', decision_reason = 'score:below_threshold',
        retention_until = now() + interval '90 days', decided_at = now()
    where id = c.id;
    v_outcome := 'dismissed';
  end if;

  -- ===== 通報の確定＋通報者への反映（§3.1／§3.4／U6） =====
  update public.reports set status = v_outcome where id = any(c.report_ids);

  for v_reporter in
    select distinct reporter_id from public.reports where id = any(c.report_ids)
  loop
    perform public.kl__ensure_reporter_stats(v_reporter);
    perform 1 from public.reporter_stats where user_id = v_reporter for update;
    if v_outcome = 'upheld' and v_confirmed then
      -- trust が上がるのは警告・処分が確定した場合だけ。暫定非表示や
      -- episode_cap は確定違反ではないため、結託通報で trust を
      -- 稼いで非表示の重み閾値を下げる経路を塞ぐ（G35）
      update public.reporter_stats
      set reports_upheld = reports_upheld + 1,
          trust_score = least(2.0, trust_score + 0.1), updated_at = now()
      where user_id = v_reporter;
      perform public.kl__send_system_dm(v_reporter,
        '以前通報いただいた件について、ルール違反を確認し、対応しました。ご協力ありがとうございました。' || chr(10)
        || '※対応の詳しい内容はお伝えできません。');
    elsif v_outcome = 'upheld' then
      perform public.kl__send_system_dm(v_reporter,
        '以前通報いただいた件について、確認のうえ対応しました。ご協力ありがとうございました。' || chr(10)
        || '※対応の詳しい内容はお伝えできません。');
    else
      update public.reporter_stats
      set reports_dismissed = reports_dismissed + 1,
          trust_score = greatest(0.2, trust_score - 0.2), updated_at = now()
      where user_id = v_reporter;
      perform public.kl__send_system_dm(v_reporter,
        '以前通報いただいた件を確認しましたが、ルール違反は確認できませんでした。引き続き気になることがあれば、遠慮なく通報してください。');
      -- 虚偽通報への警告（U6：処分階段には乗せない）
      declare
        st public.reporter_stats;
      begin
        select * into st from public.reporter_stats where user_id = v_reporter;
        if st.abuse_warned_at is null
           and (st.reports_dismissed >= 10 or st.trust_score < 0.3) then
          update public.reporter_stats
          set abuse_warned_at = now(), abuse_warned_dismissed = st.reports_dismissed
          where user_id = v_reporter;
          perform public.kl__send_system_dm(v_reporter,
            'あなたの通報を複数回確認しましたが、ルール違反は確認できませんでした。' || chr(10) || chr(10)
            || '通報は、みんなが安心して遊べる環境を守るための仕組みです。事実と異なる通報や、特定の人への嫌がらせ目的の通報が続く場合、通報機能の利用を制限することがあります。');
        elsif st.abuse_warned_at is not null
           and st.reports_dismissed - coalesce(st.abuse_warned_dismissed, 0) >= 10
           and (st.report_blocked_until is null or st.report_blocked_until < now()) then
          update public.reporter_stats
          set report_blocked_until = now() + interval '30 days',
              abuse_warned_dismissed = st.reports_dismissed
          where user_id = v_reporter;
        end if;
      end;
    end if;
  end loop;

  -- 判定記録（ケース本体が保持期限で消えた後も再通報で再処分しない）
  if v_key is not null then
    insert into public.moderation_content_keys (content_key, outcome)
    values (v_key, v_outcome) on conflict (content_key) do nothing;
    update public.moderation_cases
    set content_key = coalesce(content_key, v_key) where id = c.id;
  end if;

  return jsonb_build_object('ok', true, 'outcome', v_outcome,
    'severe', v_severe, 'instant', v_instant, 'mid', v_mid, 'flow', v_flow);
end;
$function$;

-- ===== G27: ゲーム進行の競合と離脱・放置判定 =====
CREATE OR REPLACE FUNCTION public.ww_post_message(p_game uuid, p_body text)
 RETURNS ww_messages
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  me uuid := auth.uid();
  game public.ww_games%rowtype;
  msg public.ww_messages%rowtype;
begin
  perform public.kl__require_birthdate();
  -- フェーズ遷移（ww_advance/ww_sweep/投票解決）と同じゲーム行ロックを
  -- 取ってから窓判定する。締め切り直前の投稿が投票フェーズへ
  -- 滑り込む競合を防ぐ（G27）
  select * into game from public.ww_games where id = p_game for update;
  if not found then
    raise exception 'GAME_NOT_FOUND: ゲームが存在しません' using errcode = 'P0001';
  end if;
  if not (exists (select 1 from public.ww_sets s where s.id = game.set_id and me = any (s.player_ids))) then
    raise exception 'NOT_A_PLAYER: このゲームの参加者ではありません' using errcode = 'P0001';
  end if;
  -- ルームを離れたプレイヤーは古い player_ids では操作できない（G27）
  if not exists (select 1 from public.room_members m
                  where m.room_id = game.room_id and m.user_id = me) then
    raise exception 'NOT_A_MEMBER: このルームに参加していません' using errcode = 'P0001';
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
$function$;

CREATE OR REPLACE FUNCTION public.ww_cast_vote(p_game uuid, p_target uuid DEFAULT NULL::uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  me uuid := auth.uid();
  game public.ww_games%rowtype;
  player_count integer;
begin
  perform public.kl__require_birthdate();
  select * into game from public.ww_games where id = p_game for update;
  if not found then
    raise exception 'GAME_NOT_FOUND: ゲームが存在しません' using errcode = 'P0001';
  end if;
  select array_length(s.player_ids, 1) into player_count
    from public.ww_sets s where s.id = game.set_id;
  if not (exists (select 1 from public.ww_sets s where s.id = game.set_id and me = any (s.player_ids))) then
    raise exception 'NOT_A_PLAYER: このゲームの参加者ではありません' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.room_members m
                  where m.room_id = game.room_id and m.user_id = me) then
    raise exception 'NOT_A_MEMBER: このルームに参加していません' using errcode = 'P0001';
  end if;
  perform public.ww__require_window(game, array['voting']);
  if exists (select 1 from public.ww_votes
              where game_id = p_game and vote_round = game.vote_round and voter_id = me) then
    raise exception 'ALREADY_SUBMITTED: すでに投票済みです' using errcode = 'P0001';
  end if;
  if p_target is not null then
    if not (exists (select 1 from public.ww_sets s where s.id = game.set_id and p_target = any (s.player_ids))) then
      raise exception 'UNKNOWN_PLAYER: 投票先が存在しません' using errcode = 'P0001';
    end if;
    if p_target = me then
      raise exception 'INVALID_TARGET: 自分には投票できません' using errcode = 'P0001';
    end if;
  end if;
  insert into public.ww_votes (game_id, vote_round, voter_id, target_id)
  values (p_game, game.vote_round, me, p_target);
  update public.ww_games set votes_cast = votes_cast + 1
   where id = p_game returning * into game;
  -- 全員投票が揃ったら締め切りを待たずに早期解決する
  if game.votes_cast >= player_count then
    perform public.ww__resolve_vote(game);
  end if;
  return jsonb_build_object('ok', true, 'votesCast', game.votes_cast);
end;
$function$;

CREATE OR REPLACE FUNCTION public.ww_submit_reversal(p_game uuid, p_choice text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  me uuid := auth.uid();
  game public.ww_games%rowtype;
  sec public.ww_game_secrets%rowtype;
  correct boolean;
begin
  perform public.kl__require_birthdate();
  select * into game from public.ww_games where id = p_game for update;
  if not found then
    raise exception 'GAME_NOT_FOUND: ゲームが存在しません' using errcode = 'P0001';
  end if;
  perform public.ww__require_window(game, array['reversal']);
  if me <> game.exiled_id then
    raise exception 'NOT_EXILED_WOLF: 逆転回答ができるのは追放されたウルフだけです' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.room_members m
                  where m.room_id = game.room_id and m.user_id = me) then
    raise exception 'NOT_A_MEMBER: このルームに参加していません' using errcode = 'P0001';
  end if;
  if not (p_choice = any (coalesce(game.reversal_choices, array[]::text[]))) then
    raise exception 'INVALID_CHOICE: 候補の中から選んでください' using errcode = 'P0001';
  end if;
  select * into sec from public.ww_game_secrets where game_id = p_game;
  correct := (p_choice = sec.citizen_topic);
  update public.ww_games
     set reversal_outcome = jsonb_build_object(
           'attempted', true, 'correct', correct, 'timedOut', false)
   where id = p_game;
  perform public.ww__finish(game, case when correct then 'wolves' else 'citizens' end, 'reversal');
  return jsonb_build_object('correct', correct);
end;
$function$;

CREATE OR REPLACE FUNCTION public.ww_advance(p_game uuid, p_expected_version integer)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  me uuid := auth.uid();
  game public.ww_games%rowtype;
  player_count integer;
begin
  select * into game from public.ww_games where id = p_game for update;
  if not found then
    raise exception 'GAME_NOT_FOUND: ゲームが存在しません' using errcode = 'P0001';
  end if;
  if game.phase = 'done' or game.phase_version <> p_expected_version then
    return jsonb_build_object('advanced', false, 'reason', 'already_advanced',
      'phase', game.phase, 'phaseVersion', game.phase_version);
  end if;
  -- 進行合図は参加中メンバーだけ（第三者・離脱者の操作を止める。G27）
  if me is null or not exists (
    select 1 from public.ww_sets s
     where s.id = game.set_id and me = any (s.player_ids)) then
    raise exception 'NOT_A_PLAYER: このゲームの参加者ではありません' using errcode = 'P0001';
  end if;
  if not exists (select 1 from public.room_members m
                  where m.room_id = game.room_id and m.user_id = me) then
    raise exception 'NOT_A_MEMBER: このルームに参加していません' using errcode = 'P0001';
  end if;
  select array_length(s.player_ids, 1) into player_count
    from public.ww_sets s where s.id = game.set_id;
  if game.phase = 'voting' and game.votes_cast >= player_count then
    perform public.ww__resolve_vote(game);
    select * into game from public.ww_games where id = p_game;
    return jsonb_build_object('advanced', true, 'early', true,
      'phase', game.phase, 'phaseVersion', game.phase_version);
  end if;
  if now() < game.phase_deadline_at then
    return jsonb_build_object('advanced', false, 'reason', 'not_yet',
      'phase', game.phase, 'phaseVersion', game.phase_version);
  end if;
  perform public.ww__advance_expired(game);
  select * into game from public.ww_games where id = p_game;
  return jsonb_build_object('advanced', true, 'early', false,
    'phase', game.phase, 'phaseVersion', game.phase_version);
end;
$function$;

create or replace function public.ww__detect_abandons()
returns integer
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  s public.ww_sets%rowtype;
  g public.ww_games%rowtype;
  stale uuid[];
  uid uuid;
  n integer := 0;
  v_private boolean;
begin
  for s in
    select * from public.ww_sets where status = 'running'
  loop
    -- ロック順序はゲーム行→セット行（ww_cast_vote / ww_advance /
    -- 結果期限切れと同じ順序にしてデッドロックを避ける）。
    -- ゲーム行をロックしてから最新フェーズで判定するため、
    -- 直前に確定した結果（result/done）を上書きしない（G27）
    select * into g from public.ww_games
     where set_id = s.id order by game_index desc limit 1
     for update;
    if g.id is null or g.phase in ('result', 'done') then
      -- 結果フェーズ中の離脱は放置扱いしない（結果確認は自由）
      continue;
    end if;
    select * into s from public.ww_sets where id = s.id for update;
    if s.status <> 'running' then
      continue;
    end if;
    if not exists (
      select 1 from public.room_members m
       where m.room_id = s.room_id and m.last_heartbeat_at is not null
    ) then
      continue;
    end if;
    -- 生存判定：メンバーの heartbeat。退室済みは退室イベント時刻から
    -- 120秒の猶予（セット開始時刻を基準にすると、結果直前の離脱や
    -- 長い対戦での離脱が即・放置扱いになってしまう）
    select array_agg(pid) into stale
      from unnest(s.player_ids) as pid
     where coalesce(
             (select m.last_heartbeat_at from public.room_members m
               where m.room_id = s.room_id and m.user_id = pid),
             (select max(e.created_at) from public.room_events e
               where e.room_id = s.room_id and e.actor_id = pid
                 and e.event = 'player_left'),
             s.created_at)
           < now() - interval '120 seconds';
    if stale is null or coalesce(array_length(stale, 1), 0) = 0 then
      continue;
    end if;
    select is_private into v_private from public.rooms where id = s.room_id;
    if coalesce(v_private, false) then
      -- 非公開ルーム：ペナルティなし・強制退室なし（2026-11-30おぎ決定、0070）。
      -- 接続が切れた人がいると対戦は続けられないのでゲームだけ終了し、全員待機室に戻す。
      -- 切れた本人のメンバー行は残す（ロビーの生存確認掃除で自然に外れる）。
      update public.ww_games set winner = null, win_reason = 'aborted'
       where id = g.id;
      perform public.ww__set_phase(g.id, 'done', null);
      perform public.ww__terminate_set(s, array[]::uuid[], g.id, 'abandon');
      n := n + 1;
      continue;
    end if;
    foreach uid in array stale loop
      perform public.kl__apply_penalty(
        uid, 'afk', 'abandon', s.room_id, s.id, g.id, true,
        '対戦中に接続が切れたまま復帰がなかったため、離脱と判定されました。');
    end loop;
    -- 進行中ゲームは無効（勝敗なし）。result は冒頭で除外済みのため
    -- ここで確定済み結果を上書きすることはない
    update public.ww_games set winner = null, win_reason = 'aborted'
     where id = g.id;
    perform public.ww__set_phase(g.id, 'done', null);
    perform public.ww__terminate_set(s, stale, g.id, 'abandon');
    n := n + 1;
  end loop;
  return n;
end;
$function$;

-- ===== G36: 会話一覧の最新集約と履歴ページング =====
-- 会話一覧は全履歴をクライアントへ落とさず、相手／グループごとの
-- 最新1件＋未読数をサーバーで集約する。履歴は最新ページ＋カーソル。
-- 閲覧条件・非表示マスク・ブロック相互非表示・トーク削除は既存の
-- マスク済みビューと kl_conversation_clears をそのまま使う。
create or replace function public.kl_list_dm_conversations(p_limit integer default 100)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public'
as $function$
declare
  me uuid := auth.uid();
  v_limit integer := least(greatest(coalesce(p_limit, 100), 1), 200);
  v_result jsonb;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  with msgs as (
    select m.*,
      case when m.kind in ('system', 'welcome') then 'system'
           when m.sender_id = me then m.recipient_id::text
           else m.sender_id::text end as partner
      from public.kl_dm_messages_v m
  ), visible as (
    select * from msgs m
     where not exists (
       select 1 from public.kl_conversation_clears c
        where c.user_id = me and c.conv_key = m.partner
          and m.created_at < c.cleared_at)
  ), ranked as (
    select v.*,
      row_number() over (partition by v.partner
                         order by v.created_at desc, v.id desc) as rn,
      count(*) filter (where v.recipient_id = me and v.read_at is null)
        over (partition by v.partner) as unread
      from visible v
  ), latest as (
    select * from ranked where rn = 1
     order by created_at desc, id desc
     limit v_limit
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'partnerId', partner,
           'unread', unread,
           'last', jsonb_build_object(
             'id', id,
             'from', case when kind in ('system', 'welcome') then 'system'
                          else sender_id::text end,
             'to', recipient_id,
             'kind', kind,
             'at', floor(extract(epoch from created_at) * 1000)::bigint,
             'body', body,
             'gift', gift_payload,
             'invite', invite_payload))
         order by created_at desc, id desc), '[]'::jsonb)
    into v_result
    from latest;
  return v_result;
end;
$function$;

create or replace function public.kl_list_group_conversations(p_limit integer default 100)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public'
as $function$
declare
  me uuid := auth.uid();
  v_limit integer := least(greatest(coalesce(p_limit, 100), 1), 200);
  v_result jsonb;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  with mine as (
    select group_id, last_read_at, joined_at
      from public.kl_group_members where user_id = me
  ), msgs as (
    select m.*, mine.last_read_at, mine.joined_at
      from public.kl_group_messages_v m
      join mine on mine.group_id = m.group_id
     where not exists (
       select 1 from public.kl_conversation_clears c
        where c.user_id = me and c.conv_key = m.group_id::text
          and m.created_at < c.cleared_at)
  ), ranked as (
    select v.*,
      row_number() over (partition by v.group_id
                         order by v.created_at desc, v.id desc) as rn,
      count(*) filter (
        where v.sender_id is not null and v.sender_id <> me
          and v.created_at > coalesce(v.last_read_at, v.joined_at))
        over (partition by v.group_id) as unread
      from msgs v
  ), latest as (
    select * from ranked where rn = 1
  ), joined as (
    select mine.group_id,
           coalesce(l.unread, 0) as unread,
           l.id, l.sender_id, l.kind, l.body, l.created_at
      from mine
      left join latest l on l.group_id = mine.group_id
     order by l.created_at desc nulls last
     limit v_limit
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'groupId', group_id,
           'unread', unread,
           'last', case when id is null then null else jsonb_build_object(
             'id', id,
             'from', case when kind = 'system' then 'system'
                          else sender_id::text end,
             'kind', kind,
             'body', body,
             'at', floor(extract(epoch from created_at) * 1000)::bigint)
           end)
         order by created_at desc nulls last), '[]'::jsonb)
    into v_result
    from joined;
  return v_result;
end;
$function$;

create or replace function public.kl_dm_history(
  p_other text,
  p_limit integer default 200,
  p_before timestamptz default null,
  p_before_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public'
as $function$
declare
  me uuid := auth.uid();
  v_limit integer := least(greatest(coalesce(p_limit, 200), 1), 200);
  v_other uuid;
  v_result jsonb;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  if p_other is distinct from 'system' then
    if p_other is null or p_other !~ '^[0-9a-fA-F-]{36}$' then
      raise exception 'INVALID_TARGET: 相手が不正です' using errcode = 'P0001';
    end if;
    v_other := p_other::uuid;
  end if;
  with page as (
    select m.*
      from public.kl_dm_messages_v m
     where (case when p_other = 'system'
                 then m.recipient_id = me and m.kind in ('system', 'welcome')
                 else (m.sender_id = me and m.recipient_id = v_other)
                   or (m.sender_id = v_other and m.recipient_id = me)
            end)
       and not exists (
         select 1 from public.kl_conversation_clears c
          where c.user_id = me and c.conv_key = p_other
            and m.created_at < c.cleared_at)
       and (p_before is null
            or (m.created_at, m.id) < (p_before, coalesce(p_before_id,
                  'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)))
     order by m.created_at desc, m.id desc
     limit v_limit
  )
  select coalesce(jsonb_agg(to_jsonb(page) order by created_at asc, id asc),
                  '[]'::jsonb)
    into v_result
    from page;
  return v_result;
end;
$function$;

create or replace function public.kl_group_history(
  p_group uuid,
  p_limit integer default 200,
  p_before timestamptz default null,
  p_before_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path to 'public'
as $function$
declare
  me uuid := auth.uid();
  v_limit integer := least(greatest(coalesce(p_limit, 200), 1), 200);
  v_result jsonb;
begin
  if me is null then
    raise exception 'UNAUTHENTICATED: ログインが必要です' using errcode = 'P0001';
  end if;
  with page as (
    select m.*
      from public.kl_group_messages_v m
     where m.group_id = p_group
       and not exists (
         select 1 from public.kl_conversation_clears c
          where c.user_id = me and c.conv_key = p_group::text
            and m.created_at < c.cleared_at)
       and (p_before is null
            or (m.created_at, m.id) < (p_before, coalesce(p_before_id,
                  'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)))
     order by m.created_at desc, m.id desc
     limit v_limit
  )
  select coalesce(jsonb_agg(to_jsonb(page) order by created_at asc, id asc),
                  '[]'::jsonb)
    into v_result
    from page;
  return v_result;
end;
$function$;

revoke all on function public.kl_list_dm_conversations(integer) from public, anon;
revoke all on function public.kl_list_group_conversations(integer) from public, anon;
revoke all on function public.kl_dm_history(text, integer, timestamptz, uuid) from public, anon;
revoke all on function public.kl_group_history(uuid, integer, timestamptz, uuid) from public, anon;
grant execute on function public.kl_list_dm_conversations(integer) to authenticated;
grant execute on function public.kl_list_group_conversations(integer) to authenticated;
grant execute on function public.kl_dm_history(text, integer, timestamptz, uuid) to authenticated;
grant execute on function public.kl_group_history(uuid, integer, timestamptz, uuid) to authenticated;
