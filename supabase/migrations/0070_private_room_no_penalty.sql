-- 0070: 非公開ルームはAFK系ペナルティ全種の対象外（2026-11-30おぎ決定）
-- 理由：仲間内で外部ボイスチャットしながら使う人もいるため、発言一切なしでも誰もキックされない。
-- ・発言なし/未投票の違反ポイント＋強制退室（ww__record_vote_skips）：非公開では記録しない
-- ・対戦中の接続切れ（ww__detect_abandons）：非公開ではペナルティも強制退室もなし。
--   対戦自体は続けられないのでゲームだけ終了して全員待機室へ（メンバー行は残し、掃除はロビーの生存確認に任せる）
-- ・マスター放置（kl__detect_stalls）は 0063 で既に非公開対象外。通報による処分（ハラスメント）は安全のため対象外にしない。

CREATE OR REPLACE FUNCTION public.ww__record_vote_skips(p_game ww_games)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  pid uuid;
  v_has_valid boolean;
  v_has_row boolean;
  v_msgs integer;
  v_points numeric;
  v_kind text;
  v_total numeric;
begin
  update public.ww_games set skips_recorded = true
  where id = p_game.id and not skips_recorded;
  if not found then
    return;
  end if;

  -- 非公開ルームはペナルティ対象外（2026-11-30おぎ決定、0070）：
  -- 発言なし・未投票でもポイント加算も強制退室もしない（仲間内で外部ボイチャしながら使う用途のため）
  if exists (select 1 from public.rooms r where r.id = p_game.room_id and r.is_private) then
    return;
  end if;

  for pid in
    select unnest(player_ids) from public.ww_sets where id = p_game.set_id
  loop
    select
      exists (
        select 1 from public.ww_votes v
        where v.game_id = p_game.id and v.vote_round = p_game.vote_round
          and v.voter_id = pid and v.target_id is not null),
      exists (
        select 1 from public.ww_votes v
        where v.game_id = p_game.id and v.vote_round = p_game.vote_round
          and v.voter_id = pid)
      into v_has_valid, v_has_row;

    select count(*) into v_msgs
    from public.ww_messages m
    where m.game_id = p_game.id and m.sender_id = pid and m.kind = 'chat';

    if v_has_valid then
      if v_msgs > 0 then
        continue;
      end if;
      v_points := 0.5;
      v_kind := 'silent_play';
    elsif v_msgs = 0 and not v_has_row then
      v_points := 1.0;
      v_kind := 'silent_no_vote';
    else
      v_points := 0.5;
      v_kind := 'vote_skip';
    end if;

    -- ポイント行（制限・通知なし）
    insert into public.penalty_events
      (user_id, track, kind, room_id, set_id, game_id, step, minutes, points, forced_removal)
    values
      (pid, 'afk', v_kind, p_game.room_id, p_game.set_id, p_game.id, null, 0, v_points, false);

    -- 累積はルーム滞在中（room_members.violation_points）。
    -- メンバー行が無い場合は今回分だけで判定する（通常は起きない）
    update public.room_members
       set violation_points = violation_points + v_points
     where room_id = p_game.room_id and user_id = pid
     returning violation_points into v_total;
    if v_total is null then
      v_total := v_points;
    end if;

    if v_total >= 1.0 then
      perform public.kl__apply_penalty(
        pid, 'afk', v_kind, p_game.room_id, p_game.set_id, p_game.id, true,
        case when v_kind = 'silent_no_vote'
          then '対戦中に発言も投票もなかったため、強制退室となりました。'
          else '対戦中の違反ポイントが上限（1.0）に達したため、強制退室となりました。'
        end);
      update public.ww_sets
      set terminate_after_game_user_ids = (
        select array_agg(distinct x)
        from unnest(terminate_after_game_user_ids || pid) as x)
      where id = p_game.set_id;
    end if;
  end loop;
end;
$function$;

CREATE OR REPLACE FUNCTION public.ww__detect_abandons()
 RETURNS integer
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
s public.ww_sets%rowtype;
g public.ww_games%rowtype;
stale uuid[];
uid uuid;
n integer:= 0;
v_private boolean;
begin
for s in
select * from public.ww_sets where status = 'running' for update
loop
select * into g from public.ww_games
where set_id = s.id order by game_index desc limit 1;
if g.id is null or g.phase = 'done' then
continue;
end if;
if not exists (
select 1 from public.room_members m
where m.room_id = s.room_id and m.last_heartbeat_at is not null
) then
continue;
end if;
select array_agg(pid) into stale
from unnest(s.player_ids) as pid
where coalesce(
(select m.last_heartbeat_at from public.room_members m
where m.room_id = s.room_id and m.user_id = pid),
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
if g.phase <> 'result' then
update public.ww_games set winner = null, win_reason = 'aborted'
where id = g.id;
end if;
perform public.ww__set_phase(g.id, 'done', null);
perform public.ww__terminate_set(s, array[]::uuid[], g.id, 'abandon');
n:= n + 1;
continue;
end if;
foreach uid in array stale loop
perform public.kl__apply_penalty(
uid, 'afk', 'abandon', s.room_id, s.id, g.id, true,
'対戦中に接続が切れたまま復帰がなかったため、離脱と判定されました。');
end loop;
-- 進行中ゲームは無効（勝敗なし）。result 中なら結果は確定済みなので保持
if g.phase <> 'result' then
update public.ww_games set winner = null, win_reason = 'aborted'
where id = g.id;
end if;
perform public.ww__set_phase(g.id, 'done', null);
perform public.ww__terminate_set(s, stale, g.id, 'abandon');
n:= n + 1;
end loop;
return n;
end;
$function$;
