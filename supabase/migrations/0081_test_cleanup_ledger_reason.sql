-- 0081: 検証用アカウント掃除の台帳戻し入れ reason を追加（セキュリティ修正バッチ4 / G11）
--
-- 検証スクリプト（scripts/test-accounts.mjs）と本番掃除は、検証用アカウントを
-- 消す前に残高（無料・有料）を台帳へ戻し入れてゼロ化する。ティッカー検証が
-- 台帳外で直接付与した有料残高のような「台帳に無い残高」も、戻し入れ記録を
-- 残してから消すことで金額の出入りが追える形にする。
-- 既存 reason は 0072 の12種をそのまま引き継ぎ、'test_cleanup_reversal' を足すだけ。

alter table public.coin_ledger drop constraint if exists coin_ledger_reason_check;
alter table public.coin_ledger
  add constraint coin_ledger_reason_check
  check (reason = any (array[
    'welcome', 'daily_login', 'starter_login', 'purchase',
    'gift_sent', 'private_room', 'icon_purchase', 'refund',
    'purchase_refund', 'gacha', 'admin_grant', 'compensation',
    'test_cleanup_reversal'
  ]));
