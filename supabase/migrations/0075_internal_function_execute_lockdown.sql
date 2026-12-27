-- 0075: セキュリティ修正バッチ1（監査2026-12-27 G01+G02）
-- 内部関数の実行権限封鎖＋終了処理（ww__finish）の冪等化。
--
-- 背景: public スキーマの関数は作成時に PUBLIC へ EXECUTE が付くため、
-- REVOKE を明示していない内部 SECURITY DEFINER 関数（ww__set_phase /
-- ww__finish / ww__resolve_vote / ww__advance_expired / ww__new_game 等）を
-- 一般ユーザー（anon / authenticated）が PostgREST RPC で直接呼べた。
-- フェーズ強制・お題/ウルフ公開・勝者決定・勝利数の繰り返し加算が可能だった。
-- あわせて関係性オラクル（kl_are_friends / kl_blocked_either /
-- kl_require_user / kl__actor_or_null）も直接呼べて他人の関係を問い合わせられた。
--
-- 分類（2026-12-27 本番DB全115関数を洗い出し、呼び出し元で分類）:
--   公開RPC 48件 … client/js/*.js の rpc() 呼び出し先。authenticated のみ許可
--     （うち5件 kl_delete_my_account / kl_my_appealable_penalties /
--       kl_save_push_subscription / kl_submit_appeal / kl_touch_seen は
--       PUBLIC 経由で anon も実行可能だったため anon を剥奪）
--   特殊 5件 … kl_is_room_member・kl__is_group_member（RLSポリシー用、
--       authenticated 許可。後者は他人の所属を聞けないよう自己限定化）、
--       kl_list_appeals_for_sheet・kl_resolve_appeal（Apps Script が
--       anon キー＋トークン照合で呼ぶ設計のため anon のみ許可）、
--       kl__finalize_case（Edge Function moderation-run が service_role で呼ぶ）
--   内部専用 62件 … ww__* / kl__* ヘルパー、トリガー関数、pg_cron 用
--     （ww_sweep / kl__moderation_sweep 等）、コイン・購入記録系。
--     クライアント・Edge からの直接呼び出しは無い（grep 確認済み）。
--     うち25件が anon/authenticated 実行可能だった。本 migration で全62件を封鎖。
--   内部呼び出しは SECURITY DEFINER 関数の所有者（postgres）権限で走り、
--   トリガーは EXECUTE 権限と無関係に発火し、pg_cron は postgres で走るため、
--   本 REVOKE で既存経路は壊れない。service_role の既存付与は変更しない。
--
-- ww__finish 冪等化: 現行定義（pg_get_functiondef 取得）の責務は
--   (1) ww_games へ winner/win_reason/exiled_id 記録
--   (2) 全プレイヤーの ww_results 記録（on conflict do nothing）
--   (3) 勝者の profiles.wordwolf_wins +1 と100勝ごとのティッカー
--   (4) ww__set_phase で result フェーズへ（15秒）
-- の4点で、全て引き継ぐ。追加するのは、ゲーム行ロック＋終了済み
-- （winner 記録済み／aborted）なら即 return するガードと、勝利数加算を
-- ww_results の実挿入時のみに限定する二重ガード。再実行・同時実行でも
-- 勝利数は二重加算されない。

-- (1) ww__finish 冪等化（責務は現行定義から全て引き継ぎ、ガードのみ追加）
create or replace function public.ww__finish(p_game ww_games, p_winner text, p_reason text)
 returns void
 language plpgsql
 security definer
 set search_path to 'public'
as $function$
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
          '🎉 ' || v_name || 'さんが' || v_wins || '勝を達成しました！'), 'event', 'kl-ticker', false);
      end if;
    end if;
  end loop;

  perform public.ww__set_phase(p_game.id, 'result', now() + interval '15 seconds');
end;
$function$;

-- (2) kl__is_group_member 自己限定化（G02）
-- RLSポリシーは p_user = auth.uid() で呼ぶため影響なし。
-- 直接RPCで他人の所属を問い合わせるオラクル利用を塞ぐ。
-- 内部の SECURITY DEFINER 経由（current_user = postgres）と
-- service_role からの呼び出しは従来どおり任意ユーザーを判定できる。
create or replace function public.kl__is_group_member(p_group uuid, p_user uuid)
 returns boolean
 language sql
 stable security definer
 set search_path to 'public'
as $function$
  select (p_user = auth.uid()
          or current_user in ('postgres', 'service_role'))
     and exists (
           select 1 from public.kl_group_members
           where group_id = p_group and user_id = p_user
         );
$function$;

-- (3) 内部専用62件: public / anon / authenticated の EXECUTE を全て取り消す
do $do$
declare
  r record;
  v_count integer := 0;
begin
  for r in
    select p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname in (
      'generate_public_id',
      'handle_new_user',
      'kl__actor_or_null',
      'kl__appeal_eligible',
      'kl__appeal_token_ok',
      'kl__append_only_guard',
      'kl__apply_harassment_penalty',
      'kl__apply_penalty',
      'kl__assert_not_heavy',
      'kl__assert_not_penalized',
      'kl__assert_rules_agreed',
      'kl__call_moderation_run',
      'kl__case_thread_key',
      'kl__comeback_run',
      'kl__detect_stalls',
      'kl__ensure_reporter_stats',
      'kl__group_system_msg',
      'kl__group_view',
      'kl__ledger_fill_balances',
      'kl__login_daily_trigger',
      'kl__match_finished_trigger',
      'kl__moderation_sweep',
      'kl__ng_check',
      'kl__ng_normalize',
      'kl__push_on_dm',
      'kl__reporter_trust',
      'kl__require_birthdate',
      'kl__require_group_member',
      'kl__retention_cleanup',
      'kl__room_event_trigger',
      'kl__send_system_dm',
      'kl__ticker_notice',
      'kl__ticker_post',
      'kl_apply_coin_transaction',
      'kl_are_friends',
      'kl_audit_log',
      'kl_blocked_either',
      'kl_monthly_cap_yen',
      'kl_pair',
      'kl_penalty_max_step',
      'kl_penalty_minutes',
      'kl_record_play_purchase',
      'kl_record_play_refund',
      'kl_require_user',
      'kl_spend_coins',
      'profiles_guard_server_fields',
      'rls_auto_enable',
      'set_updated_at',
      'ww__advance_expired',
      'ww__cleanup_lobby_rooms',
      'ww__detect_abandons',
      'ww__finish',
      'ww__new_game',
      'ww__record_vote_skips',
      'ww__refresh_all_ready',
      'ww__require_window',
      'ww__resolve_vote',
      'ww__rooms_lobby_since',
      'ww__set_phase',
      'ww__start_game_now',
      'ww__terminate_set',
      'ww_sweep'
       )
  loop
    execute format('revoke execute on function %s from public, anon, authenticated', r.sig);
    v_count := v_count + 1;
  end loop;
  if v_count <> 62 then
    raise exception '0075: internal function count mismatch: % (expected 62)', v_count;
  end if;
end
$do$;

-- (4) 公開RPC48件: authenticated のみ許可（PUBLIC / anon を剥奪）
do $do$
declare
  r record;
  v_count integer := 0;
begin
  for r in
    select p.oid::regprocedure as sig
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'public'
       and p.proname in (
      'kl_add_group_members',
      'kl_agree_rules',
      'kl_block_user',
      'kl_cancel_friend_request',
      'kl_claim_login_bonus',
      'kl_clear_conversation',
      'kl_create_group',
      'kl_delete_my_account',
      'kl_leave_group',
      'kl_mark_dm_read',
      'kl_mark_group_read',
      'kl_mark_system_dm_read',
      'kl_my_appealable_penalties',
      'kl_my_gift_summary',
      'kl_remove_friend',
      'kl_rename_group',
      'kl_report',
      'kl_respond_friend_request',
      'kl_save_push_subscription',
      'kl_search_user',
      'kl_send_dm',
      'kl_send_friend_request',
      'kl_send_gift',
      'kl_send_group_message',
      'kl_send_invite',
      'kl_set_birthdate',
      'kl_set_icon',
      'kl_submit_appeal',
      'kl_ticker_feed',
      'kl_touch_presence',
      'kl_touch_seen',
      'kl_unblock_user',
      'kl_update_profile',
      'kl_user_profile',
      'ww_advance',
      'ww_cast_vote',
      'ww_create_room',
      'ww_heartbeat',
      'ww_join_room',
      'ww_kick_member',
      'ww_leave_room',
      'ww_list_rooms',
      'ww_player_view',
      'ww_post_message',
      'ww_post_room_message',
      'ww_set_ready',
      'ww_start_game',
      'ww_submit_reversal'
       )
  loop
    execute format('revoke execute on function %s from public, anon', r.sig);
    execute format('grant execute on function %s to authenticated', r.sig);
    v_count := v_count + 1;
  end loop;
  if v_count <> 48 then
    raise exception '0075: public RPC count mismatch: % (expected 48)', v_count;
  end if;
end
$do$;

-- (5) 特殊5件の権限を明示形に揃える
-- RLSポリシー用（authenticated がポリシー評価で実行する）
revoke execute on function public.kl_is_room_member(uuid) from public, anon;
grant execute on function public.kl_is_room_member(uuid) to authenticated;
revoke execute on function public.kl__is_group_member(uuid, uuid) from public, anon;
grant execute on function public.kl__is_group_member(uuid, uuid) to authenticated;
-- Apps Script 用（anon キー＋関数内トークン照合が前提の設計）
revoke execute on function public.kl_list_appeals_for_sheet(text) from public, authenticated;
grant execute on function public.kl_list_appeals_for_sheet(text) to anon;
revoke execute on function public.kl_resolve_appeal(uuid, boolean, text) from public, authenticated;
grant execute on function public.kl_resolve_appeal(uuid, boolean, text) to anon;
-- Edge Function（moderation-run）用
revoke execute on function public.kl__finalize_case(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.kl__finalize_case(uuid, jsonb) to service_role;

-- (6) 今後 postgres が public スキーマに作る関数は、既定で PUBLIC に
-- EXECUTE を付けない（公開RPCは migration で authenticated へ明示 grant する）。
-- 内部関数の作り忘れ REVOKE による再発を構造的に防ぐ。
alter default privileges for role postgres in schema public
  revoke execute on functions from public;
