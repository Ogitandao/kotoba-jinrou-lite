// セキュリティ修正バッチ3（G06〜G09＋G25同根）の攻撃再現・封鎖確認スイート。
// 実行: node scripts/verify-security-batch3-db.mjs
//
// カバー範囲:
// - G06: 他人の生年月日・penalty_until・作成日時等が profiles 直接 SELECT で
//   読めない／公開列は読める／非公開列は kl_my_profile で本人だけ読める
// - G07: profiles 直接 UPDATE・INSERT ができない（created_at 偽装・
//   アイコン所有チェック回避の封鎖）
// - G09: 非表示本文が DM／グループ／ルーム／ゲームの全経路でサーバー側
//   マスクされ、元テーブル直接 SELECT でも読めない。送信者本人は読める
// - G08: お題・ダミーバケツ・除外リスト・プレイヤーお題が直接読めず、
//   クライアント同梱のデモお題ペアが本番 ww_topics と重ならない
// - G25同根: rooms.password_hash・room_members.violation_points・
//   ww_games.reversal_choices・ww_sets 終了予定者列・他人の既読時刻が
//   読めない／全テーブルの TRUNCATE 等の破壊権限が無い／
//   メッセージテーブルが Realtime publication に無い
//
// テスト用アカウント・データは終了時に全て削除する（実ユーザーに触れない）。
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createClient } from '../client/vendor/supabase.js';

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
const PW = randomBytes(18).toString('base64url') + '!9';
const stamp = Date.now().toString(36) + randomBytes(3).toString('hex');
const userIds = [];
const roomIds = [];
const groupIds = [];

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
  const email = `kl.lite.secb3.${tag}${stamp}@gmail.com`;
  let data, error;
  for (let i = 0; i < 6; i++) {
    ({ data, error } = await sb.auth.signUp({
      email, password: PW,
      options: { data: { test_marker: 'test/lite', display_name: `封鎖検証${tag}` } },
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
async function rpc(user, fn, args) {
  const { data, error } = await user.sb.rpc(fn, args);
  if (error) throw new Error(`${fn} 失敗: ${error.message}`);
  return data;
}
// 直接 SELECT が「エラーで拒否」されることを確認する
async function denied(user, table, cols, filter) {
  let q = user.sb.from(table).select(cols);
  if (filter) q = filter(q);
  const { data, error } = await q;
  return Boolean(error) && !data?.length;
}

async function main() {
  const A = await signup('a');
  const B = await signup('b');
  const C = await signup('c');

  // ===== G06 プロフィール公開範囲 =====
  for (const col of ['birthdate', 'penalty_until', 'created_at', 'updated_at',
                     'rules_agreed_at', 'name_decided_at']) {
    check(`G06: 他人の profiles.${col} は読めない`,
      await denied(B, 'profiles', col, (q) => q.eq('id', A.id)));
  }
  check('G06: profiles select(*) は拒否される',
    await denied(B, 'profiles', '*', (q) => q.eq('id', A.id)));
  {
    const { data, error } = await B.sb.from('profiles')
      .select('id, public_id, display_name, icon_key, icon_emoji, icon_bg, bio, popularity, wordwolf_wins, last_seen_at')
      .eq('id', A.id).single();
    check('G06: 公開列は読める', !error && data?.id === A.id, error?.message ?? '');
  }
  {
    const mine = await rpc(A, 'kl_my_profile');
    check('G06: 本人は kl_my_profile で非公開列を読める',
      mine?.id === A.id && mine?.birthdate === '1995-01-01' && Boolean(mine?.created_at));
    const other = await rpc(B, 'kl_my_profile');
    check('G06: kl_my_profile は常に自分の行だけ返す', other?.id === B.id);
  }

  // ===== G07 profiles 直接書き換え封鎖 =====
  for (const patch of [{ display_name: '改名攻撃' }, { created_at: '2020-01-01T00:00:00Z' },
                       { icon_key: 'wolf' }, { popularity: 999999 }]) {
    const { error } = await A.sb.from('profiles').update(patch).eq('id', A.id);
    check(`G07: profiles 直接 UPDATE（${Object.keys(patch)[0]}）は拒否される`, Boolean(error));
  }
  {
    const { error } = await A.sb.from('profiles').insert({ id: A.id });
    check('G07: profiles 直接 INSERT は拒否される', Boolean(error));
  }

  // ===== G09 非表示本文（DM） =====
  await rpc(A, 'kl_send_friend_request', { p_to: B.id });
  await rpc(B, 'kl_respond_friend_request', { p_from: A.id, p_accept: true });
  const dm = await rpc(A, 'kl_send_dm', { p_to: B.id, p_body: '非表示になるはずのDM本文' });
  sql(`update public.dm_messages set hidden_at = now() where id = '${dm.id}'`);
  {
    const { data } = await B.sb.from('kl_dm_messages_v').select('body, hidden_at').eq('id', dm.id).single();
    check('G09: DM非表示本文は受信者にサーバー側で伏せられる',
      data?.body === '（運営により非表示）' && Boolean(data?.hidden_at), data?.body ?? '');
    const { data: own } = await A.sb.from('kl_dm_messages_v').select('body').eq('id', dm.id).single();
    check('G09: DM非表示本文は送信者本人には見える', own?.body === '非表示になるはずのDM本文');
    const { data: outsider } = await C.sb.from('kl_dm_messages_v').select('body').eq('id', dm.id);
    check('G09: DMは第三者に一切見えない', !outsider?.length);
  }
  check('G09: dm_messages 本文の直接 SELECT は拒否される',
    await denied(B, 'dm_messages', 'body', (q) => q.eq('id', dm.id)));
  check('G09: dm_messages select(*) は拒否される',
    await denied(B, 'dm_messages', '*', (q) => q.eq('id', dm.id)));

  // ===== G09 非表示本文（グループ） =====
  const group = await rpc(A, 'kl_create_group', { p_name: '封鎖検証G', p_member_ids: [B.id] });
  groupIds.push(group.id);
  const gm = await rpc(A, 'kl_send_group_message', { p_group: group.id, p_body: '非表示になるはずのグループ本文' });
  sql(`update public.kl_group_messages set hidden_at = now() where id = '${gm.id}'`);
  {
    const { data } = await B.sb.from('kl_group_messages_v').select('body').eq('id', gm.id).single();
    check('G09: グループ非表示本文は他メンバーに伏せられる', data?.body === '（運営により非表示）');
    const { data: outsider } = await C.sb.from('kl_group_messages_v').select('body').eq('id', gm.id);
    check('G09: グループ本文は非メンバーに見えない', !outsider?.length);
  }
  check('G09: kl_group_messages 本文の直接 SELECT は拒否される',
    await denied(B, 'kl_group_messages', 'body', (q) => q.eq('id', gm.id)));
  // G25同根: 他人の既読時刻
  check('G25: kl_group_members.last_read_at の直接 SELECT は拒否される',
    await denied(B, 'kl_group_members', 'last_read_at', (q) => q.eq('group_id', group.id)));
  {
    const { data } = await B.sb.from('kl_group_members_v')
      .select('user_id, last_read_at').eq('group_id', group.id);
    const aRow = (data ?? []).find((r) => r.user_id === A.id);
    check('G25: ビューでも他人の既読時刻は null', aRow && aRow.last_read_at === null);
  }

  // ===== G09 非表示本文（ルーム／ゲーム） =====
  const room = await rpc(A, 'ww_create_room', {
    p_title: '封鎖検証ルーム', p_is_private: false, p_beginner_welcome: false,
    p_reversal_enabled: true, p_capacity: 4, p_genre: null,
  });
  roomIds.push(room.id);
  await rpc(B, 'ww_join_room', { p_room: room.id });
  const rm = await rpc(A, 'ww_post_room_message', { p_room: room.id, p_body: '非表示になるはずのルーム本文' });
  sql(`update public.ww_room_messages set hidden_at = now() where id = '${rm.id}'`);
  {
    const { data } = await B.sb.from('ww_room_messages_v').select('body').eq('id', rm.id).single();
    check('G09: ルーム非表示本文は他メンバーに伏せられる', data?.body === '（運営により非表示）');
  }
  check('G09: ww_room_messages 本文の直接 SELECT は拒否される',
    await denied(B, 'ww_room_messages', 'body', (q) => q.eq('id', rm.id)));
  // ゲーム本文は SQL でセット／ゲーム／発言を直接用意して検証する
  const set = sql1(`insert into public.ww_sets (room_id, status, player_ids)
    values ('${room.id}', 'finished', array['${A.id}', '${B.id}']::uuid[]) returning id`);
  const game = sql1(`insert into public.ww_games (set_id, room_id, game_index, phase, discussion_seconds)
    values ('${set.id}', '${room.id}', 1, 'done', 300) returning id`);
  const wm = sql1(`insert into public.ww_messages (game_id, sender_id, body, hidden_at)
    values ('${game.id}', '${A.id}', '非表示になるはずのゲーム本文', now()) returning id`);
  {
    const { data } = await B.sb.from('ww_messages_v').select('body').eq('id', wm.id).single();
    check('G09: ゲーム非表示本文は他メンバーに伏せられる', data?.body === '（運営により非表示）');
  }
  check('G09: ww_messages 本文の直接 SELECT は拒否される',
    await denied(B, 'ww_messages', 'body', (q) => q.eq('id', wm.id)));

  // ===== G08 お題秘匿 =====
  for (const [table, cols] of [['ww_topics', 'citizen, wolf'], ['ww_dummy_words', 'word'],
                               ['ww_bucket_exclusions', 'word'], ['ww_player_topics', 'topic']]) {
    check(`G08: ${table} の直接 SELECT は拒否される`, await denied(B, table, cols));
  }
  check('G08: ww_games.reversal_choices は読めない',
    await denied(B, 'ww_games', 'reversal_choices', (q) => q.eq('id', game.id)));
  {
    // クライアント同梱デモお題ペアが本番 ww_topics と重ならないこと
    const src = readFileSync(new URL('../client/js/data-adapter.js', import.meta.url), 'utf8');
    const block = src.split('const WW_TOPICS = [')[1].split('].map')[0];
    const demo = [...block.matchAll(/\['([^']+)', '([^']+)', '([^']+)'\]/g)]
      .map((m) => [m[2], m[3]]);
    const vals = demo.map(([c, w]) => `('${c}','${w}')`).join(',');
    const row = sql1(`select count(*)::int as overlap from public.ww_topics t
      join (values ${vals}) v(c, w)
        on (t.citizen = v.c and t.wolf = v.w) or (t.citizen = v.w and t.wolf = v.c)`);
    check('G08: クライアント同梱デモお題ペアは本番と重ならない',
      demo.length > 0 && row.overlap === 0, `demo=${demo.length} overlap=${row.overlap}`);
  }

  // ===== G25同根 列制限・破壊権限・publication =====
  check('G25: rooms.password_hash は読めない',
    await denied(B, 'rooms', 'password_hash', (q) => q.eq('id', room.id)));
  check('G25: room_members.violation_points は読めない',
    await denied(B, 'room_members', 'violation_points', (q) => q.eq('room_id', room.id)));
  check('G25: room_members.last_heartbeat_at は読めない',
    await denied(B, 'room_members', 'last_heartbeat_at', (q) => q.eq('room_id', room.id)));
  check('G25: ww_sets 終了予定者列は読めない',
    await denied(B, 'ww_sets', 'terminate_after_game_user_ids', (q) => q.eq('id', set.id)));
  {
    const row = sql1(`select
      (select count(*)::int from information_schema.role_table_grants
        where table_schema = 'public' and grantee in ('anon', 'authenticated', 'PUBLIC')
          and privilege_type in ('TRUNCATE', 'TRIGGER', 'REFERENCES')) as destructive,
      (select count(*)::int from pg_publication_tables
        where pubname = 'supabase_realtime' and schemaname = 'public'
          and tablename in ('dm_messages', 'kl_group_messages', 'ww_messages', 'ww_room_messages', 'ww_games')) as msg_pub`);
    check('G25: 全テーブルに TRUNCATE 等の破壊権限が無い', row.destructive === 0,
      `destructive=${row.destructive}`);
    check('G09: メッセージテーブルは Realtime publication に無い', row.msg_pub === 0,
      `msg_pub=${row.msg_pub}`);
  }
}

try {
  await main();
} finally {
  const ids = [...new Set(userIds)];
  try {
    if (roomIds.length) {
      const list = roomIds.map((i) => `'${i}'`).join(',');
      sql(`delete from public.ww_messages where game_id in (select id from public.ww_games where room_id in (${list}))`);
      sql(`delete from public.ww_games where room_id in (${list})`);
      sql(`delete from public.ww_sets where room_id in (${list})`);
      sql(`delete from public.ww_room_messages where room_id in (${list})`);
      sql(`delete from public.room_members where room_id in (${list})`);
      sql(`delete from public.rooms where id in (${list})`);
    }
    if (groupIds.length) {
      const list = groupIds.map((i) => `'${i}'`).join(',');
      sql(`delete from public.kl_group_messages where group_id in (${list})`);
      sql(`delete from public.kl_group_members where group_id in (${list})`);
      sql(`delete from public.kl_groups where id in (${list})`);
    }
    if (ids.length) {
      const list = ids.map((i) => `'${i}'`).join(',');
      sql(`delete from public.dm_messages where sender_id in (${list}) or recipient_id in (${list})`);
      sql(`delete from public.penalty_events where user_id in (${list})`);
      sql(`delete from auth.users where id in (${list})`);
      const left = sql1(`select
        (select count(*) from auth.users where id in (${list})) as users,
        (select count(*) from public.rooms where host_id in (${list})) as rooms`);
      console.log(`cleanup: users=${left.users} rooms=${left.rooms}`);
    }
  } catch (e) {
    console.log('cleanup error:', String(e.stderr ?? e.message).slice(0, 300));
  }
}

const failed = results.filter((r) => !r.ok);
console.log(`\n=== ${results.length - failed.length}/${results.length} PASS ===`);
process.exit(failed.length ? 1 : 0);
