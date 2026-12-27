-- セキュリティ修正バッチ3（G06〜G09＋G25同根）第2段：直接アクセス封鎖。
-- 前提: 0078 のビュー／RPC 経由クライアントが本番デプロイ済みであること。
--
-- 1. profiles（G06/G07）: 公開列だけ列単位 SELECT を許可し、直接
--    INSERT/UPDATE を全廃する。非公開列は kl_my_profile（本人のみ）。
--    ガードトリガーも created_at / name_decided_at まで拡張し多重防御。
-- 2. メッセージ4表（G09）: 元テーブルへの直接 SELECT を全廃し、
--    マスク済みビュー経由のみにする。Realtime publication からも外す
--    （postgres_changes は行全体を配信するため。DM 到着は 0078 の
--    プライベート Broadcast へ移行済み）。ww_games も reversal_choices 等が
--    行全体配信で漏れるため外す（クライアントはポーリングで取得）。
-- 3. お題秘匿（G08）: ww_topics / ダミーバケツ / 除外リスト /
--    ww_player_topics の直接 SELECT を全廃。さらに、出荷済みクライアントに
--    同梱されていた本番ペアは「知られている前提」で、カテゴリ内で
--    ペアの組み替え（ランダム置換）を実施する。語彙・カテゴリ・件数は
--    不変で、組み替え結果は DB 内にのみ存在する（このファイルにも
--    結果ペアは書かない）。進行中ゲームは ww_game_secrets /
--    ww_player_topics にコピー済みのため影響を受けない。
-- 4. 同根の列制限（G25）: rooms / room_members / ww_sets / ww_games /
--    kl_group_members の内部列を伏せ、icons / gift_catalog は
--    active 行のみ読めるようにする。旧パスワードハッシュは null 化。
-- 5. 全テーブルから TRUNCATE / TRIGGER / REFERENCES を剥奪する
--    （TRUNCATE は RLS を素通りするため、残っていると全消しが可能）。

-- ---------------------------------------------------------------------------
-- 1. profiles
-- ---------------------------------------------------------------------------
revoke all on public.profiles from public, anon, authenticated;
grant select (id, public_id, display_name, icon_key, icon_emoji, icon_bg,
              bio, popularity, wordwolf_wins, last_seen_at)
  on public.profiles to authenticated;
drop policy if exists "profiles: insert own" on public.profiles;
drop policy if exists "profiles: update own" on public.profiles;

-- ガードトリガー拡張：既存の責務（popularity / wordwolf_wins / public_id /
-- penalty_until / rules_agreed_at / birthdate の巻き戻し）を全て引き継ぎ、
-- created_at / name_decided_at / last_seen_at を追加する。
create or replace function public.profiles_guard_server_fields()
returns trigger
language plpgsql
as $function$
begin
  if current_user not in ('postgres', 'service_role') then
    new.popularity := old.popularity;
    new.wordwolf_wins := old.wordwolf_wins;
    new.public_id := old.public_id;
    new.penalty_until := old.penalty_until;
    new.rules_agreed_at := old.rules_agreed_at;
    new.birthdate := old.birthdate;
    new.created_at := old.created_at;
    new.name_decided_at := old.name_decided_at;
    new.last_seen_at := old.last_seen_at;
  end if;
  return new;
end;
$function$;

do $$
begin
  alter table public.profiles
    add constraint profiles_icon_emoji_len check (length(icon_emoji) <= 16);
exception when duplicate_object then null;
end $$;
do $$
begin
  alter table public.profiles
    add constraint profiles_icon_bg_len check (length(icon_bg) <= 32);
exception when duplicate_object then null;
end $$;

-- ---------------------------------------------------------------------------
-- 2. メッセージ4表：直接 SELECT 全廃＋publication 除外
-- ---------------------------------------------------------------------------
revoke all on public.dm_messages from public, anon, authenticated;
revoke all on public.kl_group_messages from public, anon, authenticated;
revoke all on public.ww_room_messages from public, anon, authenticated;
revoke all on public.ww_messages from public, anon, authenticated;

do $$
declare
  t text;
begin
  foreach t in array array['dm_messages', 'kl_group_messages', 'ww_messages', 'ww_room_messages', 'ww_games']
  loop
    if exists (
      select 1 from pg_publication_tables
      where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = t
    ) then
      execute format('alter publication supabase_realtime drop table public.%I', t);
    end if;
  end loop;
end $$;

-- ---------------------------------------------------------------------------
-- 3. お題秘匿＋ペア組み替え
-- ---------------------------------------------------------------------------
revoke all on public.ww_topics from public, anon, authenticated;
revoke all on public.ww_dummy_words from public, anon, authenticated;
revoke all on public.ww_bucket_exclusions from public, anon, authenticated;
revoke all on public.ww_player_topics from public, anon, authenticated;
drop policy if exists ww_dummy_words_read on public.ww_dummy_words;
drop policy if exists ww_bucket_exclusions_read on public.ww_bucket_exclusions;
drop policy if exists "ww_player_topics: read own only" on public.ww_player_topics;

do $$
declare
  attempt integer := 0;
  bad integer;
begin
  loop
    attempt := attempt + 1;
    if attempt > 100 then
      raise exception 'topic rotation: valid permutation not found';
    end if;
    drop table if exists pg_temp.kl_topic_rotation;
    -- カテゴリ内でランダム順に並べ、人狼語を k 個ずらして割り当てる
    -- （ずらしにより「元のペアのまま」が構造的に起きない）
    create temp table kl_topic_rotation on commit drop as
    with base as (
      select id, category, citizen, wolf,
             row_number() over (partition by category order by random()) as rn,
             count(*) over (partition by category) as n
      from public.ww_topics
    ),
    cats as (
      select category, 1 + floor(random() * (max(n) - 1))::int as k
      from base group by category
    ),
    shifted as (
      select b.id, b.category, b.citizen,
             (select b2.wolf from base b2
               where b2.category is not distinct from b.category
                 and b2.rn = ((b.rn - 1 + c.k) % b.n) + 1
             ) as new_wolf
      from base b
      join cats c on c.category is not distinct from b.category
    )
    select * from shifted;

    -- 不正条件: 市民語=人狼語／旧ペア（向き問わず）と一致／新ペア重複
    select count(*) into bad
    from pg_temp.kl_topic_rotation r
    where r.citizen = r.new_wolf
       or exists (
         select 1 from public.ww_topics t
         where (t.citizen = r.citizen and t.wolf = r.new_wolf)
            or (t.citizen = r.new_wolf and t.wolf = r.citizen)
       )
       or exists (
         select 1 from pg_temp.kl_topic_rotation r2
         where r2.id <> r.id
           and ((r2.citizen = r.citizen and r2.new_wolf = r.new_wolf)
             or (r2.citizen = r.new_wolf and r2.new_wolf = r.citizen))
       );
    exit when bad = 0;
  end loop;

  update public.ww_topics t
     set wolf = r.new_wolf
    from pg_temp.kl_topic_rotation r
   where t.id = r.id;
end $$;

-- ---------------------------------------------------------------------------
-- 4. 同根の列制限（G25）
-- ---------------------------------------------------------------------------
update public.rooms set password_hash = null where password_hash is not null;
revoke all on public.rooms from public, anon, authenticated;
grant select (id, host_id, title, is_private, beginner_welcome, capacity,
              status, reversal_enabled, created_at, updated_at, all_ready_at,
              genre, lobby_since_at)
  on public.rooms to authenticated;

revoke all on public.room_members from public, anon, authenticated;
grant select (room_id, user_id, joined_at, ready)
  on public.room_members to authenticated;

revoke all on public.kl_group_members from public, anon, authenticated;
grant select (group_id, user_id, joined_at)
  on public.kl_group_members to authenticated;

revoke all on public.ww_sets from public, anon, authenticated;
grant select (id, room_id, status, games_per_set, player_ids, created_at, finished_at)
  on public.ww_sets to authenticated;

revoke all on public.ww_games from public, anon, authenticated;
grant select (id, set_id, room_id, game_index, phase, phase_version,
              phase_started_at, phase_deadline_at, discussion_seconds,
              vote_round, extended, votes_cast, created_at)
  on public.ww_games to authenticated;

drop policy if exists "icons: read all (authenticated)" on public.icons;
create policy "icons: read active (authenticated)"
  on public.icons for select to authenticated using (active);
drop policy if exists "gift_catalog: read all (authenticated)" on public.gift_catalog;
create policy "gift_catalog: read active (authenticated)"
  on public.gift_catalog for select to authenticated using (active);

-- ---------------------------------------------------------------------------
-- 5. 全テーブルの破壊権限剥奪（今後の新規テーブルにも付かないよう既定も変更）
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
begin
  for r in
    select tablename from pg_tables where schemaname = 'public'
  loop
    execute format(
      'revoke truncate, trigger, references on public.%I from public, anon, authenticated',
      r.tablename);
  end loop;
end $$;

alter default privileges for role postgres in schema public
  revoke truncate, trigger, references on tables from public, anon, authenticated;
