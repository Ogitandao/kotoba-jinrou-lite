-- 0068: 逆転回答のダミー抽選を「同カテゴリ優先」に是正
-- 従来は優先グループに全カテゴリの市民側単語が入っており、同カテゴリのダミーが
-- ほぼ出なかった（実測: デジタルペアで15回中0件）。2026-11-23決定の本来仕様に復帰。
-- 優先グループ = 同カテゴリの単語（市民側・ウルフ側）。不足分のみ全カテゴリから補充。

create or replace function public.ww__resolve_vote(p_game public.ww_games)
returns void
language plpgsql security definer set search_path = public
as $$
declare
sec public.ww_game_secrets%rowtype;
room public.rooms%rowtype;
top_count integer;
top_targets uuid[];
exiled uuid;
v_citizen text;
v_wolf text;
dummies text[];
begin
select * into sec from public.ww_game_secrets where game_id = p_game.id;
select * into room from public.rooms where id = p_game.room_id;

select max(c) into top_count from (
select count(*) as c from public.ww_votes
where game_id = p_game.id and vote_round = p_game.vote_round
and target_id is not null
group by target_id
) t;

if top_count is null then
update public.ww_games set exiled_id = null where id = p_game.id;
perform public.ww__record_vote_skips(p_game);
perform public.ww__finish(p_game, 'wolves', 'no_votes');
return;
end if;

select array_agg(target_id) into top_targets from (
select target_id, count(*) as c from public.ww_votes
where game_id = p_game.id and vote_round = p_game.vote_round
and target_id is not null
group by target_id
) t where c = top_count;

if array_length(top_targets, 1) > 1 then
if not p_game.extended then
update public.ww_games set extended = true, vote_round = 2, votes_cast = 0
where id = p_game.id;
perform public.ww__set_phase(p_game.id, 'discussion', now() + interval '60 seconds');
else
update public.ww_games set exiled_id = null where id = p_game.id;
perform public.ww__record_vote_skips(p_game);
perform public.ww__finish(p_game, 'wolves', 'tie');
end if;
return;
end if;

exiled:= top_targets[1];
update public.ww_games set exiled_id = exiled where id = p_game.id;
p_game.exiled_id:= exiled;
perform public.ww__record_vote_skips(p_game);

if exiled = any (sec.wolf_ids) then
if room.reversal_enabled then
v_citizen:= sec.citizen_topic;
v_wolf:= sec.wolf_topic;
-- ダミー5件：同カテゴリの単語（市民側・ウルフ側）を優先し、不足分のみ全カテゴリから補充。ウルフのお題は絶対に含めない
-- （変数名を v_ 始まりにして ww_topics の列名との衝突を避ける）
select array_agg(word) into dummies from (
select word from (
select t.citizen as word, 0 as grp from public.ww_topics t
where t.active and t.citizen not in (v_citizen, v_wolf)
              and t.category is not distinct from sec.category
union
select t.wolf as word, 0 as grp from public.ww_topics t
where t.active and t.wolf not in (v_citizen, v_wolf)
and t.category is not distinct from sec.category
union
select t.citizen as word, 1 as grp from public.ww_topics t
where t.active and t.citizen not in (v_citizen, v_wolf)
union
select t.wolf as word, 1 as grp from public.ww_topics t
where t.active and t.wolf not in (v_citizen, v_wolf)
) u
group by word
order by min(grp), random()
limit 5
) d;
update public.ww_games
set reversal_choices = (
select array_agg(w order by random())
from unnest(array_prepend(v_citizen, coalesce(dummies, array[]::text[]))) as w
)
where id = p_game.id;
perform public.ww__set_phase(p_game.id, 'reversal', now() + interval '30 seconds');
else
perform public.ww__finish(p_game, 'citizens', 'wolf_exiled');
end if;
else
perform public.ww__finish(p_game, 'wolves', 'citizen_exiled');
end if;
end;
$$;
