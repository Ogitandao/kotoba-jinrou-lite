// push-send — Web Push 送信係（0059）
//
// 呼び出し元：
// - DM 到着トリガー（pg_net）: { mode: "dm", messageId }
// - 呼び戻し cron（pg_net）: { mode: "comeback", userIds }
// - 運営告知（手動実行）: { mode: "announce", text }
//
// 認証：verify_jwt は無効でデプロイし、x-cron-secret ヘッダーを
// kl_config の 'push_secret'（service role でのみ読める）と照合する。
// VAPID 鍵も kl_config（'vapid_public' / 'vapid_private'）から読む。
//
// 文言（2026-11-26 おぎ確定）：ロック画面に本文・名前は出さない。
// - DM: 「メッセージが届きました」
// - 招待: 「招待が届きました」
// - システムDM: 「システムよりお知らせ」
// - イベント告知: 告知文そのもの（個人情報ではないため）
import { createClient } from "jsr:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const APP_NAME = "ことば人狼";

// G17: 送信前にも endpoint を再検証する（DB側 0083 と同じ許可リスト）。
// 保存済み行が汚染されていても任意URLへ VAPID 署名付きPOSTを送らない
const PUSH_ENDPOINT_RE =
  /^https:\/\/(fcm\.googleapis\.com|web\.push\.apple\.com|[a-z0-9-]+\.push\.services\.mozilla\.com|[a-z0-9-]+\.notify\.windows\.com)(\/[^\s]*)?$/;
function isAllowedPushEndpoint(endpoint: unknown): endpoint is string {
  return typeof endpoint === "string" && endpoint.length >= 20 &&
    endpoint.length <= 2048 && PUSH_ENDPOINT_RE.test(endpoint);
}

function json(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// 秘密の照合は定数時間で行う（試行回数の制限は Edge 側に無いため、
// 長さ・内容の推測材料を返さない）
function secretMatches(presented: string, expected: string): boolean {
  if (!presented || !expected || presented.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < presented.length; i++) {
    diff |= presented.charCodeAt(i) ^ expected.charCodeAt(i);
  }
  return diff === 0;
}

Deno.serve(async (req) => {
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  const { data: cfgRows, error: cfgErr } = await supabase
    .from("kl_config")
    .select("key, value")
    .in("key", ["push_secret", "vapid_public", "vapid_private"]);
  if (cfgErr) return json({ error: "config" }, 500);
  const conf: Record<string, string> = Object.fromEntries(
    (cfgRows ?? []).map((r) => [r.key, r.value]),
  );
  const presentedSecret = req.headers.get("x-cron-secret") ?? "";
  if (!secretMatches(presentedSecret, conf.push_secret ?? "")) {
    return new Response("forbidden", { status: 403 });
  }
  // G20: 長時間バッチ（announce/comeback）の途中で秘密が失効・
  // ローテーションされたら、残りを送らずに止まる。入口の照合だけでは
  // 「失効直前に始まった一斉送信」が最後まで走ってしまうため、
  // 10ユーザーごと／15秒ごとに kl_config を読み直して再確認する。
  // 読み直しに失敗した場合も送らない側へ倒す（fail-closed）。
  let sinceSecretCheck = 0;
  let lastSecretCheckAt = Date.now();
  async function secretStillValid(): Promise<boolean> {
    const { data, error } = await supabase
      .from("kl_config")
      .select("value")
      .eq("key", "push_secret")
      .maybeSingle();
    if (error || !data?.value) return false;
    return secretMatches(presentedSecret, data.value);
  }
  async function recheckSecret(force = false): Promise<boolean> {
    sinceSecretCheck++;
    if (!force && sinceSecretCheck < 10 && Date.now() - lastSecretCheckAt < 15000) {
      return true;
    }
    sinceSecretCheck = 0;
    lastSecretCheckAt = Date.now();
    return secretStillValid();
  }
  if (!conf.vapid_public || !conf.vapid_private) {
    return json({ error: "vapid not configured" }, 500);
  }
  webpush.setVapidDetails(
    "mailto:ogi-games-support@googlegroups.com",
    conf.vapid_public,
    conf.vapid_private,
  );

  const body = await req.json().catch(() => ({} as Record<string, unknown>));

  // 1ユーザーへ、設定（全体＋カテゴリ）を見て送る。失効した購読は掃除する
  async function sendToUser(
    userId: string,
    payload: Record<string, string>,
    category: "dm" | "invite" | "announce" | "comeback" | null,
  ): Promise<number> {
    const { data: prefs, error: prefsErr } = await supabase
      .from("kl_push_prefs")
      .select("master, dm, invite, announce, comeback")
      .eq("user_id", userId)
      .maybeSingle();
    // G18: prefs取得に失敗したら送らない（fail-closed）。
    // 行が無い場合だけ、購読保存＝同意として既定ONで扱う
    if (prefsErr) return 0;
    const p = prefs ?? { master: true, dm: true, invite: true, announce: true, comeback: true };
    if (!p.master) return 0;
    if (category && (p as Record<string, boolean>)[category] === false) return 0;
    const { data: subs, error: subsErr } = await supabase
      .from("kl_push_subscriptions")
      .select("id, endpoint, p256dh, auth")
      .eq("user_id", userId)
      .limit(10);
    if (subsErr) return 0;
    let sent = 0;
    for (const s of subs ?? []) {
      if (!isAllowedPushEndpoint(s.endpoint)) continue;
      try {
        await webpush.sendNotification(
          { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
          JSON.stringify(payload),
          { TTL: 60 * 60 * 6, timeout: 10000 },
        );
        sent++;
      } catch (e) {
        const code = (e as { statusCode?: number })?.statusCode;
        if (code === 404 || code === 410) {
          await supabase.from("kl_push_subscriptions").delete().eq("id", s.id);
        }
      }
    }
    return sent;
  }

  if (body.mode === "dm") {
    const { data: msg } = await supabase
      .from("dm_messages")
      .select("id, sender_id, recipient_id, kind")
      .eq("id", String(body.messageId ?? ""))
      .single();
    if (!msg) return json({ sent: 0, note: "message not found" });
    let payload: Record<string, string>;
    let category: "dm" | "invite";
    if (msg.kind === "invite") {
      payload = { title: APP_NAME, body: "招待が届きました", tag: `dm-${msg.sender_id}`, url: `/#dm/${msg.sender_id}` };
      category = "invite";
    } else if (msg.kind === "system") {
      payload = { title: APP_NAME, body: "システムよりお知らせ", tag: "system", url: "/#dm/system" };
      category = "dm";
    } else {
      payload = { title: APP_NAME, body: "メッセージが届きました", tag: `dm-${msg.sender_id}`, url: `/#dm/${msg.sender_id}` };
      category = "dm";
    }
    if (!(await recheckSecret(true))) {
      return json({ sent: 0, aborted: true, reason: "secret_revoked" }, 403);
    }
    const sent = await sendToUser(msg.recipient_id, payload, category);
    return json({ sent });
  }

  if (body.mode === "announce") {
    const text = String(body.text ?? "").slice(0, 120);
    if (!text) return json({ sent: 0, note: "empty text" });
    const { data: owners } = await supabase
      .from("kl_push_subscriptions")
      .select("user_id");
    const userIds = [...new Set((owners ?? []).map((r) => r.user_id))];
    let sent = 0;
    for (const uid of userIds) {
      if (!(await recheckSecret())) {
        return json(
          { sent, users: userIds.length, aborted: true, reason: "secret_revoked" },
          403,
        );
      }
      sent += await sendToUser(
        uid,
        { title: APP_NAME, body: text, tag: "announce", url: "/" },
        "announce",
      );
    }
    return json({ sent, users: userIds.length });
  }

  if (body.mode === "comeback") {
    const userIds = Array.isArray(body.userIds) ? body.userIds.map(String) : [];
    let sent = 0;
    for (const uid of userIds) {
      if (!(await recheckSecret())) {
        return json(
          { sent, users: userIds.length, aborted: true, reason: "secret_revoked" },
          403,
        );
      }
      // 呼び戻しは「運営からのお知らせ」と同じ扱い（2026-11-26 おぎ）：
      // プッシュ通知OFF／お知らせOFFの人には送らない
      sent += await sendToUser(
        uid,
        { title: APP_NAME, body: "おひさしぶりです！ことば人狼で遊びませんか？", tag: "comeback", url: "/" },
        "announce",
      );
    }
    return json({ sent, users: userIds.length });
  }

  return json({ error: "unknown mode" }, 400);
});
