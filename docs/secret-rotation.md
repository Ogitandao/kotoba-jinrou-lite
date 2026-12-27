# 秘密（kl_config）のローテーション手順

2026-12-27 セキュリティ修正バッチ7（G20）で作成。
秘密の値そのものはこの文書・チャット・リポジトリに書かない。

## 対象

| key | 用途 | 呼び出し側 | 受け側 |
|---|---|---|---|
| `push_secret` | Web Push 送信の認可 | DB トリガー／cron 関数（kl_config を毎回読む） | Edge Function `push-send` |
| `moderation_cron_secret` | モデレーション採点の認可 | pg_cron → pg_net（kl_config を毎回読む） | Edge Function `moderation-run` |
| `appeal_token` | 異議申立てシート連携の認可 | Apps Script | DB 関数 `kl__appeal_token_ok` |
| `vapid_public` / `vapid_private` | Web Push の VAPID 鍵 | — | Edge Function `push-send` |

呼び出し側はどれも実行のたびに kl_config を読むため、ローテーションは
kl_config の値の更新だけで完結する（Edge Function の再デプロイ不要）。
`appeal_token` だけは Apps Script 側の保持値も同時に差し替える。

## 手順（push_secret / moderation_cron_secret）

1. 新しい値を生成する。32バイト以上の暗号乱数を hex 化したもの
   （例：DB 内で `encode(gen_random_bytes(32), 'hex')`）。
   人が考えた文字列・パスワード流用はしない。
2. kl_config の該当 key を新しい値へ UPDATE する。
   この瞬間から、旧値で始まっていた実行中バッチは次の再確認点
   （push-send は10ユーザーごと／15秒ごと、moderation-run は
   ケース確定の直前）で止まる。新しい呼び出しは新値で通る。
3. ドレイン待ち：更新から1分待つ。実行中だったバッチが止まったこと、
   次の cron 実行（push は DM 到着時・呼び戻しは日次、
   moderation-run は5分毎）が正常に通ることを確認する。
   - 確認方法：cron.job_run_details の直近実行が succeeded であること。
     push の実送信テストは行わない（購読端末へ通知が飛ぶため）。
4. 漏えいが疑われる場合は、旧値がどこに残っていないか
   （メモ・スクリーンショット・共有ドキュメント）を確認する。

## 手順（appeal_token）

1. 新しい値を生成して kl_config を UPDATE する。
2. Apps Script 側の保持値を同じ値へ差し替える。
   差し替えが終わるまでシート連携は失敗する（安全側）ため、
   作業は短時間で続けて行う。
3. シート連携が1回通ることを確認する。

## VAPID 鍵について

VAPID 鍵を替えると既存の push 購読が全て無効になる
（購読は旧公開鍵で作られているため）。漏えいが疑われる場合を除き
ローテーションしない。替える場合は全ユーザーに再購読が必要になる
ことを前提に、告知とセットで計画する。

## 失効だけしたい場合（緊急停止）

該当 key の値を、誰も知らない新しい乱数へ UPDATE すればよい
（削除でもよい。push-send / moderation-run は値が無ければ
全て forbidden になり、実行中バッチも再確認で止まる）。
再開は正規の値を入れ直すだけ。
