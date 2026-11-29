-- 0067: プッシュ購読の所有者付け替え RPC
--
-- 背景（2026-11-29 おぎ実機報告）：同じ端末でアカウントを切り替えると、
-- 端末の購読（endpoint）は前のユーザーの行のまま残り、新しいユーザーが
-- 保存しようとしても RLS（42501）で弾かれる。そのため「ログアウトした
-- アカウント宛の通知が、今ログイン中のセッションに届く」事故が起きた。
-- ログアウト時の購読解除（クライアント側）で大半は防げるが、付け替え
-- 自体を可能にするため、security definer の保存 RPC を用意する。
--
-- 適用後、data-adapter の savePushSubscription をこの RPC 呼び出しに
-- 切り替えること（順序を逆にすると購読保存が全滅する）。
-- あわせて scripts/function-guards.py の WATCH に
-- kl_save_push_subscription を追加する。

create or replace function public.kl_save_push_subscription(
  p_endpoint text,
  p_p256dh text,
  p_auth text
)
returns void
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null then
    raise exception 'NOT_SIGNED_IN: ログインが必要です' using errcode = 'P0001';
  end if;
  -- endpoint は端末（ブラウザ）ごとに一意。誰の行であっても一旦消して、
  -- 今のユーザーの行として入れ直す＝付け替え
  delete from public.kl_push_subscriptions where endpoint = p_endpoint;
  insert into public.kl_push_subscriptions (user_id, endpoint, p256dh, auth)
  values (auth.uid(), p_endpoint, p_p256dh, p_auth);
end;
$$;

grant execute on function public.kl_save_push_subscription(text, text, text) to authenticated;
