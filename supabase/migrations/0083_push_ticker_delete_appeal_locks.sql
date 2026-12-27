-- 0083: セキュリティ修正バッチ6（G17〜G19・G21・G22・G26残り）
--
-- G17/G18 Push: endpoint許可リスト検証（登録RPC＋トリガー＋Edge再検証）、
--   鍵形式検証、1ユーザー10購読上限、移管は鍵一致が必須、直接INSERT/UPDATE封鎖。
-- G19 Ticker: 公開Broadcastをprivate化（受信のみRLS、送信はサーバーのみ）。
--   表示側は未使用（固定＋運営告知のみ）だが、経路自体を閉じる。
-- G21 試合中削除: 進行中セットを無効終了（勝者・結果・勝利数なし）し、
--   ルームは待機室へ戻してホスト移譲。削除痕跡（メールハッシュ）で
--   ウェルカム再付与抑制（90日）とペナルティ・階段の引き継ぎ。
-- G22 異議申立て: 受理時に残り処分を発生順に積み直して再計算（累積分・
--   無期限化した後続分も正す）。プロフィール行ロック、無期限証拠の保持、
--   シート出力の数式注入エスケープ。
-- G26残り: ww_leave_room とロビー掃除のルーム行ロック。
--
-- 共有関数の責務引き継ぎ（現行定義を本番から取得して差分のみ変更）:
-- - kl_send_gift / ww__finish: private指定への変更のみ。他の責務は不変。
-- - kl_resolve_appeal: トークン照合・原子的遷移・記録行・結果DMは不変。
-- - kl_list_appeals_for_sheet: 出力項目は不変、表示名・理由のエスケープのみ。
-- - kl__retention_cleanup: ケース削除＋未完了アカウント削除は不変、ガード追加。
-- - kl__apply_penalty: 階段・積み増し・履歴・DMは不変、行ロック追加のみ。
-- - ww_leave_room: 退室・ホスト移譲・空ルーム閉鎖・ready再計算は不変。
-- - ww__cleanup_lobby_rooms: 自動解散・ゴースト掃除・空閉鎖・ホスト移譲は不変。
-- - kl_delete_my_account: グループ引き継ぎ・NO ACTION付け替え・配列除去・
--   auth.users削除は不変（進行中セットの配列は記録として保持に変更）。
-- - handle_new_user: プロフィール・財布・台帳・ようこそDMは不変。


-- ===== G17/G18: Push endpoint検証・上限・移管 =====
create or replace function public.kl__push_endpoint_ok(p_endpoint text)
returns boolean
language sql immutable
as $$
  select p_endpoint is not null
     and length(p_endpoint) between 20 and 2048
     and p_endpoint ~ '^https://(fcm\.googleapis\.com|web\.push\.apple\.com|[a-z0-9-]+\.push\.services\.mozilla\.com|[a-z0-9-]+\.notify\.windows\.com)(/[^[:space:]]*)?$'
$$;
revoke all on function public.kl__push_endpoint_ok(text) from public, anon, authenticated;

create or replace function public.kl__push_subscription_guard()
returns trigger
language plpgsql security definer set search_path = public
as $$
begin
  if not public.kl__push_endpoint_ok(new.endpoint) then
    raise exception 'PUSH_ENDPOINT_INVALID: 通知先が不正です' using errcode = 'P0001';
  end if;
  if new.p256dh !~ '^[A-Za-z0-9_-]{80,120}={0,2}$'
     or new.auth !~ '^[A-Za-z0-9_-]{16,64}={0,2}$' then
    raise exception 'PUSH_KEYS_INVALID: 通知鍵が不正です' using errcode = 'P0001';
  end if;
  new.updated_at := now();
  return new;
end;
$$;
revoke all on function public.kl__push_subscription_guard() from public, anon, authenticated;

-- 既存の不正購読（許可リスト外）は送信先にしないため落とす
delete from public.kl_push_subscriptions
 where not public.kl__push_endpoint_ok(endpoint)
    or p256dh !~ '^[A-Za-z0-9_-]{80,120}={0,2}$'
    or auth !~ '^[A-Za-z0-9_-]{16,64}={0,2}$';

drop trigger if exists kl_push_subscription_guard on public.kl_push_subscriptions;
create trigger kl_push_subscription_guard
  before insert or update on public.kl_push_subscriptions
  for each row execute function public.kl__push_subscription_guard();

-- 直接INSERT/UPDATEは封鎖（登録は検証付きRPCのみ）。自分の購読の
-- 閲覧と削除（ログアウト時の解除）は従来どおり
revoke insert, update on public.kl_push_subscriptions from authenticated;
revoke all on public.kl_push_subscriptions from anon;

create or replace function public.kl_save_push_subscription(
  p_endpoint text, p_p256dh text, p_auth text)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
  existing public.kl_push_subscriptions%rowtype;
begin
  if me is null then
    raise exception 'NOT_SIGNED_IN: ログインが必要です' using errcode = 'P0001';
  end if;
  if not public.kl__push_endpoint_ok(p_endpoint) then
    raise exception 'PUSH_ENDPOINT_INVALID: 通知先が不正です' using errcode = 'P0001';
  end if;
  if coalesce(p_p256dh, '') !~ '^[A-Za-z0-9_-]{80,120}={0,2}$'
     or coalesce(p_auth, '') !~ '^[A-Za-z0-9_-]{16,64}={0,2}$' then
    raise exception 'PUSH_KEYS_INVALID: 通知鍵が不正です' using errcode = 'P0001';
  end if;
  -- 同一endpointの付け替え競合と上限判定を直列化
  perform pg_advisory_xact_lock(hashtextextended('kl_push_ep:' || p_endpoint, 0));
  perform pg_advisory_xact_lock(hashtextextended('kl_push_user:' || me::text, 0));
  select * into existing from public.kl_push_subscriptions
   where endpoint = p_endpoint for update;
  if found and existing.user_id <> me
     and (existing.p256dh <> p_p256dh or existing.auth <> p_auth) then
    -- 端末所持の証拠（既存の鍵との一致）なしに他人の購読は消せない
    raise exception 'PUSH_SUBSCRIPTION_OWNED: この通知先は登録できません'
      using errcode = 'P0001';
  end if;
  delete from public.kl_push_subscriptions where endpoint = p_endpoint;
  insert into public.kl_push_subscriptions (user_id, endpoint, p256dh, auth)
  values (me, p_endpoint, p_p256dh, p_auth);
  -- 1ユーザー10購読まで（古いものから落とす）
  delete from public.kl_push_subscriptions
   where user_id = me
     and id in (select id from public.kl_push_subscriptions
                 where user_id = me
                 order by created_at desc, id desc offset 10);
end;
$$;
revoke all on function public.kl_save_push_subscription(text, text, text) from public, anon;
grant execute on function public.kl_save_push_subscription(text, text, text) to authenticated;


-- ===== G19: Ticker private化（受信のみ・送信はサーバーのみ） =====
drop policy if exists "kl-ticker private broadcast read" on realtime.messages;
create policy "kl-ticker private broadcast read"
  on realtime.messages
  for select
  to authenticated
  using (realtime.topic() = 'kl-ticker' and extension = 'broadcast');
-- 送信（INSERT）ポリシーは作らない＝クライアントからは放送できない
revoke all on public.kl_ticker_events from public, anon, authenticated;
drop policy if exists kl_ticker_events_select on public.kl_ticker_events;

CREATE OR REPLACE FUNCTION public.kl_send_gift(p_to uuid, p_gift_key text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
      || g.name || '』をプレゼントしました！'), 'event', 'kl-ticker', true);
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
$function$
;

CREATE OR REPLACE FUNCTION public.ww__finish(p_game ww_games, p_winner text, p_reason text)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  sec public.ww_game_secrets%rowtype;
  ids uuid[];
  pid uuid;
  is_wolf boolean;
  won boolean;
  v_wins integer;
  v_name text;
  v_current_winner text;
  v_current_reason text;
  v_inserted integer;
begin
  -- 冪等ガード: ゲーム行をロックして最新状態で判定する。
  -- 同時実行はここで直列化され、2回目は winner 記録済みを見て即 return する。
  select winner, win_reason into v_current_winner, v_current_reason
    from public.ww_games
   where id = p_game.id
     for update;
  if not found then
    return;
  end if;
  if v_current_winner is not null or v_current_reason = 'aborted' then
    return;
  end if;

  select * into sec from public.ww_game_secrets where game_id = p_game.id;
  select player_ids into ids from public.ww_sets where id = p_game.set_id;

  update public.ww_games
     set winner = p_winner, win_reason = p_reason, exiled_id = coalesce(exiled_id, p_game.exiled_id)
   where id = p_game.id;

  foreach pid in array ids loop
    is_wolf := pid = any (sec.wolf_ids);
    won := case when p_winner = 'wolves' then is_wolf else not is_wolf end;
    insert into public.ww_results (set_id, game_id, game_index, user_id, won, winner, reason)
    values (p_game.set_id, p_game.id, p_game.game_index, pid, won, p_winner, p_reason)
    on conflict (game_id, user_id) do nothing;
    get diagnostics v_inserted = row_count;
    -- 勝利数加算は結果行が実際に挿入されたときだけ（再実行時の二重加算防止）
    if won and v_inserted > 0 then
      update public.profiles
         set wordwolf_wins = wordwolf_wins + 1
       where id = pid
       returning wordwolf_wins, display_name into v_wins, v_name;
      -- 100の倍数に届いたら全体ティッカーで祝う
      if v_wins is not null and v_wins % 100 = 0 then
        perform realtime.send(jsonb_build_object('text',
          '🎉 ' || v_name || 'さんが' || v_wins || '勝を達成しました！'), 'event', 'kl-ticker', true);
      end if;
    end if;
  end loop;

  perform public.ww__set_phase(p_game.id, 'result', now() + interval '15 seconds');
end;
$function$
;


-- ===== G21: 削除痕跡（ハッシュのみ。平文メールは持たない） =====
create table if not exists public.kl_deleted_account_traces (
  email_hash text primary key,
  penalty_until timestamptz,
  harassment_count integer not null default 0,
  deleted_at timestamptz not null default now()
);
alter table public.kl_deleted_account_traces enable row level security;
revoke all on public.kl_deleted_account_traces from public, anon, authenticated;

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $function$
declare
  v_name text := left(coalesce(new.raw_user_meta_data ->> 'display_name', ''), 9);
  v_decided timestamptz := null;
  v_trace public.kl_deleted_account_traces%rowtype;
  v_welcome integer := 100;
  i integer;
begin
  if trim(v_name) = '' then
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

create or replace function public.kl_delete_my_account()
returns void
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_uid uuid := auth.uid();
  v_email text;
  v_penalty_until timestamptz;
  v_harassment_count integer;
  s public.ww_sets%rowtype;
  v_aborted boolean;
begin
  if v_uid is null then
    raise exception 'NOT_AUTHENTICATED: ログインしていません';
  end if;

  -- 削除痕跡（再登録時のウェルカム稼ぎ・ペナルティリセット防止）
  select email into v_email from auth.users where id = v_uid;
  select penalty_until into v_penalty_until from public.profiles where id = v_uid;
  select count(*) into v_harassment_count
    from public.penalty_events
   where user_id = v_uid and track = 'harassment'
     and kind in ('warning', 'violation')
     and created_at > now() - interval '90 days';
  if v_email is not null then
    insert into public.kl_deleted_account_traces
      (email_hash, penalty_until, harassment_count, deleted_at)
    values (encode(sha256(convert_to(lower(v_email), 'UTF8')), 'hex'),
            v_penalty_until, v_harassment_count, now())
    on conflict (email_hash) do update
      set penalty_until = excluded.penalty_until,
          harassment_count = excluded.harassment_count,
          deleted_at = excluded.deleted_at;
  end if;

  -- 試合中削除：進行中セットを無効終了する（勝者・結果・勝利数は付けない）。
  -- player_ids / wolf_ids は書き換えず記録として残す
  for s in
    select * from public.ww_sets
     where status = 'running' and v_uid = any(player_ids)
     for update
  loop
    update public.ww_games
       set phase = 'done', win_reason = 'aborted', phase_deadline_at = null
     where set_id = s.id and phase not in ('result', 'done') and winner is null;
    v_aborted := found;
    update public.ww_sets
       set status = case when v_aborted then 'terminated' else 'finished' end,
           finished_at = now(),
           terminated_reason = case when v_aborted then 'account_deleted'
                                    else terminated_reason end,
           terminate_after_game_user_ids = '{}'
     where id = s.id;
    update public.rooms set status = 'lobby', all_ready_at = null
     where id = s.room_id and status = 'playing';
    update public.room_members set ready = false where room_id = s.room_id;
  end loop;

  -- ホスト削除でルーム・試合記録が連鎖削除されないよう移譲する
  update public.rooms rm
     set host_id = (select m.user_id from public.room_members m
                     where m.room_id = rm.id and m.user_id <> v_uid
                     order by m.joined_at asc limit 1)
   where rm.host_id = v_uid
     and exists (select 1 from public.room_members m2
                  where m2.room_id = rm.id and m2.user_id <> v_uid);

  -- (a) グループ作成者の引き継ぎ（他のメンバーがいる場合だけ）
  update public.kl_groups g
     set created_by = (
       select m.user_id
         from public.kl_group_members m
        where m.group_id = g.id
          and m.user_id <> v_uid
        order by m.joined_at asc
        limit 1)
   where g.created_by = v_uid
     and exists (
       select 1 from public.kl_group_members m2
        where m2.group_id = g.id
          and m2.user_id <> v_uid);

  -- (b) 削除を止める外部キー（NO ACTION）の付け替え
  update public.ww_votes set target_id = null where target_id = v_uid;
  update public.ww_games set exiled_id = null where exiled_id = v_uid;

  -- (c) 外部キーの無いユーザーID配列からの除去（終了済みセットのみ。
  --     試合中だったセットは上の無効終了で記録として保持する）
  update public.ww_sets
     set player_ids = array_remove(player_ids, v_uid),
         terminated_user_ids = array_remove(terminated_user_ids, v_uid),
         terminate_after_game_user_ids =
           array_remove(terminate_after_game_user_ids, v_uid)
   where status = 'finished'
     and (v_uid = any(player_ids)
      or v_uid = any(terminated_user_ids)
      or v_uid = any(terminate_after_game_user_ids));
  update public.ww_game_secrets sec
     set wolf_ids = array_remove(sec.wolf_ids, v_uid)
    from public.ww_games gm
    join public.ww_sets st on st.id = gm.set_id
   where sec.game_id = gm.id and st.status = 'finished'
     and v_uid = any(sec.wolf_ids);

  -- (d) 本体：auth.users を消すと profiles 以下が cascade で消える
  delete from auth.users where id = v_uid;
end;
$$;
revoke all on function public.kl_delete_my_account() from public, anon;
grant execute on function public.kl_delete_my_account() to authenticated;


-- ===== G22: ペナルティ再計算・ロック・証拠保持・シート注入 =====
create or replace function public.kl__recompute_penalty_until(p_user uuid)
returns timestamptz
language plpgsql security definer set search_path = public
as $$
declare
  ev record;
  v_cursor timestamptz;
  v_end timestamptz;
begin
  -- 残っている処分を発生順に積み直す。受理で消えた処分の期間や、
  -- 無期限処分の後ろで無期限化した有限処分が残らないようにする
  for ev in
    select id, minutes, created_at from public.penalty_events
     where user_id = p_user and minutes <> 0 and penalty_until is not null
     order by created_at, id
  loop
    if ev.minutes = -1 then
      v_end := 'infinity'::timestamptz;
    else
      v_end := greatest(coalesce(v_cursor, ev.created_at), ev.created_at)
               + make_interval(mins => ev.minutes);
    end if;
    update public.penalty_events set penalty_until = v_end where id = ev.id;
    v_cursor := v_end;
  end loop;
  if v_cursor is not null and v_cursor <= now() then
    v_cursor := null;
  end if;
  update public.profiles set penalty_until = v_cursor where id = p_user;
  return v_cursor;
end;
$$;
revoke all on function public.kl__recompute_penalty_until(uuid) from public, anon, authenticated;

create or replace function public.kl__sheet_safe(p_text text)
returns text
language sql immutable
as $$
  select case when p_text ~ '^[=+\-@\t\r]' then '''' || p_text else p_text end
$$;
revoke all on function public.kl__sheet_safe(text) from public, anon, authenticated;

CREATE OR REPLACE FUNCTION public.kl_resolve_appeal(p_appeal_id uuid, p_accept boolean, p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  a public.appeals;
  e public.penalty_events;
  v_new_status text := case when p_accept then 'accepted' else 'rejected' end;
  v_rows integer;
  v_until timestamptz;
  v_until_label text;
begin
  if not public.kl__appeal_token_ok(p_token) then
    raise exception 'INVALID_TOKEN: トークンが一致しません' using errcode = 'P0001';
  end if;
  -- 原子的な状態遷移：pending から動かせた実行だけが先へ進む（冪等性の核）
  update public.appeals
     set status = v_new_status, decided_at = now()
   where id = p_appeal_id and status = 'pending'
  returning * into a;
  get diagnostics v_rows = row_count;
  if v_rows = 0 then
    return jsonb_build_object('ok', true, 'skipped', true);
  end if;
  select * into e from public.penalty_events where id = a.penalty_event_id;
  -- 処分適用と同時実行で penalty_until を上書きし合わないよう直列化
  perform 1 from public.profiles where id = a.user_id for update;

  if p_accept then
    -- 対象処分の終了時刻を取り消し、残りの有効な処分から再計算する。
    -- 処分歴そのもの（階段計算）は残す（U8-③）
    update public.penalty_events set penalty_until = null where id = e.id;
    v_until := public.kl__recompute_penalty_until(a.user_id);
    insert into public.penalty_events (user_id, track, kind, minutes)
    values (a.user_id, 'harassment', 'appeal_lifted', 0);
    perform public.kl__send_system_dm(a.user_id,
      '申し立てを確認した結果、利用制限を解除しました。ご不便をおかけしました。' || chr(10)
      || '引き続きルールを守ってお楽しみください。');
  else
    insert into public.penalty_events (user_id, track, kind, minutes)
    values (a.user_id, 'harassment', 'appeal_rejected', 0);
    select penalty_until into v_until from public.profiles where id = a.user_id;
    v_until_label := case
      when v_until is null or v_until <= now() then '（制限期間は終了しています）'
      when v_until = 'infinity'::timestamptz then '無期限'
      else to_char(v_until at time zone 'Asia/Tokyo', 'YYYY年MM月DD日 HH24時MI分') end;
    perform public.kl__send_system_dm(a.user_id,
      '申し立てを確認しましたが、違反が確認されたため、利用制限の解除はできません。' || chr(10)
      || '■ 制限期間：〜 ' || v_until_label || chr(10)
      || 'この判断が最終となります。');
  end if;
  update public.appeals set dm_sent_at = now() where id = a.id;
  return jsonb_build_object('ok', true, 'status', v_new_status);
end;
$function$
;

CREATE OR REPLACE FUNCTION public.kl_list_appeals_for_sheet(p_token text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
begin
  if not public.kl__appeal_token_ok(p_token) then
    raise exception 'INVALID_TOKEN: トークンが一致しません' using errcode = 'P0001';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'appealId', a.id,
      'receivedAt', to_char(a.created_at at time zone 'Asia/Tokyo', 'YYYY-MM-DD HH24:MI'),
      'publicId', p.public_id,
      'displayName', public.kl__sheet_safe(p.display_name),
      'trackLabel', 'ハラスメント',
      'stepLabel', case e.minutes when -1 then '無期限' when 43200 then '30日（2段目）'
                                  when 10080 then '7日（1段目）'
                                  else e.minutes::text || '分' end,
      'penaltyAt', to_char(e.created_at at time zone 'Asia/Tokyo', 'YYYY-MM-DD HH24:MI'),
      'untilLabel', case when e.penalty_until = 'infinity'::timestamptz then '無期限'
                         else to_char(e.penalty_until at time zone 'Asia/Tokyo', 'YYYY-MM-DD HH24:MI') end,
      'category', coalesce((
        select c.decision_reason from public.moderation_cases c
        where c.penalty_event_id = e.id order by c.created_at desc limit 1
      ), '嫌がらせ・暴言等'),
      'reasonText', public.kl__sheet_safe(a.reason_text)
    ) order by a.created_at asc)
    from public.appeals a
    join public.penalty_events e on e.id = a.penalty_event_id
    join public.profiles p on p.id = a.user_id
    where a.status = 'pending'
  ), '[]'::jsonb);
end;
$function$
;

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
      delete from auth.users u where u.id = r.id;
      v_total := v_total + 1;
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
$function$
;

CREATE OR REPLACE FUNCTION public.kl__apply_penalty(p_user uuid, p_track text, p_kind text, p_room uuid, p_set uuid, p_game uuid, p_forced_removal boolean, p_reason_text text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
v_last_step integer;
v_last_at timestamptz;
v_level integer;
v_step integer;
v_minutes integer;
v_prev_until timestamptz;
v_until timestamptz;
v_minutes_label text;
v_until_label text;
v_body text;
begin
-- 申立て解決・他トラック処分と penalty_until を上書きし合わないよう直列化
perform 1 from public.profiles where id = p_user for update;
-- 現在レベル：最後の適用段から、30日経過ごとに1段軽減（0には戻らない）
select step, created_at into v_last_step, v_last_at
from public.penalty_events
where user_id = p_user and track = p_track and minutes <> 0
order by created_at desc
limit 1;
if v_last_step is null then
v_level:= 0;
else
v_level:= greatest(1, v_last_step
- floor(extract(epoch from (now() - v_last_at)) / 2592000)::int);
end if;
v_step:= least(v_level + 1, public.kl_penalty_max_step(p_track));
v_minutes:= public.kl_penalty_minutes(p_track, v_step);

select penalty_until into v_prev_until from public.profiles where id = p_user;
if v_minutes = -1 then
v_until:= 'infinity'::timestamptz;
else
-- 既存の制限が残っていれば、その終了時刻から積み増す
v_until:= greatest(coalesce(v_prev_until, now()), now())
+ make_interval(mins => v_minutes);
end if;
update public.profiles set penalty_until = v_until where id = p_user;

insert into public.penalty_events
(user_id, track, kind, room_id, set_id, game_id, step, minutes, penalty_until, forced_removal)
values
(p_user, p_track, p_kind, p_room, p_set, p_game, v_step, v_minutes, v_until,
coalesce(p_forced_removal, false));

v_minutes_label:= case
when v_minutes = -1 then '無期限'
when v_minutes >= 60 and v_minutes % 60 = 0 then (v_minutes / 60)::text || '時間'
else v_minutes::text || '分'
end;
v_until_label:= case
when v_minutes = -1 then '無期限'
else to_char(v_until at time zone 'Asia/Tokyo', 'YYYY年MM月DD日 HH24時MI分') || 'ごろ'
end;
v_body:= '' || chr(10)
|| p_reason_text || chr(10)
|| 'ペナルティとして ' || v_until_label
|| ' までルームへの参加・作成ができません（今回の制限：' || v_minutes_label || '）。' || chr(10)
|| 'ペナルティの回数が増えると制限時間は長くなります（30日間違反がなければ段階的に軽くなります）。対戦中は最後まで参加しましょう。';
perform public.kl__send_system_dm(p_user, v_body);

return jsonb_build_object('step', v_step, 'minutes', v_minutes, 'penaltyUntil', v_until);
end;
$function$
;


-- ===== G26残り: leave・ロビー掃除のロック =====
create or replace function public.ww_leave_room(p_room uuid)
returns void
language plpgsql security definer set search_path = public
as $$
declare
  me uuid := auth.uid();
  room public.rooms%rowtype;
  next_host uuid;
begin
  -- 開始・キック・入室（いずれもルーム行ロック）と直列化する
  select * into room from public.rooms where id = p_room for update;
  delete from public.room_members where room_id = p_room and user_id = me;
  if not found then
    return;
  end if;
  if room.id is not null and room.host_id = me then
    select user_id into next_host
      from public.room_members
     where room_id = p_room
     order by joined_at
     limit 1;
    if next_host is not null then
      update public.rooms set host_id = next_host where id = p_room;
    elsif room.status = 'lobby' then
      -- 誰も残らなければルームを閉じる（対戦中の空ルームは見回りに任せる）
      update public.rooms set status = 'closed' where id = p_room;
    end if;
  end if;
  perform public.ww__refresh_all_ready(p_room);
end;
$$;

create or replace function public.ww__cleanup_lobby_rooms()
returns integer
language plpgsql security definer set search_path = public
as $function$
declare
  r public.rooms%rowtype;
  new_host uuid;
  n integer := 0;
begin
  -- ルームごとにロックしてから条件を再確認する。開始処理（ルーム行
  -- ロック）と競合したルームは skip して次回に回し、開始中のメンバーを
  -- 消さない
  for r in
    select * from public.rooms where status = 'lobby'
     order by id
       for update skip locked
  loop
    -- 自動解散：待機30分を超えた公開ルームは、メンバーごと消滅させる
    if not r.is_private
       and r.lobby_since_at is not null
       and r.lobby_since_at < now() - interval '30 minutes' then
      delete from public.room_members where room_id = r.id;
      update public.rooms set status = 'closed' where id = r.id;
      n := n + 1;
      continue;
    end if;
    -- ゴースト掃除：heartbeatが5分途絶えた待機メンバーを退出扱いにする
    delete from public.room_members m
     where m.room_id = r.id
       and coalesce(m.last_heartbeat_at, m.joined_at) < now() - interval '5 minutes';
    if not exists (select 1 from public.room_members m where m.room_id = r.id) then
      update public.rooms set status = 'closed' where id = r.id;
      n := n + 1;
    elsif not exists (
      select 1 from public.room_members m
       where m.room_id = r.id and m.user_id = r.host_id
    ) then
      select user_id into new_host
        from public.room_members
       where room_id = r.id
       order by joined_at
       limit 1;
      update public.rooms set host_id = new_host where id = r.id;
      perform public.ww__refresh_all_ready(r.id);
      n := n + 1;
    end if;
  end loop;
  return n;
end;
$function$;
