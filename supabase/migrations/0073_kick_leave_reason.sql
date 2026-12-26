-- 0073: キック理由の追随（0072 room_events）
-- 手動キック（ww_kick_member）とマスター放置の強制キック
-- （kl__detect_stalls）の両経路で、room_members 削除前に
-- kl.leave_reason を設定し、自主退出と区別して room_events に残す。
-- 両関数とも適用直前の現行定義を取得し、責務・副作用を全て引き継いだ上で
-- 理由設定と削除後のリセットだけを追加する（function-guards 対象）。

create or replace function public.ww_kick_member(p_room uuid, p_target uuid)
returns void
language plpgsql
security definer
set search_path = public
as $function$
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
  perform public.ww__refresh_all_ready(p_room);
end;
$function$;

revoke all on function public.ww_kick_member(uuid, uuid) from public, anon;
grant execute on function public.ww_kick_member(uuid, uuid) to authenticated;

create or replace function public.kl__detect_stalls()
returns integer
language plpgsql security definer set search_path = public
as $function$
declare
  v_count integer := 0;
  r record;
  v_next_host uuid;
begin
  for r in
    select rm.id as room_id, rm.host_id, rm.all_ready_at, rm.capacity,
           (select count(*) from public.room_members m where m.room_id = rm.id) as members,
           (select m.last_heartbeat_at from public.room_members m
             where m.room_id = rm.id and m.user_id = rm.host_id) as host_hb
    from public.rooms rm
    where rm.status = 'lobby'
      and rm.is_private = false
      and rm.all_ready_at is not null
      and rm.all_ready_at <= now() - interval '5 minutes'
  loop
    -- 満室でなくなっていたらエピソード対象外
    if r.members <> r.capacity then
      continue;
    end if;
    insert into public.stall_events (room_id, master_id, all_ready_at, host_heartbeat_at)
    values (r.room_id, r.host_id, r.all_ready_at, r.host_hb)
    on conflict (room_id, all_ready_at) do nothing;
    if found then
      v_count := v_count + 1;

      -- 強制キック：マスターを退出させ、最古参へ移譲（残らなければ閉室）
      perform set_config('kl.leave_reason', 'stall_kick', true);
      delete from public.room_members
       where room_id = r.room_id and user_id = r.host_id;
      perform set_config('kl.leave_reason', '', true);

      select user_id into v_next_host
        from public.room_members
       where room_id = r.room_id
       order by joined_at
       limit 1;

      if v_next_host is not null then
        update public.rooms set host_id = v_next_host where id = r.room_id;
      else
        update public.rooms set status = 'closed' where id = r.room_id;
      end if;
      perform public.ww__refresh_all_ready(r.room_id);

      perform public.kl__send_system_dm(r.host_id,
        'あなたがマスターのルームで、参加者がそろって準備完了してから5分間ゲームが開始されなかったため、マスターを交代しました。' || chr(10) || chr(10)
        || '待っている参加者のために、開始できないときは早めにルームを解散するか、声をかけてください。そろったまま開始しない状態が繰り返し確認されると、利用制限の対象になります。');
    end if;
  end loop;
  return v_count;
end;
$function$;

revoke execute on function public.kl__detect_stalls() from public, anon, authenticated;
