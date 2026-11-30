-- 0069: 逆転回答のダミーを「ジャンル別バケツ＋完全ランダム」に変更（2026-11-30おぎ決定）
-- バケツ = そのジャンルの市民のお題ぜんぶ ＋ ダミー専用単語（ww_dummy_words）。
-- ウルフ側の単語は入れない（答えになり得ない単語だと常連にバレるため）。
-- 市民のお題のうち近すぎる相手がいる8語は ww_bucket_exclusions でバケツから外す（お題としては残る）。
-- 抽選はバケツから完全ランダム5件（0068の同カテゴリ優先を置き換え）。

create table if not exists public.ww_dummy_words (
  category text not null,
  word text not null,
  primary key (category, word)
);
create table if not exists public.ww_bucket_exclusions (
  word text primary key
);
alter table public.ww_dummy_words enable row level security;
alter table public.ww_bucket_exclusions enable row level security;
drop policy if exists ww_dummy_words_read on public.ww_dummy_words;
drop policy if exists ww_bucket_exclusions_read on public.ww_bucket_exclusions;
create policy ww_dummy_words_read on public.ww_dummy_words for select to authenticated using (true);
create policy ww_bucket_exclusions_read on public.ww_bucket_exclusions for select to authenticated using (true);
grant select on public.ww_dummy_words to authenticated, service_role;
grant select on public.ww_bucket_exclusions to authenticated, service_role;

insert into public.ww_dummy_words (category, word) values
('デジタル','ボイスチャット'),
('デジタル','ビデオ通話'),
('デジタル','オンライン会議'),
('デジタル','スマートウォッチ'),
('デジタル','充電ケーブル'),
('デジタル','ネットショッピング'),
('デジタル','クラウド'),
('デジタル','Apple pay'),
('デジタル','ネットバンキング'),
('デジタル','顔認証'),
('エンタメ','大喜利'),
('エンタメ','モノマネ'),
('エンタメ','新喜劇'),
('エンタメ','絵本'),
('エンタメ','ボードゲーム'),
('スポーツ','ドッジボール'),
('スポーツ','スカッシュ'),
('スポーツ','ハンドボール'),
('ファッション','セーター'),
('ファッション','ドレス'),
('ファッション','ハンドバッグ'),
('ファッション','ブレスレット'),
('乗り物','路面電車'),
('乗り物','トラック'),
('乗り物','パトカー'),
('乗り物','ドローン'),
('乗り物','ヨット'),
('乗り物','クルーズ船'),
('乗り物','漁船'),
('乗り物','ボート'),
('乗り物','ゴンドラ'),
('仕事','薬剤師'),
('仕事','介護士'),
('体・健康','ニキビ'),
('体・健康','日焼け'),
('場所','バスターミナル'),
('場所','民宿'),
('場所','ゲストハウス'),
('季節・イベント','お雑煮'),
('学校','掃除当番'),
('学校','図書委員'),
('家・暮らし','寮'),
('家・暮らし','別荘'),
('家・暮らし','リビング'),
('家・暮らし','片付け'),
('家電・日用品','枕'),
('恋愛','年の差恋愛'),
('恋愛','国際恋愛'),
('自然・天気','紅葉'),
('遊び・趣味','クロスワード'),
('遊び・趣味','アニメ鑑賞'),
('食べ物','お吸い物'),
('食べ物','中華スープ')
on conflict do nothing;

insert into public.ww_bucket_exclusions (word) values
('映画'),
('オオカミ'),
('ビーチ'),
('花火大会'),
('恋人つなぎ'),
('味噌ラーメン'),
('バゲット'),
('ホットミルク')
on conflict do nothing;

CREATE OR REPLACE FUNCTION public.ww__resolve_vote(p_game ww_games)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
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
-- ダミー5件：ジャンル別バケツから完全ランダム（2026-11-30おぎ決定、0069）
-- バケツ = 同カテゴリの市民のお題（ww_bucket_exclusions を除く）＋ ダミー専用単語（ww_dummy_words）
-- ウルフ側の単語はバケツに入れない（答えになり得ないとバレるため）。今の組の市民・ウルフは常に除外
-- （変数名を v_ 始まりにして ww_topics の列名との衝突を避ける）
select array_agg(word) into dummies from (
select word from (
select t.citizen as word from public.ww_topics t
where t.active and t.citizen not in (v_citizen, v_wolf)
and t.category is not distinct from sec.category
and t.citizen not in (select word from public.ww_bucket_exclusions)
union
select dm.word from public.ww_dummy_words dm
where dm.category is not distinct from sec.category
and dm.word not in (v_citizen, v_wolf)
) u
order by random()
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
$function$;
