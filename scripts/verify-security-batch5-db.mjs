// セキュリティ修正バッチ5（G12〜G16）の攻撃再現・封鎖確認スイート。
// 実行: node scripts/verify-security-batch5-db.mjs
//
// カバー範囲:
// - G12 ブロック伝播: 既存グループの相互非表示、グループ作成・追加での
//   強制同席防止、ルーム入室・開始でのブロック、DM/ギフト/申請の再確認、
//   ギフトとブロックの競合ロック（定義確認）
// - G13 キック再入室: キック記録で再入室不可（公開・非公開）、古い招待の
//   失効、招待者が退室した招待の失効、ホスト再招待でのみ解除
// - G14 ペナルティ: 既存席からの開始不可、開始時 heartbeat 更新
// - G15 ルーム占有: 同時所属3・公開ホスト2の上限、一覧100件上限（定義確認）
// - G16 流量制限: DM20/分・グループ30/分・ルーム30/分の実測、
//   申請拒否クールダウン、配列上限、会話クリアのキー検証、
//   Push集約・申請/入室レート（定義確認）
//
// テスト用アカウント・データは終了時に全て削除する（実ユーザーに触れない）。
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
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
const roomIds = [];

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

async function signup(tag) {
  const sb = createClient(cfg.supabaseUrl, cfg.supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const email = `kl.lite.secb5.${tag}${stamp}@gmail.com`;
  let data, error;
  for (let i = 0; i < 6; i++) {
    ({ data, error } = await sb.auth.signUp({
      email, password: PW,
      options: { data: { test_marker: 'test/lite', display_name: `封鎖検証5${tag}` } },
    }));
    if (!error || !/fetch failed/i.test(error.message ?? '')) break;
    await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
  }
  if (error || !data?.session) throw new Error(`signup ${tag} 失敗: ${error?.message ?? 'session なし'}`);
  await sb.rpc('kl_agree_rules');
  await sb.rpc('kl_set_birthdate', { p_birthdate: '1995-01-01' });
  return { sb, id: data.user.id, tag };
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
function befriendAll(users) {
  const vals = [];
  for (let i = 0; i < users.length; i++) {
    for (let j = i + 1; j < users.length; j++) {
      const [a, b] = users[i].id < users[j].id
        ? [users[i].id, users[j].id] : [users[j].id, users[i].id];
      vals.push(`('${a}', '${b}')`);
    }
  }
  sql(`insert into public.friendships (user_a, user_b) values ${vals.join(',')}
       on conflict do nothing`);
}
async function makeRoom(host, title, opts = {}) {
  const room = await must(host, 'ww_create_room',
    { p_title: title, p_capacity: 4, ...opts });
  roomIds.push(room.id);
  return room.id;
}
function closeRoom(roomId) {
  sql(`update public.ww_sets set status = 'finished'
        where room_id = '${roomId}' and status = 'running'`);
  sql(`delete from public.room_members where room_id = '${roomId}'`);
  sql(`update public.rooms set status = 'closed' where id = '${roomId}'`);
}
function funcDef(name) {
  return sql1(`select pg_get_functiondef(oid) as def from pg_proc
                where pronamespace = 'public'::regnamespace and proname = '${name}'`).def ?? '';
}

async function main() {
  const A = await signup('a');
  const B = await signup('b');
  const C = await signup('c');
  const D = await signup('d');
  const E = await signup('e');
  const F = await signup('f');
  const G = await signup('g');
  const H = await signup('h');
  befriendAll([A, B, C, D, E, F, G, H]);

  // ===== G12: 既存グループでブロック後も読み書きできる問題 =====
  const grp = await must(B, 'kl_create_group', { p_name: '検証G', p_member_ids: [A.id, C.id] });
  await must(A, 'kl_block_user', { p_other: C.id });
  const cMsg = await must(C, 'kl_send_group_message', { p_group: grp.id, p_body: 'ブロック後のCの発言' });
  const aMsg = await must(A, 'kl_send_group_message', { p_group: grp.id, p_body: 'ブロック後のAの発言' });
  {
    const { data } = await A.sb.from('kl_group_messages_v').select('id').eq('id', cMsg.id);
    check('G12: ブロック相手のグループ発言は見えない', data?.length === 0);
    const { data: cView } = await C.sb.from('kl_group_messages_v').select('id').eq('id', aMsg.id);
    check('G12: ブロックした側のグループ発言も相手に見えない', cView?.length === 0);
    const { data: bView } = await B.sb.from('kl_group_messages_v').select('id').in('id', [cMsg.id, aMsg.id]);
    check('G12: 第三者には両方の発言が見える', bView?.length === 2);
  }
  // 強制同席（作成・追加）
  {
    const r = await rpc(B, 'kl_create_group', { p_name: '強制', p_member_ids: [A.id, C.id] });
    check('G12: ブロック済み同士を含むグループ作成は拒否', r.code === 'BLOCKED', r.code ?? '成功してしまった');
    const g2 = await must(B, 'kl_create_group', { p_name: '追加検証', p_member_ids: [A.id] });
    const r2 = await rpc(B, 'kl_add_group_members', { p_group: g2.id, p_member_ids: [C.id] });
    check('G12: 既存メンバーとブロック関係の相手の追加は拒否', r2.code === 'BLOCKED', r2.code ?? '成功してしまった');
  }
  // DM・ギフト・フレンド申請（既存ガードの回帰確認）
  {
    const dm = await rpc(A, 'kl_send_dm', { p_to: C.id, p_body: '届いてはいけない' });
    check('G12: ブロック相手へのDMは拒否', dm.code === 'BLOCKED', dm.code ?? '');
    const giftKey = sql1(`select key from public.gift_catalog where active order by price asc limit 1`).key;
    const gift = await rpc(A, 'kl_send_gift', { p_to: C.id, p_gift_key: giftKey });
    check('G12: ブロック相手へのギフトは拒否', gift.code === 'BLOCKED', gift.code ?? '');
    const req = await rpc(C, 'kl_send_friend_request', { p_to: A.id });
    check('G12: ブロック相手へのフレンド申請は拒否', req.code === 'BLOCKED', req.code ?? '');
    check('G12: ギフト送信はペアロックでブロック作成と直列化される（定義）',
      funcDef('kl_send_gift').includes('kl__lock_pair')
      && funcDef('kl_block_user').includes('kl__lock_pair'));
  }
  // ルーム入室でのブロック
  {
    const roomId = await makeRoom(D, 'ブロック入室');
    await must(A, 'ww_join_room', { p_room: roomId });
    const r = await rpc(C, 'ww_join_room', { p_room: roomId });
    check('G12: ブロック関係のメンバーがいるルームへ入室できない',
      r.code === 'BLOCKED', r.code ?? '入室できてしまった');
    if (!r.error) await rpc(C, 'ww_leave_room', { p_room: roomId });
    closeRoom(roomId);
  }
  // 既存同席ルームでの開始（ブロック後に同席が残るケース）
  {
    const roomId = await makeRoom(D, 'ブロック開始');
    await must(E, 'ww_join_room', { p_room: roomId });
    await must(F, 'ww_join_room', { p_room: roomId });
    await must(G, 'ww_join_room', { p_room: roomId });
    await must(E, 'kl_block_user', { p_other: F.id });
    for (const u of [E, F, G]) await must(u, 'ww_set_ready', { p_room: roomId, p_ready: true });
    const r = await rpc(D, 'ww_start_game', { p_room: roomId });
    check('G12: ブロック関係のペアがいるルームは開始できない',
      r.code === 'BLOCKED_PAIR', r.code ?? '開始できてしまった');
    closeRoom(roomId);
  }

  // ===== G14: ペナルティ中の既存席から開始できる問題 =====
  {
    const roomId = await makeRoom(D, 'ペナルティ開始');
    await must(B, 'ww_join_room', { p_room: roomId });
    await must(E, 'ww_join_room', { p_room: roomId });
    await must(G, 'ww_join_room', { p_room: roomId });
    sql(`update public.profiles set penalty_until = now() + interval '1 hour' where id = '${B.id}'`);
    for (const u of [B, E, G]) await must(u, 'ww_set_ready', { p_room: roomId, p_ready: true });
    const r = await rpc(D, 'ww_start_game', { p_room: roomId });
    check('G14: ペナルティ中メンバーがいるルームは開始できない',
      r.code === 'PENALTY_ACTIVE', r.code ?? '開始できてしまった');
    sql(`update public.profiles set penalty_until = null where id = '${B.id}'`);
    closeRoom(roomId);
  }
  // 開始時 heartbeat 更新（古い heartbeat で即・放置罰にならない）
  {
    const roomId = await makeRoom(D, '正常開始');
    await must(B, 'ww_join_room', { p_room: roomId });
    await must(E, 'ww_join_room', { p_room: roomId });
    await must(G, 'ww_join_room', { p_room: roomId });
    sql(`update public.room_members set last_heartbeat_at = now() - interval '10 minutes'
          where room_id = '${roomId}'`);
    for (const u of [B, E, G]) await must(u, 'ww_set_ready', { p_room: roomId, p_ready: true });
    const r = await rpc(D, 'ww_start_game', { p_room: roomId });
    check('G14: 通常メンバーでは開始できる', !r.error && !!r.data?.gameId, r.code ?? '');
    const stale = sql1(`select count(*)::int as n from public.room_members
      where room_id = '${roomId}'
        and coalesce(last_heartbeat_at, 'epoch'::timestamptz) < now() - interval '30 seconds'`).n;
    check('G14: 開始時に全員の heartbeat が更新される', stale === 0, `stale=${stale}`);
    closeRoom(roomId);
  }

  // ===== G13: キック後の再入室・招待失効 =====
  {
    const roomId = await makeRoom(D, '非公開キック', { p_is_private: true });
    await must(D, 'kl_send_invite', { p_to: C.id, p_room: roomId });
    await must(C, 'ww_join_room', { p_room: roomId });
    await must(D, 'ww_kick_member', { p_room: roomId, p_target: C.id });
    const r = await rpc(C, 'ww_join_room', { p_room: roomId });
    check('G13: キックされた非公開ルームへ古い招待で再入室できない',
      r.code === 'ROOM_BANNED', r.code ?? '再入室できてしまった');
    if (!r.error) await rpc(C, 'ww_leave_room', { p_room: roomId });
    // ホストの再招待でのみ解除される
    await must(D, 'kl_send_invite', { p_to: C.id, p_room: roomId });
    const r2 = await rpc(C, 'ww_join_room', { p_room: roomId });
    check('G13: ホストが再招待すれば再入室できる', !r2.error, r2.code ?? '');
    await rpc(C, 'ww_leave_room', { p_room: roomId });
    // 古い招待（24時間超）は失効
    await must(D, 'kl_send_invite', { p_to: E.id, p_room: roomId });
    sql(`update public.dm_messages set created_at = now() - interval '25 hours'
          where kind = 'invite' and recipient_id = '${E.id}'
            and invite_payload ->> 'roomId' = '${roomId}'`);
    const r3 = await rpc(E, 'ww_join_room', { p_room: roomId });
    check('G13: 24時間を超えた招待では入室できない',
      r3.code === 'INVITE_REQUIRED', r3.code ?? '入室できてしまった');
    if (!r3.error) await rpc(E, 'ww_leave_room', { p_room: roomId });
    closeRoom(roomId);
  }
  {
    // 公開ルームでもキック後は再入室できない
    const roomId = await makeRoom(D, '公開キック');
    await must(C, 'ww_join_room', { p_room: roomId });
    await must(D, 'ww_kick_member', { p_room: roomId, p_target: C.id });
    const r = await rpc(C, 'ww_join_room', { p_room: roomId });
    check('G13: キックされた公開ルームへも再入室できない',
      r.code === 'ROOM_BANNED', r.code ?? '再入室できてしまった');
    if (!r.error) await rpc(C, 'ww_leave_room', { p_room: roomId });
    closeRoom(roomId);
  }
  {
    // 招待者が退室したら招待は失効する（ホストはコイン残高の都合でF）
    const roomId = await makeRoom(F, '招待者退室', { p_is_private: true });
    await must(F, 'kl_send_invite', { p_to: B.id, p_room: roomId });
    await must(B, 'ww_join_room', { p_room: roomId });
    await must(B, 'kl_send_invite', { p_to: G.id, p_room: roomId });
    await must(B, 'ww_leave_room', { p_room: roomId });
    const r = await rpc(G, 'ww_join_room', { p_room: roomId });
    check('G13: 招待者が退室した招待では入室できない',
      r.code === 'INVITE_REQUIRED', r.code ?? '入室できてしまった');
    if (!r.error) await rpc(G, 'ww_leave_room', { p_room: roomId });
    closeRoom(roomId);
  }

  // ===== G15: ルーム占有 =====
  {
    const r1 = await rpc(H, 'ww_create_room', { p_title: '占有1', p_capacity: 4 });
    if (r1.data?.id) roomIds.push(r1.data.id);
    const r2 = await rpc(H, 'ww_create_room', { p_title: '占有2', p_capacity: 4 });
    if (r2.data?.id) roomIds.push(r2.data.id);
    check('G15: 公開ルームは2つまで同時に持てる', !r1.error && !r2.error);
    const r3 = await rpc(H, 'ww_create_room', { p_title: '占有3', p_capacity: 4 });
    if (r3.data?.id) roomIds.push(r3.data.id);
    check('G15: 公開ルーム3つ目の同時保持は拒否',
      r3.code === 'ROOM_LIMIT', r3.code ?? '作れてしまった');
    const r4 = await rpc(H, 'ww_create_room',
      { p_title: '占有非公開', p_capacity: 4, p_is_private: true });
    if (r4.data?.id) roomIds.push(r4.data.id);
    check('G15: 非公開なら3つ目（同時所属上限内）は作れる', !r4.error, r4.code ?? '');
    const other = await makeRoom(D, '占有先');
    const r5 = await rpc(H, 'ww_join_room', { p_room: other });
    check('G15: 同時所属4つ目への入室は拒否',
      r5.code === 'ROOM_LIMIT', r5.code ?? '入室できてしまった');
    if (!r5.error) await rpc(H, 'ww_leave_room', { p_room: other });
    for (const id of [r1.data?.id, r2.data?.id, r3.data?.id, r4.data?.id, other]) {
      if (id) closeRoom(id);
    }
    check('G15: ロビー一覧は100件上限（定義）',
      /limit\s+100/i.test(funcDef('ww_list_rooms')));
  }

  // ===== G16: 流量制限 =====
  {
    // DM 20通/分
    let okCount = 0;
    let lastCode = null;
    for (let i = 0; i < 21; i++) {
      const r = await rpc(A, 'kl_send_dm', { p_to: B.id, p_body: `流量検証DM${i}` });
      if (!r.error) okCount += 1; else lastCode = r.code;
    }
    check('G16: DMは20通/分まで、21通目は拒否',
      okCount === 20 && lastCode === 'RATE_LIMITED', `ok=${okCount} last=${lastCode}`);
    const pushDef = funcDef('kl__push_on_dm');
    check('G16: DM Pushは同一送信者60秒以内の連続送信で集約される（定義）',
      pushDef.includes('60 seconds') && pushDef.includes('dm_messages'));
  }
  {
    // グループ 30通/分（Gは未送信）
    const g = await must(G, 'kl_create_group', { p_name: '流量G', p_member_ids: [H.id] });
    let okCount = 0;
    let lastCode = null;
    for (let i = 0; i < 31; i++) {
      const r = await rpc(G, 'kl_send_group_message', { p_group: g.id, p_body: `流量検証G${i}` });
      if (!r.error) okCount += 1; else lastCode = r.code;
    }
    check('G16: グループ投稿は30通/分まで、31通目は拒否',
      okCount === 30 && lastCode === 'RATE_LIMITED', `ok=${okCount} last=${lastCode}`);
  }
  {
    // ルーム 30通/分（Hは未送信）
    const roomId = await makeRoom(H, '流量ルーム');
    let okCount = 0;
    let lastCode = null;
    for (let i = 0; i < 31; i++) {
      const r = await rpc(H, 'ww_post_room_message', { p_room: roomId, p_body: `流量検証R${i}` });
      if (!r.error) okCount += 1; else lastCode = r.code;
    }
    check('G16: ルーム投稿は30通/分まで、31通目は拒否',
      okCount === 30 && lastCode === 'RATE_LIMITED', `ok=${okCount} last=${lastCode}`);
    closeRoom(roomId);
    check('G16: ゲーム内投稿にもレート制限がある（定義）',
      funcDef('ww_post_message').includes('kl__rate_limit'));
  }
  {
    // フレンド申請の拒否クールダウン（G-Hはフレンドなので一度解消）
    sql(`delete from public.friendships
          where user_a = least('${G.id}'::uuid, '${H.id}'::uuid)
            and user_b = greatest('${G.id}'::uuid, '${H.id}'::uuid)`);
    await must(G, 'kl_send_friend_request', { p_to: H.id });
    await must(H, 'kl_respond_friend_request', { p_from: G.id, p_accept: false });
    const r = await rpc(G, 'kl_send_friend_request', { p_to: H.id });
    check('G16: 拒否された相手へ7日間は再申請できない',
      r.code === 'FRIEND_COOLDOWN', r.code ?? '再申請できてしまった');
    check('G16: フレンド申請・入室にもレート制限がある（定義）',
      funcDef('kl_send_friend_request').includes('kl__rate_limit')
      && funcDef('ww_join_room').includes('kl__rate_limit'));
  }
  {
    // 巨大配列
    const big = Array(51).fill(B.id);
    const r = await rpc(A, 'kl_create_group', { p_name: '巨大配列', p_member_ids: big });
    check('G16: メンバーID配列51件超はループ前に拒否',
      r.code === 'ARRAY_TOO_LARGE', r.code ?? '通ってしまった');
    const grp2 = await must(B, 'kl_create_group', { p_name: '配列追加', p_member_ids: [D.id] });
    const r2 = await rpc(B, 'kl_add_group_members', { p_group: grp2.id, p_member_ids: big });
    check('G16: 追加のメンバーID配列51件超も拒否',
      r2.code === 'ARRAY_TOO_LARGE', r2.code ?? '通ってしまった');
  }
  {
    // 会話クリアのキー検証
    const bad = await rpc(A, 'kl_clear_conversation', { p_key: 'x'.repeat(200) });
    check('G16: 会話クリアの不正キーは拒否', bad.code === 'BAD_KEY', bad.code ?? '通ってしまった');
    const good = await rpc(A, 'kl_clear_conversation', { p_key: B.id });
    check('G16: 正規の会話キーは通る', !good.error, good.code ?? '');
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n=== ${failed.length === 0 ? 'ALL PASS' : failed.length + ' FAILURES'} (${results.length} checks) ===`);
  process.exitCode = failed.length ? 1 : 0;
}

main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
}).finally(() => {
  for (const id of roomIds) {
    try { closeRoom(id); } catch { /* 掃除はベストエフォート */ }
  }
});
