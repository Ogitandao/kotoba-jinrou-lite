// ログアウト／アカウント切替まわりの実 DB 検証（2026-11-29 おぎ実機報告）
//  1. ログアウトでオンライン表示が即消える（last_seen_at を null へ）
//  2. 同じ端末で別アカウントが購読を保存すると、endpoint の所有者が
//     新しいユーザーへ付け替わる（通知は今ログイン中の人へ届く）
//  3. 購読解除で自分の行が消える
// アプリ側の実装（data-adapter の clearSeen / savePushSubscription /
// removePushSubscription）と同一の PostgREST 操作で検証する。
import { createRequire } from 'node:module';
import fs from 'node:fs';
import { TEST_PASSWORD, TEST_STAMP } from './test-accounts.mjs';
const require = createRequire(new URL('../client/', import.meta.url));
const { createClient } = require('../client/vendor/supabase.js');
const cfg = fs.readFileSync(new URL('../client/kl-config.js', import.meta.url), 'utf8');
const url = /https:\/\/[a-z0-9]+\.supabase\.co/.exec(cfg)[0];
const key = /sb_publishable_[A-Za-z0-9_-]+/.exec(cfg)[0];
const pw = TEST_PASSWORD;
const stamp = TEST_STAMP;

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${extra}`); }
}
async function signup(tag) {
  const sb = createClient(url, key);
  const email = `kl.lite.logout.${tag}${stamp}@gmail.com`;
  const { data, error } = await sb.auth.signUp({ email, password: pw });
  if (error) throw new Error(`signup ${tag}: ${error.message}`);
  if (!data.session) {
    const { error: e2 } = await sb.auth.signInWithPassword({ email, password: pw });
    if (e2) throw new Error(`signin ${tag}: ${e2.message}`);
  }
  const { data: u } = await sb.auth.getUser();
  return { sb, id: u.user.id };
}

const A = await signup('a');
const B = await signup('b');
const endpoint = `https://fcm.googleapis.com/fcm/send/logout-test-${stamp}`;
const P256 = 'A'.repeat(87), AUTHK = 'B'.repeat(22);

// 1. オンライン表示：touch → 立つ、clearSeen 相当 → 即消える
await A.sb.rpc('kl_touch_seen');
let { data: p1 } = await A.sb.from('profiles').select('last_seen_at').eq('id', A.id).single();
check('touch で last_seen_at が立つ', !!p1?.last_seen_at);
await A.sb.rpc('kl_clear_seen'); // 0078: profiles 直接 UPDATE 封鎖の代替 RPC
let { data: p2 } = await A.sb.from('profiles').select('last_seen_at').eq('id', A.id).single();
check('ログアウト時の clearSeen で即オフラインになる', p2?.last_seen_at === null);

// 2. 購読の付け替え：A が保存 → B が同じ endpoint を保存 → 所有者は B
//    RLS のため PostgREST の upsert では付け替えできない（42501）。
//    migration 0067 の RPC kl_save_push_subscription 経由が正道。
//    RPC がまだ無い環境では、この節は SKIP として数えない。
await A.sb.rpc('kl_save_push_subscription',
  { p_endpoint: endpoint, p_p256dh: P256, p_auth: AUTHK });
let { data: aRows } = await A.sb.from('kl_push_subscriptions').select('user_id').eq('endpoint', endpoint);
check('A の購読が保存される', aRows?.length === 1 && aRows[0].user_id === A.id);
let keepForDelete = false;
const { error: rpcErr } = await B.sb.rpc('kl_save_push_subscription',
  { p_endpoint: endpoint, p_p256dh: P256, p_auth: AUTHK });
if (rpcErr && /kl_save_push_subscription/.test(rpcErr.message ?? '')) {
  console.log('SKIP  購読の付け替え2件（RPC 未適用：migration 0067 待ち）');
  await A.sb.from('kl_push_subscriptions').delete().eq('endpoint', endpoint);
} else {
  check('付け替え RPC が成功する', !rpcErr, rpcErr?.message ?? '');
  let { data: bRows } = await B.sb.from('kl_push_subscriptions').select('user_id').eq('endpoint', endpoint);
  check('同じ端末の購読は新しいユーザーへ付け替わる', bRows?.length === 1 && bRows[0].user_id === B.id);
  let { data: aRows2 } = await A.sb.from('kl_push_subscriptions').select('user_id').eq('endpoint', endpoint);
  check('前のユーザーからは購読が見えなくなる', (aRows2?.length ?? 0) === 0);
  // 節3の削除チェック用に、B の行を残したまま次へ進む
  keepForDelete = true;
}

// 3. 購読解除：所有者が endpoint で削除 → 消える
//    （付け替え節が SKIP のときは A の行も既に消してあるので、
//      ここでは A が自分で保存→削除する形で確認する）
if (!keepForDelete) {
  await A.sb.rpc('kl_save_push_subscription',
    { p_endpoint: endpoint, p_p256dh: P256, p_auth: AUTHK });
  await A.sb.from('kl_push_subscriptions').delete().eq('endpoint', endpoint);
  let { data: aRows3 } = await A.sb.from('kl_push_subscriptions').select('user_id').eq('endpoint', endpoint);
  check('ログアウト時の購読解除で自分の行が消える', (aRows3?.length ?? 0) === 0);
} else {
  await B.sb.from('kl_push_subscriptions').delete().eq('endpoint', endpoint);
  let { data: bRows2 } = await B.sb.from('kl_push_subscriptions').select('user_id').eq('endpoint', endpoint);
  check('ログアウト時の購読解除で自分の行が消える', (bRows2?.length ?? 0) === 0);
}

console.log(`\n=== ${pass}/${pass + fail} PASS ===`);
process.exit(fail ? 1 : 0);
