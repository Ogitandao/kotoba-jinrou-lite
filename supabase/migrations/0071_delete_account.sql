-- 0071: アカウント削除 RPC（kl_delete_my_account）
--
-- 根拠：
-- ・利用規約 第6条：アプリ内の手続きでいつでもアカウントを削除できる。
--   削除するとコイン・ギフト・人気度は消滅し、復旧できない。
-- ・プライバシーポリシー §5：プロフィール・投稿は削除時に削除する。
--   通報・モデレーション・処分の記録は保管期間（通常1年、重大なものは
--   3年）まで残す。コインの記録は法令の範囲で保管する。
--
-- 消え方の方針（現行の外部キー設定に合わせる）：
-- ・profiles を参照するほぼ全てのテーブルは cascade のため、
--   auth.users を消すと profiles ごと連鎖して消える。
-- ・reports.target_user_id と moderation_cases.target_user_id は
--   SET NULL のため、対象だった行は名前が消えた状態で残る
--   （通報・モデレーション記録の保管方針と一致する）。
-- ・penalty_events は cascade で消える（現行スキーマの設計どおり。
--   ここは変えない）。
--
-- auth.users を消す前に手作業で付け替える必要があるもの：
-- (a) kl_groups.created_by（cascade＋NOT NULL）：作成者が消えると
--     グループごと消え、他のメンバーの発言履歴まで消えてしまう。
--     他のメンバーがいるグループは、最古参の他のメンバーへ
--     作成者を引き継ぐ。他のメンバーがいないグループは
--     cascade で消えてよい。
-- (b) ww_votes.target_id / ww_games.exiled_id（NO ACTION）：
--     そのままだと削除が止まってしまうため、先に NULL へ付け替える
--     （どちらも NULL 可の列）。
-- (c) 外部キーの無いユーザーID配列（ww_sets.player_ids /
--     terminated_user_ids / terminate_after_game_user_ids、
--     ww_game_secrets.wolf_ids）：array_remove で取り除く。
--
-- 生年月日ガード（kl__require_birthdate）は入れない。
-- 削除はいつでもできるべきものだからである。

create or replace function public.kl_delete_my_account()
returns void
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_uid uuid := auth.uid();
begin
  if v_uid is null then
    raise exception 'NOT_AUTHENTICATED: ログインしていません';
  end if;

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

  -- (c) 外部キーの無いユーザーID配列からの除去
  update public.ww_sets
     set player_ids = array_remove(player_ids, v_uid),
         terminated_user_ids = array_remove(terminated_user_ids, v_uid),
         terminate_after_game_user_ids =
           array_remove(terminate_after_game_user_ids, v_uid)
   where v_uid = any(player_ids)
      or v_uid = any(terminated_user_ids)
      or v_uid = any(terminate_after_game_user_ids);
  update public.ww_game_secrets
     set wolf_ids = array_remove(wolf_ids, v_uid)
   where v_uid = any(wolf_ids);

  -- (d) 本体：auth.users を消すと profiles 以下が cascade で消える
  delete from auth.users where id = v_uid;
end;
$$;

grant execute on function public.kl_delete_my_account() to authenticated;
