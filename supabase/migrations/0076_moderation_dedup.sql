-- =============================================================================
-- 0076_moderation_dedup.sql — モデレーション重複判定の封鎖（G03〜G05）
-- =============================================================================
-- 監査指摘: X-3e37975fd9 / X-cbef2c24c1 / X-06f486404d（G03）、
--           F-e0201f9a54 / X-3e7c787877（G04）、
--           F-20f62beace / X-73765facd6 / F-4aeca6cb02（G05）
--
-- 共有関数の再定義にあたり、現行定義（pg_get_functiondef）を全て読み、
-- 責務・副作用を洗い出して引き継いだ（下記。消した責務は無い）:
-- - kl_report: 認証／kind・理由検証／通報者ブロック／対象から投稿者導出／
--   対象なし・自己通報の拒否／24時間重複防止／1日20件／reports挿入／
--   reports_total加算／受付DM／{ok:true}。追加: プロフィール実在確認と
--   target_ref正規化・通報時点スナップショット、発言本文の証拠固定、
--   同一通報者の直列化（advisory lock）。
-- - kl__moderation_sweep: 通報集約→ケース化（面別スナップショット・文脈）／
--   通報者trust重み・同室半減／NG照合／仮非表示（重み3.0）＋投稿者DM／
--   マスター放置の確定（stall_events・警告DM・afk処分）。追加: sweep直列化、
--   1コンテンツ=1ケース（未判定へ合流・判定済みは閉じる）、証拠優先、
--   本文なし通報のクローズ。戻り値に attached/closed を追加（互換）。
-- - kl__finalize_case: 判定済みskip／スコア閾値（severe・instant・mid・DM緩和）／
--   flow判定／非表示・解除／エピソード上限（同一面24hで2件）／処分適用／
--   ケース更新／通報ステータス／通報者trust・結果DM・虚偽通報の警告と
--   通報ブロック。追加: ケース行ロック、対象プロフィール行ロック、
--   NULL対象のクローズ、判定済み重複ケースのクローズ、flowのdistinct化、
--   非表示解除ガード、判定記録（tombstone）への記録。
-- - kl__apply_harassment_penalty: 90日窓の階段（警告→7日→30日→無期限、
--   severeは即無期限）／penalty_until更新／penalty_events記録／処分DM。
--   追加: NULL対象の拒否とプロフィール行ロックのみ。
--
-- あわせて reports への直接INSERT（回数制限・ブロック・自己通報防止の迂回）を
-- 廃止し、モデレーション系テーブルへの TRUNCATE 等の直接破壊権限も剥奪する。
-- 0075 の default privileges により新規関数へ PUBLIC EXECUTE は付かないため、
-- 公開RPC（kl_report）は authenticated へ、finalize は service_role へ明示GRANT。
-- =============================================================================

-- ---------- スキーマ：証拠スナップショットとコンテンツ同一性 ----------

alter table public.reports add column if not exists target_snapshot text;
alter table public.moderation_cases add column if not exists content_key text;

comment on column public.reports.target_snapshot is
  '通報時点の対象本文（プロフィールは表示名＋自己紹介、発言は本文）。判定前に戻す・消す回避を防ぐ証拠。';
comment on column public.moderation_cases.content_key is
  '1コンテンツ=1ケースの同一性キー（面＋発言ID、プロフィールは対象＋本文ハッシュ）。';

-- 判定記録：ケース本体が保持期限で削除された後も、同一コンテンツの
-- 再通報で新規ケース・再処分・trust稼ぎが起きないための最小記録（本文は持たない）
create table if not exists public.moderation_content_keys (
  content_key text primary key,
  outcome text not null check (outcome in ('upheld', 'dismissed')),
  created_at timestamptz not null default now()
);
alter table public.moderation_content_keys enable row level security;
revoke all on table public.moderation_content_keys from public, anon, authenticated;

create or replace function public.kl__moderation_content_key(
  p_surface text, p_target_ref uuid, p_target_user uuid, p_snapshot text)
returns text
language sql immutable
as $$
  select case
    when p_surface = 'profile' and p_target_user is not null and p_snapshot is not null
      then 'profile:' || p_target_user::text || ':' || md5(p_snapshot)
    when p_surface <> 'profile' and p_target_ref is not null
      then p_surface || ':' || p_target_ref::text
    else null end
$$;
revoke execute on function public.kl__moderation_content_key(text, uuid, uuid, text)
  from public, anon, authenticated;

-- 既存ケースへ content_key を付与。同一コンテンツの重複が既にある場合は
-- 最古の1件だけがキーを持ち、残りは履歴として残す（finalize 側の重複
-- チェックが面＋target_ref／プロフィール本文でも効くため再処分は起きない）。
with keyed as (
  select id,
         public.kl__moderation_content_key(surface, target_ref, target_user_id, snapshot_text) as k,
         row_number() over (
           partition by public.kl__moderation_content_key(surface, target_ref, target_user_id, snapshot_text)
           order by created_at asc, id asc) as rn
  from public.moderation_cases
)
update public.moderation_cases c
set content_key = keyed.k
from keyed
where c.id = keyed.id and keyed.k is not null and keyed.rn = 1
  and c.content_key is null;

create unique index if not exists moderation_cases_content_key_uidx
  on public.moderation_cases (content_key) where content_key is not null;
create index if not exists moderation_cases_surface_ref_idx
  on public.moderation_cases (surface, target_ref) where target_ref is not null;
create index if not exists reports_pending_idx
  on public.reports (status, case_id) where status = 'pending' and case_id is null;

-- 判定済み既存ケースの判定記録を移す（upheld を優先）
insert into public.moderation_content_keys (content_key, outcome)
select distinct on (k) k, outcome
from (
  select public.kl__moderation_content_key(surface, target_ref, target_user_id, snapshot_text) as k,
         case when decision = 'dismissed' then 'dismissed' else 'upheld' end as outcome,
         created_at
  from public.moderation_cases
  where scored_at is not null or decision in ('warned', 'penalized', 'dismissed')
) t
where k is not null
order by k, case when outcome = 'upheld' then 0 else 1 end, created_at asc
on conflict (content_key) do nothing;

-- ---------- 通報入口の封鎖（kl_report 経由のみ） ----------

drop policy if exists "reports: insert own" on public.reports;
revoke insert, update, delete, truncate, references, trigger
  on table public.reports from public, anon, authenticated;
revoke insert, update, delete, truncate, references, trigger
  on table public.moderation_cases from public, anon, authenticated;
revoke insert, update, delete, truncate, references, trigger
  on table public.reporter_stats from public, anon, authenticated;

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
    select sender_id, body into v_target_user, v_snapshot from public.dm_messages where id = p_target_ref;
  elsif p_target_kind = 'room_message' then
    select sender_id, body into v_target_user, v_snapshot from public.ww_room_messages where id = p_target_ref;
  elsif p_target_kind = 'game_message' then
    select sender_id, body into v_target_user, v_snapshot from public.ww_messages where id = p_target_ref;
  elsif p_target_kind = 'group_message' then
    select sender_id, body into v_target_user, v_snapshot from public.kl_group_messages where id = p_target_ref;
  end if;
  if v_target_user is null then
    raise exception 'TARGET_NOT_FOUND: 対象が見つかりません' using errcode = 'P0001';
  end if;
  if v_target_user = me then
    raise exception 'CANNOT_REPORT_SELF: 自分の投稿は通報できません' using errcode = 'P0001';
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
      from public.profiles where id = g.target_user_id;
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
    if v_outcome = 'upheld' then
      update public.reporter_stats
      set reports_upheld = reports_upheld + 1,
          trust_score = least(2.0, trust_score + 0.1), updated_at = now()
      where user_id = v_reporter;
      perform public.kl__send_system_dm(v_reporter,
        '以前通報いただいた件について、ルール違反を確認し、対応しました。ご協力ありがとうございました。' || chr(10)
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

CREATE OR REPLACE FUNCTION public.kl__apply_harassment_penalty(p_user uuid, p_severe boolean, p_reason_label text, p_case_id uuid)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  v_prior integer;
  v_n integer;
  v_minutes integer;
  v_step integer;
  v_prev_until timestamptz;
  v_until timestamptz;
  v_event uuid;
  v_body text;
  v_next_label text;
begin
  if p_user is null then
    raise exception 'TARGET_NOT_FOUND: 処分対象が存在しません' using errcode = 'P0001';
  end if;
  -- 同一対象への同時処分で階段カウントが競合しないよう直列化
  perform 1 from public.profiles where id = p_user for update;
  -- 90日窓（U2）：窓の外の確定違反は数えない
  select count(*) into v_prior
  from public.penalty_events
  where user_id = p_user and track = 'harassment'
    and kind in ('warning', 'violation')
    and created_at > now() - interval '90 days';
  v_n := v_prior + 1;

  if not p_severe and v_n = 1 then
    -- 通常カテゴリ1件目：警告のみ（§5.2）
    insert into public.penalty_events (user_id, track, kind, step, minutes)
    values (p_user, 'harassment', 'warning', 0, 0)
    returning id into v_event;
    perform public.kl__send_system_dm(p_user,
      'あなたの発言が「ことば人狼」のルールに違反すると確認されました。今回は警告のみで、利用制限はありません。' || chr(10) || chr(10)
      || '■ 理由：' || p_reason_label || chr(10) || chr(10)
      || '次に同じ違反が確認された場合、利用制限（7日間〜）の対象になります。みんなが気持ちよく遊べるよう、ご協力をお願いします。');
    return jsonb_build_object('action', 'warning', 'count', v_n, 'eventId', v_event);
  end if;

  if p_severe or v_n >= 4 then
    v_minutes := -1; v_step := 3;
  elsif v_n = 2 then
    v_minutes := 10080; v_step := 1;
  else
    v_minutes := 43200; v_step := 2;
  end if;

  select penalty_until into v_prev_until from public.profiles where id = p_user;
  if v_minutes = -1 then
    v_until := 'infinity'::timestamptz;
  else
    v_until := greatest(coalesce(v_prev_until, now()), now()) + make_interval(mins => v_minutes);
  end if;
  update public.profiles set penalty_until = v_until where id = p_user;

  insert into public.penalty_events (user_id, track, kind, step, minutes, penalty_until)
  values (p_user, 'harassment', 'violation', v_step, v_minutes, v_until)
  returning id into v_event;

  -- §5.1（無期限は期間表記と次段階の文を差し替える）
  v_body := 'あなたの発言・行為が「ことば人狼」のルール（嫌がらせ・暴言等）に違反すると確認されたため、利用制限を行いました。' || chr(10) || chr(10)
    || '■ 理由：' || p_reason_label || chr(10)
    || '■ 制限内容：ゲームへの参加・ルーム作成ができません（ロビー・DM・フレンドは使えます）' || chr(10);
  if v_minutes = -1 then
    v_body := v_body || '■ 制限期間：無期限（解除には異議申し立ての審査が必要です）' || chr(10) || chr(10)
      || '心当たりがない場合は、運営への異議申し立てができます（1回まで）。';
  else
    v_next_label := case when v_step = 1 then '30日間' else '無期限' end;
    v_body := v_body || '■ 制限期間：' || to_char(now() at time zone 'Asia/Tokyo', 'YYYY年MM月DD日 HH24時MI分')
      || ' 〜 ' || to_char(v_until at time zone 'Asia/Tokyo', 'YYYY年MM月DD日 HH24時MI分') || chr(10) || chr(10)
      || '違反が重なると、制限期間はさらに長くなります（次回は' || v_next_label || '）。心当たりがない場合は、運営への異議申し立てができます（1回まで）。';
  end if;
  perform public.kl__send_system_dm(p_user, v_body);

  return jsonb_build_object('action', 'penalty', 'count', v_n, 'step', v_step,
    'minutes', v_minutes, 'until', v_until, 'eventId', v_event);
end;
$function$;

revoke execute on function public.kl_report(text, uuid, uuid, text, text)
  from public, anon;
grant execute on function public.kl_report(text, uuid, uuid, text, text)
  to authenticated;
revoke execute on function public.kl__moderation_sweep()
  from public, anon, authenticated;
revoke execute on function public.kl__finalize_case(uuid, jsonb)
  from public, anon, authenticated;
grant execute on function public.kl__finalize_case(uuid, jsonb) to service_role;
revoke execute on function public.kl__apply_harassment_penalty(uuid, boolean, text, uuid)
  from public, anon, authenticated;
