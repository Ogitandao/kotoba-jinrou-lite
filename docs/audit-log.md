# 監査ログ・記録基盤（正本）

2026-12-17 おぎ指示「ログ取る話、ことば人狼にも入れないとダメだね」
「課金の導線とかとくに」。migration `0072_audit_log_foundation.sql`。
人狼NIGHT `docs/audit-log.md`（0057）と同等水準に揃える。

**適用状態: 適用済み（2026-12-26）。** Lite用トークンへ切り替え後、
Management APIで0072を適用し、`scripts/verify-audit-log-db.mjs` の実DB検証を通過。
キック理由は0073で手動キック（`kick`）とマスター放置の強制キック
（`stall_kick`）の両経路へ追随した。0074で追記専用ガードの
recordフィールド参照を修正（アカウント削除時の匿名化を止めていた）。

## 調査結果（0072前）

| 対象 | 既存 | 不足 |
|---|---|---|
| コイン台帳 | coin_ledger（delta無料/有料・理由・ref・時刻、RPC原子化） | 残高前後なし、冪等キーなし、メタデータなし、**アカウント削除でcascade消滅**、append-onlyは名目のみ（トリガーなし） |
| ギフト | gift_history（送信/受信/種別/価格/時刻）＋台帳＋人気度同一Tx | 数量・単価・経路・部屋・冪等キー・状態なし、削除で消滅 |
| 部屋イベント | なし（rooms/room_membersの現在状態のみ） | 入室/退出/キック/解散/マスター移譲/試合開始終了が残らない |
| ログイン | profiles.last_seen_at、ログインボーナス台帳 | 日次ログイン記録なし |
| 称号 | 称号自体なし（アイコン所有 user_icons: acquired_via） | 付与者・支払額なし |
| モデレーション | reports / moderation_cases / penalty_events / appeals / reporter_stats（NIGHT同等以上） | 監査イベントへの集約なし（実体記録は十分） |
| 課金 | 未実装（reason 'purchase' の予約のみ） | 注文記録なし |
| ガチャ | 未実装 | 記録テーブルなし |

## 0072で入れるもの

- coin_ledger: 残高前後（無料/有料）・冪等キー（unique）・metadata。
  既存RPCは書き換えず、INSERTトリガーで残高前後を自動補完
  （財布更新→台帳INSERTの順を利用。共有関数の再定義を避けるため）。
  理由に purchase_refund / gacha / admin_grant / compensation 追加。
  user FKを set null 化し、削除後も匿名化して残す。
- gift_history: quantity / unit_price / via / room_id / idempotency_key /
  status / popularity_delta。送受信者FKを set null 化。
- audit_events / room_events 新設。部屋イベントはトリガーで自動記録
  （作成/解散/入室/退出/マスター移譲/試合開始・終了）。
  キックと自主退出の区別は、呼び出し側が
  `set local kl.leave_reason = 'kick'` 等を設定した場合のみ残る
  （0073で手動キックと放置キックの両経路へ組み込み済み）。
- ログイン: profiles.last_seen_at 更新フックで login_daily（JST日次1件・冪等）。
- 追記専用トリガー: coin_ledger / gift_history / audit_events /
  room_events / gacha_draws / coin_order_events。
  例外は匿名化null化と `set kl.allow_audit_purge='on'` のパージのみ。
- RLS: 監査系は service_role のみ。coin_orders / gacha_draws は本人のSELECT可。
- user_icons: granted_by / price_paid。

## Google Play課金（課金実装前に用意済み）

- `coin_orders`: Play注文ID（unique＝冪等キー）/ 商品ID / 付与コイン /
  金額（最小通貨単位）/ 通貨 / 購入トークンのハッシュ（原文は保存しない）/
  レシート検証結果jsonb / 状態（pending/granted/refunded/chargeback/
  refunded_unrecovered/rejected）/ 台帳対応（ledger_id・refund_ledger_id）/
  回収・未回収コイン / 購入・返金時刻。
- `coin_order_events`: 状態遷移の追記専用履歴
  （received/verified/granted/rejected/refund_received/
  coins_recovered/chargeback_received）。
- 購入フロー: クライアント購入 → Edge Functionが Play Developer API で
  レシート検証 → `kl_record_play_purchase`（service_role専用RPC）で
  注文記録＋有料コイン付与＋台帳（reason purchase、冪等キー `play:<注文ID>`）＋
  監査イベントを1トランザクション。同一注文IDの再送は既存結果を返し二重付与しない。
  検証に失敗した購入は付与せず、rejected として残す運用にすること
  （その場合は kl_record_play_purchase を呼ばず、注文行を直接入れるか
  専用RPCを課金実装時に追加）。
- 返金/チャージバック: RTDN（Real-time Developer Notifications）受信 →
  `kl_record_play_refund` で状態遷移＋コイン回収＋台帳
  （reason purchase_refund、冪等キー `play-refund:<注文ID>`）を1Tx。

### 返金時のコイン回収方針（2026-12-27おぎ決定）

おぎの表現で「返金された購入は無かったことにする運用」。
従来方針「ギフト送信済み分は受信者の人気度を巻き戻さない
（不正濃厚時のみモデレーション）」は2026-12-27に廃止され、
下記2の全件回収に置き換わった。

1. 残高は有料残高 → 無料残高の順に、付与コイン数まで全額回収する。
2. 既にギフトに使われた分も全件回収する。具体的には受信者の
   人気度を巻き戻す。ギフト回収（人気度巻き戻し）した分は
   金額として回収済みにカウントする。未回収額は
   「付与分 − 残高から回収した分 − ギフト回収した分」で計算し、
   ギフト回収で賄えた分は未回収に残さない。
3. 非公開ルーム代などサービス消費済みで回収できない分は
   `unrecovered_coins` に記録し、状態は `refunded_unrecovered`。
   残高をマイナスにはしない。未回収分を将来の付与から相殺するかは
   運営判断（記録は残るので遡って適用可能）。
4. 返金・未回収を繰り返すユーザーは制限する（2026-12-27おぎ決定）。
   返金回数と未回収累計を記録で追い、一定の線を超えたら課金と
   非公開ルーム作成を止め、返金対象の購入で開いた部屋が残っていれば
   閉じる。それでも繰り返す場合とチャージバックを繰り返す場合は
   処分（凍結）対象として moderation_cases へ繋ぐ。
   回数・金額の線引きは課金実装時に決める。

**実装状態（2026-12-27実物確認）**：現行 `kl_record_play_refund`
（0072）は残高回収のみで、人気度巻き戻しは未実装。
課金実装時に実装変更が必要（DB適用はLiteトークン切替時）。
必要な変更の洗い出し：

- 対象テーブルは `profiles.popularity`（集計値のみ、増減履歴テーブルなし。
  `check (popularity >= 0)` あり）と `gift_history`
  （sender_id／receiver_id／price／created_at、0072で
  quantity／unit_price／via／room_id／idempotency_key／
  status='completed'|'refunded'／popularity_delta を追加）。
  人気度加算は `kl_send_gift`（現行定義は0057）が
  `popularity = popularity + price` で行う。減算経路は現状なし。
  profiles のガードトリガーは SECURITY DEFINER RPC（postgres）／
  service_role の更新を通すため、巻き戻しRPCからの減算は可能。
- ギフトと注文の直接の紐付けはない。コインは財布で混ざり、
  消費は無料分から先（`kl_spend_coins`）。追えるのは
  `coin_ledger` の gift_sent 行（ref_id = gift_history.id、
  delta_free／delta_paid の内訳付き）まで。どの購入のコインで
  送ったかは特定できないため、課金実装時に「対象ギフトの特定ルール」
  （例：購入時刻以降に送信されたギフトを新しい順に、未回収額まで。
  有料分で送った分のみか価格全額か）の決定と実装が必要。
- `kl_send_gift` は gift_history に sender／receiver／gift_key／price
  しか入れていないため、新規ギフトの popularity_delta／unit_price は
  null のまま（0072の補完は既存行のみ）。巻き戻し額の正本を
  price にするか、送信時に popularity_delta を入れるよう
  `kl_send_gift` を直すか、実装時に決める。
- 二重巻き戻し防止：`kl_record_play_refund` 自体は注文状態で
  冪等（refunded 等なら duplicate を返す）だが、ギフト単位の
  巻き戻し済み記録がない。gift_history.status を
  'completed' → 'refunded' に更新する想定でも、追記専用ガード
  （0072／0074）が匿名化以外のUPDATEを禁止しているため現状は通らない。
  ガードに status 遷移の例外を足すか、巻き戻し記録テーブル／
  audit_events への記録＋一意制約で冪等化するか、実装時に決める。
- 人気度の増減履歴が残っていないため、巻き戻しの根拠は
  gift_history と audit_events／coin_order_events への記録で残すこと。
  受信者が削除済み（receiver_id null化）のギフトは巻き戻し先がないため、
  その分の扱い（回収済みカウントに含めるか）も実装時に決める。
- DMに残るギフト表示・履歴（`dm_messages.gift_payload`）をどう扱うか
  （表示は残す／消す／回収済み表示）は未決定。

## ガチャ（未実装・テーブル準備）

`gacha_draws`: banner_key/version、probability_version、draw_count、cost、
spent_free/paid、残高前後、冪等キー（unique）、rng_proof、results全件、
duplicate_conversion、status、ledger_id。
実装時は抽選と課金を同一RPCトランザクションで行い、
課金だけ・結果だけを残さない。コイン理由は `gacha`。

## 保持期間

- 金額系（coin_ledger / gift_history / coin_orders / coin_order_events /
  gacha_draws）: 原則永続。課金開始後は法令・税務・特商法の要件で
  確定するまで削除しない。
- room_events / audit_events: 2年目安、集計後パージ可。
- 通報・処分: enforcement-design の保持方針に従う。

## 記録しないもの

- チャット本文の監査複製（メッセージ表が正本）。
- IP・端末フィンガープリント（個人情報最小化）。
- 購入トークン原文（ハッシュのみ）。
