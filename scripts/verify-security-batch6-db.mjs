// セキュリティ修正バッチ6（G17〜G19・G21・G22・G26残り）の攻撃再現・封鎖確認。
// 実行: node scripts/verify-security-batch6-db.mjs
// push実送信はしない（登録RPC・定義・Edgeソースの確認のみ）。
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createClient } from '../client/vendor/supabase.js';
import { TEST_PASSWORD, TEST_STAMP } from './test-accounts.mjs';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}
const cfg = JSON.parse(readFileSync(new URL('../client/kl-config.js', import.meta.url), 'utf8')
  .match(/\{[\s\S]*\}/)[0]);
const REF = 'dtdwkluanoaqiaruzbwe';
const HELPER = '/home/hatch/workspace/custom-connectors/custom.supabase/bin/supabase_api.py';
const PW = TEST_PASSWORD, stamp = TEST_STAMP;
const roomIds = [];
function sql(q) {
  let lastErr;
  for (let i = 0; i < 4; i++) {
    try {
      return JSON.parse(execFileSync('python3', [HELPER, 'query', REF, q],
        { encoding: 'utf8', timeout: 120000 }));
    } catch (e) {
      lastErr = e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500 * (i + 1));
    }
  }
  throw lastErr;
}
const sql1 = (q) => sql(q)[0] ?? {};
const count = (q) => Number(sql1(q).n ?? 0);
async function signup(tag, emailOverride = null) {
  const sb = createClient(cfg.supabaseUrl, cfg.supabaseKey,
    { auth: { persistSession: false, autoRefreshToken: false } });
  const email = emailOverride ?? `kl.lite.secb6.${tag}${stamp}@gmail.com`;
  let data, error;
  for (let i = 0; i < 6; i++) {
    ({ data, error } = await sb.auth.signUp({ email, password: PW,
      options: { data: { test_marker: 'test/lite', display_name: `封鎖検証6${tag}` } } }));
    if (!error || !/fetch failed/i.test(error.message ?? '')) break;
    await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
  }
  if (error || !data?.session) throw new Error(`signup ${tag} 失敗: ${error?.message ?? 'session なし'}`);
  await sb.rpc('kl_agree_rules');
  await sb.rpc('kl_set_birthdate', { p_birthdate: '1995-01-01' });
  return { sb, id: data.user.id, tag, email };
}
async function rpc(user, fn, args) {
  const { data, error } = await user.sb.rpc(fn, args);
  return { data, error, code: error ? (error.message.match(/^([A-Z_]+):/)?.[1] ?? error.message) : null };
}
async function must(user, fn, args) {
  const r = await rpc(user, fn, args);
  if (r.error) throw new Error(`${fn} (${user.tag}) 失敗: ${r.error.message}`);
  return r.data;
}
function funcDef(name) {
  // 定義は4000字で切れるため分割取得
  let out = '', start = 1;
  for (;;) {
    const piece = sql1(`select substr(pg_get_functiondef(oid), ${start}, 2800) as piece
      from pg_proc where pronamespace='public'::regnamespace and proname='${name}'`).piece ?? '';
    out += piece;
    if (piece.length < 2800) break;
    start += 2800;
  }
  return out;
}
const KEY87 = 'A'.repeat(87), AUTH22 = 'B'.repeat(22);

async function main() {
  const A = await signup('a'), B = await signup('b'), C = await signup('c'),
        D = await signup('d'), E = await signup('e'), F = await signup('f');

  // ===== G17/G18: Push endpoint検証・上限・移管 =====
  {
    const good = `https://fcm.googleapis.com/fcm/send/test-${stamp}-a`;
    const r = await rpc(A, 'kl_save_push_subscription',
      { p_endpoint: good, p_p256dh: KEY87, p_auth: AUTH22 });
    check('G17: 正規FCM endpointは登録できる', !r.error, r.code ?? '');
    const bads = [
      'https://example.com/hook', 'http://fcm.googleapis.com/fcm/send/x',
      'https://fcm.googleapis.com@evil.example/x',
      'https://evil-fcm.googleapis.com/x', 'https://127.0.0.1/x',
      'https://[::1]/x', 'https://fcm.googleapis.com:8443/x',
      `https://fcm.googleapis.com/${'x'.repeat(2100)}`,
      'https://updates.push.services.mozilla.com.evil.example/x',
    ];
    let rejected = 0;
    for (const ep of bads) {
      const rr = await rpc(A, 'kl_save_push_subscription',
        { p_endpoint: ep, p_p256dh: KEY87, p_auth: AUTH22 });
      if (rr.error) rejected++;
    }
    check('G17: 許可リスト外・http・userinfo・私設IP・長大endpointは全て拒否',
      rejected === bads.length, `${rejected}/${bads.length}`);
    const moz = await rpc(A, 'kl_save_push_subscription', {
      p_endpoint: `https://updates.push.services.mozilla.com/wpush/v2/test-${stamp}`,
      p_p256dh: KEY87, p_auth: AUTH22 });
    check('G17: Mozilla autopushは登録できる', !moz.error, moz.code ?? '');
    const badKey = await rpc(A, 'kl_save_push_subscription', {
      p_endpoint: `https://web.push.apple.com/test-${stamp}`,
      p_p256dh: 'short', p_auth: AUTH22 });
    check('G18: 形式不正の鍵は拒否', !!badKey.error, badKey.code ?? '通ってしまった');
    const direct = await A.sb.from('kl_push_subscriptions').insert({
      user_id: A.id, endpoint: 'https://example.com/direct',
      p256dh: KEY87, auth: AUTH22 });
    check('G17: テーブル直接INSERTは拒否', !!direct.error, direct.error?.message ?? '通ってしまった');
    // 上限: 12件登録しても10件まで
    for (let i = 0; i < 12; i++) {
      await rpc(B, 'kl_save_push_subscription', {
        p_endpoint: `https://fcm.googleapis.com/fcm/send/cap-${stamp}-${i}`,
        p_p256dh: KEY87, p_auth: AUTH22 });
    }
    const n = count(`select count(*)::int n from public.kl_push_subscriptions where user_id='${B.id}'`);
    check('G18: 1ユーザーあたり購読は10件まで（古いものから落とす）', n === 10, `n=${n}`);
    // 移管: 他人のendpointを鍵違いで奪えない／同じ鍵なら付け替えできる
    const steal = await rpc(C, 'kl_save_push_subscription',
      { p_endpoint: good, p_p256dh: 'C'.repeat(87), p_auth: 'D'.repeat(22) });
    const stillA = count(`select count(*)::int n from public.kl_push_subscriptions
      where endpoint='${good}' and user_id='${A.id}'`);
    check('G18: 鍵の一致なしに他人の購読を奪えない', !!steal.error && stillA === 1,
      steal.code ?? '奪えてしまった');
    const move = await rpc(C, 'kl_save_push_subscription',
      { p_endpoint: good, p_p256dh: KEY87, p_auth: AUTH22 });
    const nowC = count(`select count(*)::int n from public.kl_push_subscriptions
      where endpoint='${good}' and user_id='${C.id}'`);
    check('G18: 同じ端末（鍵一致）の付け替えはできる', !move.error && nowC === 1, move.code ?? '');
    // Edge: prefs fail-open封鎖とendpoint再検証・タイムアウト（ソース確認、実送信なし）
    const edge = readFileSync(new URL('../supabase/functions/push-send/index.ts', import.meta.url), 'utf8');
    check('G18: push-sendはprefs取得エラー時に送らない（fail-closed）',
      /if \(prefsErr\) return 0/.test(edge));
    check('G17: push-sendは送信前にendpointを再検証しタイムアウトを付ける',
      /isAllowedPushEndpoint/.test(edge) && /timeout/.test(edge));
  }

  // ===== G19: Ticker公開チャンネル =====
  {
    const direct = await A.sb.from('kl_ticker_events').select('id,text').limit(1);
    check('G19: kl_ticker_events直接SELECTは拒否', !!direct.error,
      direct.error?.message ?? '読めてしまった');
    const pol = sql(`select cmd, qual from pg_policies
      where schemaname='realtime' and tablename='messages'`);
    const tickerPol = pol.filter((p) => (p.qual ?? '').includes('kl-ticker'));
    check('G19: kl-tickerはprivate受信のみ許可（送信ポリシーなし）',
      tickerPol.length === 1 && tickerPol[0].cmd === 'SELECT'
      && !pol.some((p) => p.cmd === 'INSERT'),
      JSON.stringify(pol.map((p) => p.cmd)));
    check('G19: サーバー送信2経路ともprivate指定',
      funcDef('kl_send_gift').includes("'kl-ticker', true")
      && funcDef('ww__finish').includes("'kl-ticker', true"));
    const adapter = readFileSync(new URL('../client/js/data-adapter.js', import.meta.url), 'utf8');
    check('G19: クライアント購読もprivate指定',
      /channel\('kl-ticker', \{ config: \{ private: true \} \}\)/.test(adapter));
  }

  // ===== G21: 試合中アカウント削除 =====
  {
    const room = await must(D, 'ww_create_room', { p_title: '削除検証6', p_capacity: 4 });
    roomIds.push(room.id);
    for (const u of [A, B, C]) await must(u, 'ww_join_room', { p_room: room.id });
    for (const u of [A, B, C]) await must(u, 'ww_set_ready', { p_room: room.id, p_ready: true });
    const started = await must(D, 'ww_start_game', { p_room: room.id });
    const winsBefore = sql(`select id, wordwolf_wins from public.profiles
      where id in ('${A.id}','${B.id}','${C.id}')`);
    // ホストDが試合中に削除
    const del = await rpc(D, 'kl_delete_my_account');
    check('G21: 試合中でもアカウント削除自体はできる', !del.error, del.code ?? '');
    const roomRow = sql1(`select status, host_id from public.rooms where id='${room.id}'`);
    check('G21: ルームは消えず待機室へ戻りホストが移譲される',
      roomRow.status === 'lobby' && roomRow.host_id && roomRow.host_id !== D.id,
      JSON.stringify(roomRow));
    const setRow = sql1(`select status from public.ww_sets where id='${started.setId}'`);
    const gameRow = sql1(`select phase, winner, win_reason from public.ww_games where id='${started.gameId}'`);
    check('G21: 進行中セットは無効終了（勝者・結果なし）',
      setRow.status === 'terminated' && gameRow.phase === 'done'
      && gameRow.winner === null && gameRow.win_reason === 'aborted',
      JSON.stringify({ setRow, gameRow }));
    const nResults = count(`select count(*)::int n from public.ww_results where game_id='${started.gameId}'`);
    const winsAfter = sql(`select id, wordwolf_wins from public.profiles
      where id in ('${A.id}','${B.id}','${C.id}')`);
    check('G21: 結果行・勝利数は付かない',
      nResults === 0 && JSON.stringify(winsBefore) === JSON.stringify(winsAfter));
    const members = count(`select count(*)::int n from public.room_members where room_id='${room.id}'`);
    check('G21: 残りメンバーはルームに残る', members === 3, `n=${members}`);
  }

  // ===== G21: 削除＋再登録でウェルカム稼ぎ・ペナルティリセット不可 =====
  {
    // Eに無期限ペナルティを付けてから削除し、同じメールで再登録
    sql(`insert into public.penalty_events (user_id, track, kind, step, minutes, penalty_until)
         values ('${E.id}', 'harassment', 'violation', 3, -1, 'infinity'::timestamptz)`);
    sql(`update public.profiles set penalty_until='infinity'::timestamptz where id='${E.id}'`);
    await must(E, 'kl_delete_my_account');
    const E2 = await signup('e2', E.email);
    const prof = sql1(`select penalty_until::text pu from public.profiles where id='${E2.id}'`);
    const wallet = sql1(`select free_balance from public.coin_wallets where user_id='${E2.id}'`);
    check('G21: 再登録しても無期限ペナルティが引き継がれる',
      prof.pu === 'infinity', JSON.stringify(prof));
    check('G21: 期間内の再登録ではウェルカムコインが再付与されない',
      Number(wallet.free_balance) === 0, JSON.stringify(wallet));
    const hash = createHash('sha256').update(E.email.toLowerCase()).digest('hex');
    sql(`delete from public.kl_deleted_account_traces where email_hash='${hash}'`);
  }

  // ===== G22: 異議申立て受理で累積分も正しく戻る =====
  {
    const TOKEN = sql1(`select value from public.kl_config where key='appeal_token'`).value;
    const anon = { sb: createClient(cfg.supabaseUrl, cfg.supabaseKey,
      { auth: { persistSession: false, autoRefreshToken: false } }), tag: 'anon' };
    // F: 7日処分（1/1開始想定）→ その上に30日が積み上がった状態を再現
    const ev1 = sql1(`insert into public.penalty_events
        (user_id, track, kind, step, minutes, penalty_until, created_at)
      values ('${F.id}','harassment','violation',1,10080,
              now() + interval '7 days', now())
      returning id`).id;
    const ev2 = sql1(`insert into public.penalty_events
        (user_id, track, kind, step, minutes, penalty_until, created_at)
      values ('${F.id}','harassment','violation',2,43200,
              now() + interval '37 days', now() + interval '1 hour')
      returning id`).id;
    sql(`update public.profiles set penalty_until = now() + interval '37 days' where id='${F.id}'`);
    const appeal = await must(F, 'kl_submit_appeal',
      { p_penalty_event_id: ev1, p_reason: '=SUM(1+1) 申立て理由' });
    const list = await rpc(anon, 'kl_list_appeals_for_sheet', { p_token: TOKEN });
    const item = (list.data ?? []).find((i) => i.appealId === appeal.appealId);
    check('G22: シートへ出す申立て文は数式として解釈されない形に逃がす',
      !!item && item.reasonText.startsWith("'="), JSON.stringify(item?.reasonText));
    const resolved = await rpc(anon, 'kl_resolve_appeal',
      { p_appeal_id: appeal.appealId, p_accept: true, p_token: TOKEN });
    const prof = sql1(`select extract(epoch from (penalty_until - now()))/86400 as days
      from public.profiles where id='${F.id}'`);
    check('G22: 7日分が受理されると残りは30日分だけになる（37日残らない）',
      !resolved.error && Number(prof.days) > 29 && Number(prof.days) < 31,
      `days=${prof.days}`);
    // 無期限の受理で、後続の有限処分が無期限化したまま残らない
    const ev3 = sql1(`insert into public.penalty_events
        (user_id, track, kind, step, minutes, penalty_until, created_at)
      values ('${F.id}','harassment','violation',3,-1,'infinity'::timestamptz, now() + interval '2 hours')
      returning id`).id;
    sql(`update public.penalty_events set penalty_until='infinity'::timestamptz where id='${ev2}'`);
    sql(`update public.profiles set penalty_until='infinity'::timestamptz where id='${F.id}'`);
    const appeal3 = await must(F, 'kl_submit_appeal',
      { p_penalty_event_id: ev3, p_reason: '無期限の申立て' });
    await rpc(anon, 'kl_resolve_appeal',
      { p_appeal_id: appeal3.appealId, p_accept: true, p_token: TOKEN });
    const prof2 = sql1(`select penalty_until::text pu,
      extract(epoch from (penalty_until - now()))/86400 as days
      from public.profiles where id='${F.id}'`);
    check('G22: 無期限が受理されると有限処分の残りだけに戻る',
      prof2.pu !== 'infinity' && Number(prof2.days) > 29 && Number(prof2.days) < 31,
      JSON.stringify(prof2));
    // 保持期限: 無期限処分の証拠ケースは申立て可能な間消えない
    const ev4 = sql1(`insert into public.penalty_events
        (user_id, track, kind, step, minutes, penalty_until, created_at)
      values ('${F.id}','harassment','violation',3,-1,'infinity'::timestamptz, now())
      returning id`).id;
    const caseId = sql1(`insert into public.moderation_cases
        (target_user_id, surface, snapshot_text, decision, penalty_event_id, retention_until, decided_at)
      values ('${F.id}','profile','証拠','penalized','${ev4}',
              now() - interval '1 day', now() - interval '3 years')
      returning id`).id;
    sql(`select public.kl__retention_cleanup()`);
    const kept = count(`select count(*)::int n from public.moderation_cases where id='${caseId}'`);
    check('G22: 無期限処分の証拠は保持期限を過ぎても申立て可能な間は消えない', kept === 1);
    sql(`delete from public.moderation_cases where id='${caseId}'`);
  }

  // ===== プロフィール証拠の差し替え（G04残り確認） =====
  {
    await rpc(A, 'kl_update_profile', { p_bio: '通報時点の自己紹介' });
    const rep = await rpc(B, 'kl_report',
      { p_target_kind: 'user', p_target_ref: null, p_target_user: A.id,
        p_reason: 'harassment', p_detail: null });
    check('証拠: プロフィール通報できる', !rep.error, rep.code ?? '');
    await rpc(A, 'kl_update_profile', { p_bio: '差し替え後の自己紹介' });
    sql(`select public.kl__moderation_sweep()`);
    const caseRow = sql1(`select snapshot_text from public.moderation_cases
      where target_user_id='${A.id}' and surface='profile'
      order by created_at desc limit 1`);
    check('証拠: 判定対象は通報時点のプロフィールで固定される',
      (caseRow.snapshot_text ?? '').includes('通報時点の自己紹介'),
      JSON.stringify(caseRow.snapshot_text));
  }

  // ===== G26残り: leave・ロビー掃除のロック（定義確認） =====
  {
    check('G26: ww_leave_roomはルーム行をロックしてから退室処理する',
      /for update/i.test(funcDef('ww_leave_room')));
    const cleanup = funcDef('ww__cleanup_lobby_rooms');
    check('G26: ロビー掃除はルーム行をロック（skip locked）して条件を再確認する',
      /for update skip locked/i.test(cleanup));
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== ${failed.length === 0 ? 'ALL PASS' : failed.length + ' FAILURES'} (${results.length} checks) ===`);
  process.exitCode = failed.length ? 1 : 0;
}
main().catch((e) => { console.error(e); process.exitCode = 1; })
  .finally(() => {
    for (const id of roomIds) {
      try {
        sql(`update public.ww_sets set status='finished' where room_id='${id}' and status='running'`);
        sql(`delete from public.room_members where room_id='${id}'`);
        sql(`update public.rooms set status='closed' where id='${id}'`);
      } catch { /* best effort */ }
    }
  });
