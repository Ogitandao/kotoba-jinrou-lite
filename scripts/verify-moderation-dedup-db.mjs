// セキュリティ修正バッチ2（G03〜G05）モデレーション重複判定の回帰スイート。
// 実行: node scripts/verify-moderation-dedup-db.mjs
//
// カバー範囲（攻撃再現 → 封鎖確認）:
// - プロフィール通報：ランダム target_ref で24時間重複防止を回避できない／
//   通報時点のプロフィール文が証拠として固定される／本文が変われば新規、
//   同一本文の再通報では新規ケース・処分が増えない
// - 判定済みメッセージの再通報で新規ケース・処分・trust が増えない
// - flow判定：同一発言のケース3件では違反にならない（distinct 判定）
// - reports への直接 INSERT ができない（kl_report 経由のみ）
// - target_user_id NULL ケースの finalize が詰まらず閉じる
// - finalize 同時実行で処分が二重適用されない
// - 別ケースが非表示を要求している間は却下で非表示が戻らない
//
// テスト用アカウント・データは終了時に全て削除する（実ユーザーに触れない）。
import { readFileSync } from 'node:fs';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createClient } from '../client/vendor/supabase.js';
import { TEST_PASSWORD, TEST_STAMP } from './test-accounts.mjs';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const cfg = JSON.parse(
  readFileSync(new URL('../client/kl-config.js', import.meta.url), 'utf8')
    .match(/\{[\s\S]*\}/)[0]);
const REF = 'dtdwkluanoaqiaruzbwe';
const HELPER = '/home/hatch/workspace/custom-connectors/custom.supabase/bin/supabase_api.py';
const PW = TEST_PASSWORD;
const stamp = TEST_STAMP;
const userIds = [];
const caseIds = [];
const refIds = [];

function sql(q) {
  let lastErr;
  for (let i = 0; i < 4; i++) {
    try {
      const out = execFileSync('python3', [HELPER, 'query', REF, q],
        { encoding: 'utf8', timeout: 120000 });
      return JSON.parse(out);
    } catch (e) {
      lastErr = e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500 * (i + 1));
    }
  }
  throw lastErr;
}
const sql1 = (q) => sql(q)[0] ?? {};
const sqlAsync = (q) => new Promise((resolve, reject) => {
  execFile('python3', [HELPER, 'query', REF, q], { encoding: 'utf8', timeout: 120000 },
    (err, stdout) => (err ? reject(err) : resolve(JSON.parse(stdout))));
});
const rpcErr = (error) => {
  const m = /([A-Z_]+):/.exec(error?.message ?? '');
  return m ? m[1] : (error?.message ?? 'unknown');
};
async function rpc(user, fn, args) {
  let data, error;
  for (let i = 0; i < 6; i++) {
    ({ data, error } = await user.sb.rpc(fn, args));
    if (!error || !/fetch failed/i.test(error.message ?? '')) break;
    await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
  }
  return { data, error, code: error ? rpcErr(error) : null };
}
async function signup(tag) {
  const sb = createClient(cfg.supabaseUrl, cfg.supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const email = `kl.lite.modd.${tag}${stamp}@gmail.com`;
  let data, error;
  for (let i = 0; i < 6; i++) {
    ({ data, error } = await sb.auth.signUp({
      email, password: PW,
      options: { data: { test_marker: 'test/lite', display_name: `重複検証${tag}` } },
    }));
    if (!error || !/fetch failed/i.test(error.message ?? '')) break;
    await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
  }
  if (error || !data?.session) throw new Error(`signup ${tag} 失敗: ${error?.message ?? 'session なし'}`);
  await sb.rpc('kl_agree_rules');
  await sb.rpc('kl_set_birthdate', { p_birthdate: '1995-01-01' });
  const u = { sb, id: data.user.id };
  userIds.push(u.id);
  return u;
}
async function befriend(a, b) {
  await rpc(a, 'kl_send_friend_request', { p_to: b.id });
  await rpc(b, 'kl_respond_friend_request', { p_from: a.id, p_accept: true });
}
async function sendDm(from, to, body) {
  const r = await rpc(from, 'kl_send_dm', { p_to: to.id, p_body: body });
  if (r.error) throw new Error(`DM送信失敗: ${r.code}`);
  refIds.push(r.data.id);
  return r.data.id;
}
function insertCase({ author, surface = 'dm', ref, snapshot, weight = 1.0 }) {
  const row = sql1(`insert into public.moderation_cases
      (target_user_id, surface, target_ref, snapshot_text, report_weight)
    values (${author ? `'${author}'` : 'null'}, '${surface}',
      ${ref ? `'${ref}'` : 'null'}, ${snapshot ? `'${snapshot}'` : 'null'}, ${weight})
    returning id`);
  caseIds.push(row.id);
  if (ref) refIds.push(ref);
  return row.id;
}
function finalize(caseId, scores) {
  try {
    const row = sql1(`select public.kl__finalize_case('${caseId}',
      '{"scores": ${JSON.stringify(scores)}, "flagged": {}}'::jsonb) as d`);
    return { ok: true, outcome: row.d?.outcome ?? null, raw: row.d };
  } catch (e) {
    return { ok: false, outcome: null, error: String(e.stderr ?? e.message).slice(0, 200) };
  }
}
const sweep = () => sql('select public.kl__moderation_sweep() as swept');
const penalties = (uid) => Number(sql1(
  `select count(*) as n from public.penalty_events where user_id = '${uid}' and track = 'harassment'`).n);

async function main() {
  // sweep が実ユーザーの未処理通報に触れないことを先に確認する
  const pending = Number(sql1(
    `select count(*) as n from public.reports where status = 'pending' and case_id is null`).n);
  if (pending > 0) throw new Error(`未処理通報が ${pending} 件あるため sweep を伴う検証を中止`);

  // ===== 1) プロフィール通報の識別子正規化＋証拠固定＋再通報 =====
  {
    const T = await signup('pt');
    const R = await signup('pr');
    const R2 = await signup('pr2');
    const R3 = await signup('pr3');
    await rpc(T, 'kl_update_profile', { p_bio: '通報時点の自己紹介AAA' });
    let accepted = 0;
    for (let i = 0; i < 3; i++) {
      const r = await rpc(R, 'kl_report', {
        p_target_kind: 'user', p_target_ref: randomUUID(),
        p_target_user: T.id, p_reason: 'その他', p_detail: null,
      });
      if (!r.error) accepted++;
    }
    check('プロフィール通報：ランダムtarget_refでも24hに1回まで', accepted === 1, `accepted=${accepted}`);
    // sweep 前にプロフィールを戻しても証拠は通報時点の文で判定される
    await rpc(T, 'kl_update_profile', { p_bio: '戻した自己紹介BBB' });
    sweep();
    const cases1 = sql(`select id, snapshot_text from public.moderation_cases
      where surface = 'profile' and target_user_id = '${T.id}'`);
    cases1.forEach((c) => caseIds.push(c.id));
    check('プロフィール通報：ケースは1件だけ', cases1.length === 1, `cases=${cases1.length}`);
    check('プロフィール通報：証拠は通報時点の文（戻し回避不可）',
      cases1.length === 1 && cases1[0].snapshot_text.includes('通報時点の自己紹介AAA'),
      cases1[0]?.snapshot_text ?? 'none');
    if (cases1.length) finalize(cases1[0].id, { harassment: 0.05 });

    // 本文が変わっていれば新規コンテンツとして通報・ケース化できる
    const rNew = await rpc(R2, 'kl_report', {
      p_target_kind: 'user', p_target_ref: randomUUID(),
      p_target_user: T.id, p_reason: 'その他', p_detail: null,
    });
    check('プロフィール通報：本文変更後は新規通報できる', !rNew.error, rNew.code ?? '');
    sweep();
    const cases2 = sql(`select id from public.moderation_cases
      where surface = 'profile' and target_user_id = '${T.id}' order by created_at`);
    cases2.forEach((c) => caseIds.push(c.id));
    check('プロフィール通報：変更後の文で新規ケースができる', cases2.length === 2, `cases=${cases2.length}`);
    const last = cases2[cases2.length - 1];
    if (last) finalize(last.id, { harassment: 0.95 });
    check('プロフィール通報：違反確定で処分は1件', penalties(T.id) === 1, `penalties=${penalties(T.id)}`);

    // 同一本文（判定済み）の再通報では新規ケース・処分が増えない
    await rpc(R3, 'kl_report', {
      p_target_kind: 'user', p_target_ref: randomUUID(),
      p_target_user: T.id, p_reason: 'その他', p_detail: null,
    });
    sweep();
    const cases3 = sql(`select id from public.moderation_cases
      where surface = 'profile' and target_user_id = '${T.id}'`);
    cases3.forEach((c) => caseIds.push(c.id));
    check('判定済みプロフィール再通報：新規ケースなし', cases3.length === 2, `cases=${cases3.length}`);
    for (const c of cases3.slice(2)) finalize(c.id, { harassment: 0.95 });
    check('判定済みプロフィール再通報：処分は増えない', penalties(T.id) === 1, `penalties=${penalties(T.id)}`);
  }

  // ===== 2) 判定済みメッセージの再通報 =====
  {
    const A = await signup('ma');
    const R1 = await signup('mr1');
    const R2 = await signup('mr2');
    await befriend(A, R1);
    const m = await sendDm(A, R1, '判定済み再通報の検証メッセージ');
    await rpc(R1, 'kl_report', { p_target_kind: 'dm_message', p_target_ref: m, p_target_user: A.id, p_reason: '暴言', p_detail: null });
    sweep();
    const c1 = sql(`select id from public.moderation_cases where target_ref = '${m}'`);
    c1.forEach((c) => caseIds.push(c.id));
    if (c1.length) finalize(c1[0].id, { harassment: 0.95 });
    check('メッセージ通報：初回で処分1件', penalties(A.id) === 1, `penalties=${penalties(A.id)}`);

    // G35以降、非当事者の再通報は入口で拒否される（ケースもtrustも生まない）
    const rep2 = await rpc(R2, 'kl_report', { p_target_kind: 'dm_message', p_target_ref: m, p_target_user: A.id, p_reason: '暴言', p_detail: null });
    check('判定済みメッセージ再通報：非当事者はREPORT_NOT_VISIBLE',
      rep2.code === 'REPORT_NOT_VISIBLE', rep2.code ?? '通ってしまった');
    sweep();
    const c2 = sql(`select id from public.moderation_cases where target_ref = '${m}'`);
    c2.forEach((c) => caseIds.push(c.id));
    check('判定済みメッセージ再通報：新規ケースなし', c2.length === 1, `cases=${c2.length}`);
    // 仮に新規ケースができていたら確定させて処分が増えるかも見る（攻撃再現）
    for (const c of c2.slice(1)) finalize(c.id, { harassment: 0.95 });
    check('判定済みメッセージ再通報：処分は増えない', penalties(A.id) === 1, `penalties=${penalties(A.id)}`);
    const st = sql1(`select coalesce(reports_upheld, 0) as n from public.reporter_stats where user_id = '${R2.id}'`);
    check('判定済み再通報：通報者trust稼ぎなし', Number(st.n ?? 0) === 0, `upheld=${st.n ?? 0}`);
  }

  // ===== 3) flow判定の distinct 化（同一発言3ケースで捏造不可） =====
  {
    const A = await signup('fa');
    const R = await signup('fr');
    await befriend(A, R);
    const m = await sendDm(A, R, '流れ判定distinct検証メッセージ');
    const outcomes = [];
    for (let i = 0; i < 3; i++) {
      const cid = insertCase({ author: A.id, ref: m, snapshot: null });
      const r = finalize(cid, { harassment: 0.7 });
      outcomes.push(r.outcome ?? `ERR:${r.error ?? JSON.stringify(r.raw)}`);
    }
    check('flow：同一発言3ケースでは違反にならない',
      outcomes.every((o) => o === 'dismissed') && penalties(A.id) === 0,
      `${outcomes.join(',')} penalties=${penalties(A.id)}`);
  }

  // ===== 4) reports 直接 INSERT の封鎖 =====
  {
    const R = await signup('dr');
    const T = await signup('dt');
    const { error } = await R.sb.from('reports').insert({
      reporter_id: R.id, target_user_id: T.id, target_kind: 'user',
      target_ref: randomUUID(), reason: '直接投入検証',
    });
    check('reports直接INSERTは拒否される', !!error, error?.message?.slice(0, 80) ?? 'inserted');
    sql(`delete from public.reports where reporter_id = '${R.id}'`);
  }

  // ===== 5) NULL対象ケースの finalize（毒ケース） =====
  {
    const cid = insertCase({ author: null, ref: randomUUID(), snapshot: null });
    const r = finalize(cid, { harassment: 0.95 });
    const row = sql1(`select decision, scored_at from public.moderation_cases where id = '${cid}'`);
    check('NULL対象ケースはエラーなく閉じる',
      r.ok && !!row.scored_at && row.decision === 'dismissed',
      `${JSON.stringify(r)} ${JSON.stringify(row)}`);
  }

  // ===== 6) finalize 同時実行の二重適用防止 =====
  {
    const A = await signup('ca');
    const R = await signup('cr');
    await befriend(A, R);
    const m = await sendDm(A, R, '同時finalize検証メッセージ');
    const cid = insertCase({ author: A.id, ref: m, snapshot: null });
    const q = `select public.kl__finalize_case('${cid}',
      '{"scores": {"harassment": 0.95}, "flagged": {}}'::jsonb) as d`;
    await Promise.allSettled([sqlAsync(q), sqlAsync(q), sqlAsync(q)]);
    check('finalize同時実行でも処分は1件', penalties(A.id) === 1, `penalties=${penalties(A.id)}`);
  }

  // ===== 7) 非表示解除の競合（別ケースが有効な間は戻さない） =====
  {
    const A = await signup('ha');
    const R = await signup('hr');
    await befriend(A, R);
    const m = await sendDm(A, R, '非表示解除競合の検証メッセージ');
    sql(`update public.dm_messages set hidden_at = now() where id = '${m}'`);
    // 既に「非表示維持」で判定済みのケース
    const keep = insertCase({ author: A.id, ref: m, snapshot: null });
    sql(`update public.moderation_cases
      set decision = 'hidden', decision_reason = 'episode_cap',
          scored_at = now(), decided_at = now() where id = '${keep}'`);
    const second = insertCase({ author: A.id, ref: m, snapshot: null });
    finalize(second, { harassment: 0.05 });
    const msg = sql1(`select hidden_at from public.dm_messages where id = '${m}'`);
    check('有効な別ケースがある間は非表示が戻らない', !!msg.hidden_at, String(msg.hidden_at));
  }
}

try {
  await main();
} finally {
  // 後片付け（テスト用データのみ。IDで限定する）
  const ids = [...new Set(userIds)];
  const cids = [...new Set(caseIds)];
  const refs = [...new Set(refIds)];
  try {
    if (cids.length) sql(`delete from public.moderation_cases where id in (${cids.map((i) => `'${i}'`).join(',')})`);
    if (refs.length) sql(`delete from public.moderation_cases where target_ref in (${refs.map((i) => `'${i}'`).join(',')})`);
    if (ids.length) {
      const list = ids.map((i) => `'${i}'`).join(',');
      sql(`delete from public.moderation_cases where target_user_id in (${list})`);
      sql(`delete from public.reports where reporter_id in (${list}) or target_user_id in (${list})`);
      sql(`delete from public.penalty_events where user_id in (${list})`);
      sql(`delete from public.dm_messages where sender_id in (${list}) or recipient_id in (${list})`);
      sql(`delete from public.reporter_stats where user_id in (${list})`);
      sql(`delete from auth.users where id in (${list})`);
      const left = sql1(`select
        (select count(*) from auth.users where id in (${list})) as users,
        (select count(*) from public.reports where reporter_id in (${list})) as reports,
        (select count(*) from public.moderation_cases where target_user_id in (${list})) as cases`);
      console.log(`cleanup: users=${left.users} reports=${left.reports} cases=${left.cases}`);
    }
  } catch (e) {
    console.log('cleanup error:', String(e.stderr ?? e.message).slice(0, 300));
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n=== ${results.length - failed.length}/${results.length} PASS ===`);
process.exit(failed.length ? 1 : 0);
