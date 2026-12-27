-- =============================================================================
-- 0077_moderation_sweep_profile_ref.sql — 0076 の sweep 修正
-- =============================================================================
-- 0076 で通報集約のグループキーを norm_ref に変えた際、プロフィール分岐の
-- 参照 g.target_user_id が1箇所残り、プロフィール通報があると sweep が
-- エラーになる不具合を修正する。kl__moderation_sweep の責務・副作用は
-- 0076 のものから一切変えず、参照先だけを g.norm_ref（=対象ユーザー）へ直す。
-- =============================================================================

CREATE OR REPLACE FUNCTION public.kl__moderation_sweep()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_cases integer := 0;
  v_hidden integer := 0;
  v_stalls integer := 0;
  v_attached integer := 0;
  v_closed integer := 0;
  g record;
  v_case_id uuid;
  v_snapshot text;
  v_author uuid;
  v_surface text;
  v_ctx jsonb;
  v_ng text;
  v_weight numeric;
  v_report_ids uuid[];
  v_room uuid;
  v_same_room_reporters integer;
  v_surface_label text;
  v_msg_at timestamptz;
  s record;
  v_recent integer;
  v_confirmed_total integer;
  v_newly integer;
  v_ev record;
  v_cur text;
  v_key text;
  v_existing public.moderation_cases;
  v_outcome text;
  v_all_report_ids uuid[];
begin
  -- cron の重なり実行で同一通報群からケースが二重化しないよう直列化
  perform pg_advisory_xact_lock(hashtextextended('kl__moderation_sweep', 0));
  -- ===== ① 通報の集約 → ケース化＋仮非表示 =====
  for g in
    -- プロフィールは対象ユーザー＋通報時点の文、メッセージは発言IDで束ねる
    -- （呼び出し側が付けた識別子では分割できない）
    select target_kind,
           case when target_kind = 'user' then target_user_id else target_ref end as norm_ref,
           max(target_user_id::text)::uuid as any_target_user,
           case when target_kind = 'user' then target_snapshot end as snap,
           max(target_snapshot) as any_snapshot,
           array_agg(id) as report_ids, count(distinct reporter_id) as reporters
    from public.reports
    where status = 'pending' and case_id is null
    group by target_kind,
             case when target_kind = 'user' then target_user_id else target_ref end,
             case when target_kind = 'user' then target_snapshot end
  loop
    v_surface := case g.target_kind
      when 'dm_message' then 'dm'
      when 'room_message' then 'room'
      when 'game_message' then 'game'
      when 'group_message' then 'group'
      else 'profile' end;
    v_author := null;
    v_snapshot := null; v_cur := null; v_ctx := null; v_msg_at := null; v_room := null;
    v_existing := null; v_case_id := null; v_key := null; v_outcome := null;

    if g.target_kind = 'user' then
      -- プロフィール通報：名前＋自己紹介を機械チェックの対象にする（U7）
      select display_name || case when coalesce(bio, '') <> '' then ' / ' || bio else '' end
        into v_cur
      from public.profiles where id = g.norm_ref;
    elsif g.target_kind = 'dm_message' then
      select body, sender_id, created_at into v_cur, v_author, v_msg_at
      from public.dm_messages where id = g.norm_ref;
      select coalesce(jsonb_agg(jsonb_build_object('from', m.sender_id, 'body', m.body, 'at', m.created_at)
                      order by m.created_at), '[]'::jsonb) into v_ctx
      from public.dm_messages m
      where m.id in (
        select id from public.dm_messages
        where ((sender_id = (select sender_id from public.dm_messages where id = g.norm_ref)
                and recipient_id = (select recipient_id from public.dm_messages where id = g.norm_ref))
            or (sender_id = (select recipient_id from public.dm_messages where id = g.norm_ref)
                and recipient_id = (select sender_id from public.dm_messages where id = g.norm_ref)))
          and created_at <= v_msg_at order by created_at desc limit 3)
        or id in (
        select id from public.dm_messages
        where ((sender_id = (select sender_id from public.dm_messages where id = g.norm_ref)
                and recipient_id = (select recipient_id from public.dm_messages where id = g.norm_ref))
            or (sender_id = (select recipient_id from public.dm_messages where id = g.norm_ref)
                and recipient_id = (select sender_id from public.dm_messages where id = g.norm_ref)))
          and created_at > v_msg_at order by created_at asc limit 3);
    elsif g.target_kind = 'room_message' then
      select body, sender_id, created_at, room_id into v_cur, v_author, v_msg_at, v_room
      from public.ww_room_messages where id = g.norm_ref;
      select coalesce(jsonb_agg(jsonb_build_object('from', m.sender_id, 'body', m.body, 'at', m.created_at)
                      order by m.created_at), '[]'::jsonb) into v_ctx
      from public.ww_room_messages m
      where m.room_id = v_room and m.kind = 'chat'
        and m.created_at between v_msg_at - interval '10 minutes' and v_msg_at + interval '10 minutes';
    elsif g.target_kind = 'game_message' then
      select m.body, m.sender_id, m.created_at, gm.room_id into v_cur, v_author, v_msg_at, v_room
      from public.ww_messages m
      join public.ww_games gm on gm.id = m.game_id
      where m.id = g.norm_ref;
      select coalesce(jsonb_agg(jsonb_build_object('from', m.sender_id, 'body', m.body, 'at', m.created_at)
                      order by m.created_at), '[]'::jsonb) into v_ctx
      from public.ww_messages m
      where m.game_id = (select game_id from public.ww_messages where id = g.norm_ref)
        and m.created_at between v_msg_at - interval '10 minutes' and v_msg_at + interval '10 minutes';
    elsif g.target_kind = 'group_message' then
      select body, sender_id, created_at, group_id into v_cur, v_author, v_msg_at, v_room
      from public.kl_group_messages where id = g.norm_ref;
      select coalesce(jsonb_agg(jsonb_build_object('from', m.sender_id, 'body', m.body, 'at', m.created_at)
                      order by m.created_at), '[]'::jsonb) into v_ctx
      from public.kl_group_messages m
      where m.group_id = v_room and m.kind = 'text'
        and m.created_at between v_msg_at - interval '10 minutes' and v_msg_at + interval '10 minutes';
    end if;

    -- 証拠は通報時点の文を優先する（プロフィール戻し・発言削除で消えない）
    v_snapshot := coalesce(
      case when g.target_kind = 'user' then g.snap else v_cur end,
      g.any_snapshot, v_cur);
    v_author := coalesce(v_author, g.any_target_user);

    -- 本文も対象も残っていない通報はケース化せず閉じる（毒ケース防止）
    if v_snapshot is null then
      update public.reports set status = 'dismissed' where id = any(g.report_ids);
      v_closed := v_closed + 1;
      continue;
    end if;

    -- 1コンテンツ＝1ケース：既存ケース／判定済み記録へ寄せる
    v_key := public.kl__moderation_content_key(v_surface, g.norm_ref, v_author, v_snapshot);
    if v_key is not null then
      select * into v_existing from public.moderation_cases
      where content_key = v_key for update;
    end if;
    if v_existing.id is null and v_surface <> 'profile' and g.norm_ref is not null then
      select * into v_existing from public.moderation_cases
      where surface = v_surface and target_ref = g.norm_ref
      order by created_at asc limit 1 for update;
    end if;
    if v_existing.id is null and v_surface = 'profile' and v_author is not null then
      select * into v_existing from public.moderation_cases
      where surface = 'profile' and target_user_id = v_author
        and snapshot_text is not distinct from v_snapshot
      order by created_at asc limit 1 for update;
    end if;
    if v_existing.id is not null
       and (v_existing.scored_at is not null
            or v_existing.decision in ('warned', 'penalized', 'dismissed')) then
      -- 判定済み内容の再通報：新規ケース・処分・trust を生まない
      v_outcome := case when v_existing.decision = 'dismissed'
                        then 'dismissed' else 'upheld' end;
      update public.reports set status = v_outcome, case_id = v_existing.id
      where id = any(g.report_ids);
      update public.moderation_cases
      set report_ids = (select array_agg(distinct x)
                        from unnest(report_ids || g.report_ids) as x)
      where id = v_existing.id;
      v_closed := v_closed + 1;
      continue;
    end if;
    if v_existing.id is null and v_key is not null then
      select outcome into v_outcome from public.moderation_content_keys
      where content_key = v_key;
      if v_outcome is not null then
        update public.reports set status = v_outcome where id = any(g.report_ids);
        v_closed := v_closed + 1;
        continue;
      end if;
    end if;

    -- 重み：通報者の信頼度の合計。同一ルーム参加者同士の同時通報は半分（§3.2）
    v_all_report_ids := case when v_existing.id is not null
                             then v_existing.report_ids || g.report_ids
                             else g.report_ids end;
    select coalesce(sum(public.kl__reporter_trust(r.reporter_id)), 0) into v_weight
    from (select distinct reporter_id from public.reports where id = any(v_all_report_ids)) r;
    if v_room is not null then
      if v_surface = 'group' then
        select count(distinct r.reporter_id) into v_same_room_reporters
        from public.reports r
        join public.kl_group_members mem on mem.group_id = v_room and mem.user_id = r.reporter_id
        where r.id = any(v_all_report_ids);
      else
        select count(distinct r.reporter_id) into v_same_room_reporters
        from public.reports r
        join public.room_members mem on mem.room_id = v_room and mem.user_id = r.reporter_id
        where r.id = any(v_all_report_ids);
      end if;
      if v_same_room_reporters >= 2 then
        v_weight := v_weight / 2;
      end if;
    end if;

    v_ng := case when v_snapshot is not null then public.kl__ng_check(v_snapshot) end;

    if v_existing.id is not null then
      -- 未判定ケースへ合流（重みは合流後の通報者全体で再計算済み）
      v_case_id := v_existing.id;
      update public.moderation_cases
      set report_ids = (select array_agg(distinct x) from unnest(v_all_report_ids) as x),
          report_weight = v_weight,
          content_key = coalesce(content_key, v_key)
      where id = v_case_id;
      v_attached := v_attached + 1;
    else
      insert into public.moderation_cases
        (target_user_id, surface, target_ref, report_ids, snapshot_text, context,
         ng_hits, report_weight, decision, content_key)
      values
        (v_author, v_surface, g.norm_ref, g.report_ids, v_snapshot, v_ctx,
         case when v_ng is null then null else jsonb_build_array(v_ng) end,
         v_weight, 'pending', v_key)
      on conflict (content_key) where content_key is not null do nothing
      returning id into v_case_id;
      if v_case_id is null then
        -- 競合で先に作られたケースへ寄せる（新規ケースは作らない）
        select id into v_case_id from public.moderation_cases where content_key = v_key;
        update public.moderation_cases
        set report_ids = (select array_agg(distinct x)
                          from unnest(report_ids || g.report_ids) as x)
        where id = v_case_id;
        v_attached := v_attached + 1;
      else
        v_cases := v_cases + 1;
      end if;
    end if;
    update public.reports set case_id = v_case_id where id = any(g.report_ids);

    -- ② 仮非表示（§1.4：重み ≥ 3.0。スコア確定は Phase B）
    if g.target_kind <> 'user' and v_weight >= 3.0 and v_snapshot is not null then
      if g.target_kind = 'dm_message' then
        update public.dm_messages set hidden_at = now() where id = g.norm_ref and hidden_at is null;
      elsif g.target_kind = 'room_message' then
        update public.ww_room_messages set hidden_at = now() where id = g.norm_ref and hidden_at is null;
      elsif g.target_kind = 'game_message' then
        update public.ww_messages set hidden_at = now() where id = g.norm_ref and hidden_at is null;
      elsif g.target_kind = 'group_message' then
        update public.kl_group_messages set hidden_at = now() where id = g.norm_ref and hidden_at is null;
      end if;
      if found then
        v_hidden := v_hidden + 1;
        v_surface_label := case v_surface when 'dm' then 'DM' when 'room' then '待機室チャット' when 'group' then 'グループチャット' else '対戦チャット' end;
        update public.moderation_cases
        set decision = 'hidden',
            decision_reason = 'provisional:weight>=3.0' || case when v_ng is not null then '+ng:' || v_ng else '' end,
            retention_until = now() + interval '180 days',
            decided_at = now()
        where id = v_case_id and decision = 'pending';
        perform public.kl__send_system_dm(v_author,
          'あなたの投稿がルールに違反する可能性があるため、他のユーザーから見えない状態にしました。' || chr(10) || chr(10)
          || '対象：' || v_surface_label || '（' || to_char(v_msg_at at time zone 'Asia/Tokyo', 'YYYY年MM月DD日 HH24時MI分') || 'の投稿）' || chr(10) || chr(10)
          || '確認の結果、違反が認められた場合は利用制限の対象になります。違反が確認されなかった場合、表示は自動的に戻ります。');
      end if;
    end if;
  end loop;

  -- ===== ③ マスター放置の確定（ハイブリッド (b)：30日で3回）＋ U3 の階段 =====
  for s in
    select master_id from public.stall_events
    where status = 'recorded'
    group by master_id
  loop
    select count(*) into v_recent
    from public.stall_events
    where master_id = s.master_id and created_at > now() - interval '30 days';
    if v_recent < 3 then
      continue;
    end if;
    select count(*) into v_confirmed_total
    from public.stall_events
    where master_id = s.master_id and status = 'confirmed'
      and created_at > now() - interval '90 days';

    v_newly := 0;
    for v_ev in
      select * from public.stall_events
      where master_id = s.master_id and status = 'recorded'
      order by created_at asc
    loop
      update public.stall_events set status = 'confirmed' where id = v_ev.id;
      v_confirmed_total := v_confirmed_total + 1;
      v_newly := v_newly + 1;
      if v_confirmed_total <= 2 then
        insert into public.penalty_events (user_id, track, kind, room_id, minutes)
        values (s.master_id, 'afk', 'master_stall', v_ev.room_id, 0)
        returning id into v_case_id;
        update public.stall_events set penalty_event_id = v_case_id where id = v_ev.id;
      elsif v_newly = 1 or v_confirmed_total = 3 then
        -- 3回目到達のバッチで1回だけ afk 合算の処分を適用する（DMは apply_penalty が送る）
        perform public.kl__apply_penalty(s.master_id, 'afk', 'master_stall',
          v_ev.room_id, null, null, false,
          '「そろっているのにゲームを開始しない」行為が繰り返し確認されたため、利用制限を行いました。');
      end if;
      v_stalls := v_stalls + 1;
    end loop;
    -- 警告DMはバッチで1通だけ（1〜2回目の範囲に留まった場合）
    if v_newly > 0 and v_confirmed_total <= 2 then
      perform public.kl__send_system_dm(s.master_id,
        'あなたがマスターのルームで、参加者がそろって準備完了したあと、しばらくの間ゲームが開始されなかったことが確認されました。' || chr(10) || chr(10)
        || 'そろったまま開始しない状態が続くと、ルール違反として記録されます。開始できないときは、ルームを解散するか、参加者にお知らせください。今回は警告のみで、利用制限はありません。');
    end if;
  end loop;

  return jsonb_build_object('cases', v_cases, 'hidden', v_hidden,
    'stallsConfirmed', v_stalls, 'attached', v_attached, 'closed', v_closed);
end;
$function$;

revoke execute on function public.kl__moderation_sweep()
  from public, anon, authenticated;
