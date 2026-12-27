// アカウント削除（0071 kl_delete_my_account）の実 DB 検証
// - A が作ったデータが削除でどう消え／どう残るかを実 signUp で確認する
// - グループは最古参の他メンバー（B）へ引き継がれて存続する
// - 通報（対象側）とモデレーションケースは対象が NULL になって残る
// - 削除を止める外部キー（ww_votes.target_id / ww_games.exiled_id）と
//   外部キーの無い配列（ww_sets の3配列 / ww_game_secrets.wolf_ids）は
//   SQL フィクスチャで用意して付け替え・除去を確認する
// 実行：node scripts/verify-account-delete-db.mjs
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createClient } from '../client/vendor/supabase.js';
import { TEST_PASSWORD, TEST_STAMP } from './test-accounts.mjs';

const cfg = JSON.parse(
  readFileSync(new URL('../client/kl-config.js', import.meta.url), 'utf8')
    .match(/\{[\s\S]*\}/)[0]);
const URL_ = cfg.supabaseUrl;
const KEY = cfg.supabaseKey;
const REF = 'dtdwkluanoaqiaruzbwe';
const HELPER = '/home/hatch/workspace/custom-connectors/custom.supabase/bin/supabase_api.py';
const pw = TEST_PASSWORD;
const stamp = TEST_STAMP;

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log(`PASS  ${name}`); }
  else { fail++; console.log(`FAIL  ${name} ${extra}`); }
}
function sql(q) {
  return JSON.parse(execFileSync('python3', [HELPER, 'query', REF, q],
    { encoding: 'utf8', timeout: 120000 }));
}
const sql1 = (q) => sql(q)[0] ?? {};
const count = (q) => Number(sql1(q).n ?? 0);
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
const mkClient = () => createClient(URL_, KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
async function rpc(client, fn, args) {
  let last;
  for (let i = 0; i < 6; i++) {
    try { last = await client.rpc(fn, args); } catch (e) { last = { data: null, error: e }; }
    if (!last.error || !/fetch failed/i.test(last.error.message ?? '')) break;
    await sleepMs(1000 * (i + 1));
  }
  return last;
}
async function signup(tag) {
  const sb = mkClient();
  const email = `kl.lite.acctdel.${tag}${stamp}@gmail.com`;
  const { data, error } = await sb.auth.signUp({ email, password: pw });
  if (error || !data?.session) throw new Error(`signup ${tag}: ${error?.message ?? 'session なし'}`);
  await sleepMs(300);
  await rpc(sb, 'kl_set_birthdate', { p_birthdate: '1995-01-01' });
  await rpc(sb, 'kl_agree_rules', {});
  return { sb, id: data.user.id, email };
}

const A = await signup('a');
const B = await signup('b');
check('テストユーザーA・Bを作成し生年月日と規約同意を通した', !!A.id && !!B.id);

// ===== 2. A と B の間にデータを作る =====
await rpc(A.sb, 'kl_send_friend_request', { p_to: B.id });
await rpc(B.sb, 'kl_respond_friend_request', { p_from: A.id, p_accept: true });
check('フレンド関係ができる',
  count(`select count(*)::int as n from public.friendships where user_a = least('${A.id}'::uuid, '${B.id}'::uuid) and user_b = greatest('${A.id}'::uuid, '${B.id}'::uuid)`) === 1);

const dmAB = await rpc(A.sb, 'kl_send_dm', { p_to: B.id, p_body: '削除検証DM AからB' });
const dmBA = await rpc(B.sb, 'kl_send_dm', { p_to: A.id, p_body: '削除検証DM BからA' });
check('DMを双方向に送れる', !dmAB.error && !dmBA.error,
  dmAB.error?.message ?? dmBA.error?.message ?? '');

const gift = await rpc(A.sb, 'kl_send_gift', { p_to: B.id, p_gift_key: 'heart' });
check('ギフト（ハート30）を A から B へ送れる', !gift.error, gift.error?.message ?? '');
const popularityBefore = Number(sql1(`select popularity from public.profiles where id = '${B.id}'`).popularity ?? 0);
check('ギフトで B の人気度が上がっている', popularityBefore > 0, `popularity=${popularityBefore}`);

const grp = await rpc(A.sb, 'kl_create_group', { p_name: '削除検証グループ', p_member_ids: [B.id] });
const groupId = grp.data?.id;
check('A がグループを作成し B が入る', !!groupId, grp.error?.message ?? '');
const grpMsg = await rpc(A.sb, 'kl_send_group_message', { p_group: groupId, p_body: '削除検証の発言' });
check('A がグループで発言できる', !grpMsg.error, grpMsg.error?.message ?? '');

const room = await rpc(A.sb, 'ww_create_room', {
  p_title: '削除検証ルーム', p_is_private: false,
  p_beginner_welcome: false, p_reversal_enabled: true, p_capacity: 4, p_genre: null,
});
const roomId = room.data?.id;
check('A がホストの公開ルームを作れる', !!roomId, room.error?.message ?? '');
const join = await rpc(B.sb, 'ww_join_room', { p_room: roomId });
check('B が A のルームへ入室できる', !join.error, join.error?.message ?? '');

const push = await rpc(A.sb, 'kl_save_push_subscription', {
  p_endpoint: `https://fcm.googleapis.com/fcm/send/acctdel-${stamp}`, p_p256dh: 'A'.repeat(87), p_auth: 'B'.repeat(22),
});
check('A のプッシュ購読を保存できる', !push.error, push.error?.message ?? '');
await A.sb.from('kl_push_prefs').upsert({ user_id: A.id, master: true, dm: true });

const repAB = await rpc(A.sb, 'kl_report', {
  p_target_kind: 'dm_message', p_target_ref: dmBA.data.id, p_target_user: B.id,
  p_reason: 'その他', p_detail: null,
});
check('A が B を通報できる（reporter_id=A の行）', !repAB.error, repAB.error?.message ?? '');
const repBA = await rpc(B.sb, 'kl_report', {
  p_target_kind: 'dm_message', p_target_ref: dmAB.data.id, p_target_user: A.id,
  p_reason: 'その他', p_detail: null,
});
check('B が A を通報できる（target_user_id=A の行）', !repBA.error, repBA.error?.message ?? '');

// ===== 3. SQL フィクスチャ（ww 系・モデレーション・処分） =====
// ww_sets は rooms への cascade があるため、A のルームではなく
// B がホストのルームに付ける（A が消えても行が残る形で付け替えを見る）
const fixtureRoom = await rpc(B.sb, 'ww_create_room', {
  p_title: '検証用部屋B', p_is_private: false,
  p_beginner_welcome: false, p_reversal_enabled: true, p_capacity: 4, p_genre: null,
});
const fixtureRoomId = fixtureRoom.data?.id;
check('フィクスチャ用に B のルームを作れる', !!fixtureRoomId, fixtureRoom.error?.message ?? '');

const setRow = sql1(`insert into public.ww_sets
    (room_id, status, games_per_set, player_ids, terminated_user_ids, terminate_after_game_user_ids, finished_at)
  values ('${fixtureRoomId}', 'finished', 1,
    array['${A.id}'::uuid, '${B.id}'::uuid], array['${A.id}'::uuid], array['${A.id}'::uuid], now())
  returning id`);
const gameRow = sql1(`insert into public.ww_games
    (set_id, room_id, game_index, phase, discussion_seconds, exiled_id)
  values ('${setRow.id}', '${fixtureRoomId}', 1, 'done', 300, '${A.id}')
  returning id`);
sql(`insert into public.ww_votes (game_id, vote_round, voter_id, target_id)
  values ('${gameRow.id}', 1, '${B.id}', '${A.id}')`);
sql(`insert into public.ww_game_secrets (game_id, citizen_topic, wolf_topic, wolf_ids)
  values ('${gameRow.id}', '市民のお題', 'ウルフのお題', array['${A.id}'::uuid, '${B.id}'::uuid])`);
const caseRow = sql1(`insert into public.moderation_cases
    (target_user_id, surface, snapshot_text)
  values ('${A.id}', 'dm', '削除検証のケース') returning id`);
sql(`insert into public.penalty_events (user_id, track, kind, minutes, points)
  values ('${A.id}', 'afk', 'silent_play', 0, 0.5)`);
check('ww 系・モデレーション・処分のフィクスチャを投入した',
  !!setRow.id && !!gameRow.id && !!caseRow.id);

// ===== 4. A がアカウント削除 =====
const del = await rpc(A.sb, 'kl_delete_my_account', {});
check('A の kl_delete_my_account が成功する', !del.error, del.error?.message ?? '');

// ===== 5. 検証 =====
{
  const sb = mkClient();
  const { error } = await sb.auth.signInWithPassword({ email: A.email, password: pw });
  check('削除後は A で再ログインできない', !!error, error?.message ?? '');
}
check('auth.users に A がいない',
  count(`select count(*)::int as n from auth.users where id = '${A.id}'`) === 0);
for (const [label, q] of [
  ['profiles', `select count(*)::int as n from public.profiles where id = '${A.id}'`],
  ['coin_wallets', `select count(*)::int as n from public.coin_wallets where user_id = '${A.id}'`],
  ['coin_ledger', `select count(*)::int as n from public.coin_ledger where user_id = '${A.id}'`],
  ['kl_push_subscriptions', `select count(*)::int as n from public.kl_push_subscriptions where user_id = '${A.id}'`],
  ['kl_push_prefs', `select count(*)::int as n from public.kl_push_prefs where user_id = '${A.id}'`],
  ['kl_starter_bonus', `select count(*)::int as n from public.kl_starter_bonus where user_id = '${A.id}'`],
]) {
  check(`${label} に A の行がない`, count(q) === 0);
}
check('friendships が消え B のフレンド一覧が空',
  count(`select count(*)::int as n from public.friendships where user_a = '${B.id}' or user_b = '${B.id}'`) === 0);
check('DM（双方向）が消えている',
  count(`select count(*)::int as n from public.dm_messages where sender_id = '${A.id}' or recipient_id = '${A.id}'`) === 0);
check('gift_history の A 関係行が消えている',
  count(`select count(*)::int as n from public.gift_history where sender_id = '${A.id}' or receiver_id = '${A.id}'`) === 0);
const popularityAfter = Number(sql1(`select popularity from public.profiles where id = '${B.id}'`).popularity ?? 0);
check('B の人気度（保存された数値）は変わらない', popularityAfter === popularityBefore,
  `${popularityBefore} -> ${popularityAfter}`);

const grpAfter = sql1(`select created_by from public.kl_groups where id = '${groupId}'`);
check('グループは存続し作成者が B へ引き継がれる', grpAfter.created_by === B.id,
  JSON.stringify(grpAfter));
check('B はグループのメンバーのまま',
  count(`select count(*)::int as n from public.kl_group_members where group_id = '${groupId}' and user_id = '${B.id}'`) === 1);
check('A のグループ発言は消えている',
  count(`select count(*)::int as n from public.kl_group_messages where group_id = '${groupId}' and sender_id = '${A.id}'`) === 0);

// G21: ホスト削除ではルームを連鎖削除せず、最古参の他メンバーへ移譲する
check('A のルームはホストが B へ移譲されて存続する',
  sql1(`select host_id from public.rooms where id = '${roomId}'`).host_id === B.id);

check('reports は reporter=A の行が消えている',
  count(`select count(*)::int as n from public.reports where reporter_id = '${A.id}'`) === 0);
const repTarget = sql(`select target_user_id from public.reports where reporter_id = '${B.id}'`);
check('reports は target=A だった行が target_user_id=NULL で残る',
  repTarget.length === 1 && repTarget[0].target_user_id === null,
  JSON.stringify(repTarget));
const caseAfter = sql1(`select target_user_id from public.moderation_cases where id = '${caseRow.id}'`);
check('moderation_cases は target_user_id=NULL で残る',
  'target_user_id' in caseAfter && caseAfter.target_user_id === null, JSON.stringify(caseAfter));
check('penalty_events の A の行は消えている',
  count(`select count(*)::int as n from public.penalty_events where user_id = '${A.id}'`) === 0);

const voteAfter = sql1(`select target_id from public.ww_votes where game_id = '${gameRow.id}' and voter_id = '${B.id}'`);
check('ww_votes.target_id が NULL になっている',
  'target_id' in voteAfter && voteAfter.target_id === null, JSON.stringify(voteAfter));
const gameAfter = sql1(`select exiled_id from public.ww_games where id = '${gameRow.id}'`);
check('ww_games.exiled_id が NULL になっている',
  'exiled_id' in gameAfter && gameAfter.exiled_id === null, JSON.stringify(gameAfter));
const setAfter = sql1(`select
    ('${A.id}' = any(player_ids)) as in_players,
    ('${B.id}' = any(player_ids)) as b_in_players,
    coalesce('${A.id}' = any(terminated_user_ids), false) as in_terminated,
    ('${A.id}' = any(terminate_after_game_user_ids)) as in_terminate_after
  from public.ww_sets where id = '${setRow.id}'`);
check('ww_sets の各配列から A が除去され B は残る',
  setAfter.in_players === false && setAfter.b_in_players === true
  && setAfter.in_terminated === false && setAfter.in_terminate_after === false,
  JSON.stringify(setAfter));
const secretAfter = sql1(`select
    ('${A.id}' = any(wolf_ids)) as a_in_wolves,
    ('${B.id}' = any(wolf_ids)) as b_in_wolves
  from public.ww_game_secrets where game_id = '${gameRow.id}'`);
check('ww_game_secrets.wolf_ids から A が除去され B は残る',
  secretAfter.a_in_wolves === false && secretAfter.b_in_wolves === true,
  JSON.stringify(secretAfter));

// ===== 6. 後片付け =====
sql(`delete from public.ww_game_secrets where game_id = '${gameRow.id}'`);
sql(`delete from public.ww_votes where game_id = '${gameRow.id}'`);
sql(`delete from public.ww_games where id = '${gameRow.id}'`);
sql(`delete from public.ww_sets where id = '${setRow.id}'`);
sql(`delete from public.moderation_cases where id = '${caseRow.id}'`);
check('ww 系フィクスチャとモデレーションケースを削除した',
  count(`select count(*)::int as n from public.ww_sets where id = '${setRow.id}'`) === 0
  && count(`select count(*)::int as n from public.ww_games where id = '${gameRow.id}'`) === 0);

const delB = await rpc(B.sb, 'kl_delete_my_account', {});
check('B も kl_delete_my_account で自己削除できる', !delB.error, delB.error?.message ?? '');
check('auth.users に B がいない',
  count(`select count(*)::int as n from auth.users where id = '${B.id}'`) === 0);
check('テストユーザーがホストの開いているルームが残らない',
  count(`select count(*)::int as n from public.rooms where host_id in ('${A.id}', '${B.id}') and status <> 'closed'`) === 0);

console.log(`\n=== ${pass}/${pass + fail} PASS ===`);
process.exit(fail ? 1 : 0);
