// リハーサル再開用フィニッシャー（2026-12-01）
// 実行基盤の再起動でドライバが落ちた回（room 68612ec7 / game e7c8d5fe）の続きを、
// 同じボット4人に再ログインして投票→終了→退室まで運転する。
// 実行：node scripts/bot-rehearsal-finish.mjs
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createClient } from '../client/vendor/supabase.js';

const cfg = JSON.parse(
  readFileSync(new URL('../client/kl-config.js', import.meta.url), 'utf8')
    .match(/\{[\s\S]*\}/)[0]);
const REF = 'dtdwkluanoaqiaruzbwe';
const HELPER = '/home/hatch/workspace/custom-connectors/custom.supabase/bin/supabase_api.py';
const pw = String.fromCharCode(76, 105, 116, 101, 45, 71, 102, 45, 50, 48, 50, 54, 33);
const ROOM = '68612ec7-f839-407b-818d-7bd1e93c365d';
const GAME = 'e7c8d5fe-e733-4d3c-9b44-4e092a5b509c';
const T0 = Date.now();
const log = (msg) => console.log(`[${String(Math.round((Date.now() - T0) / 1000)).padStart(4)}s] ${msg}`);
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
function sql(q) {
  const out = execFileSync('python3', [HELPER, 'query', REF, q],
    { encoding: 'utf8', timeout: 120000 });
  return JSON.parse(out);
}
const sql1 = (q) => sql(q)[0] ?? {};
const mkClient = () => createClient(cfg.supabaseUrl, cfg.supabaseKey, {
  auth: { persistSession: false, autoRefreshToken: false },
});
async function rpc(user, fn, args) {
  let last;
  for (let i = 0; i < 6; i++) {
    try { last = await user.sb.rpc(fn, args); } catch (e) { last = { data: null, error: e }; }
    if (!last.error || !/fetch failed/i.test(last.error.message ?? '')) break;
    await sleepMs(1000 * (i + 1));
  }
  return last;
}
const gameRow = () => sql1(
  `select phase, winner, win_reason, exiled_id, reversal_choices from public.ww_games where id = '${GAME}'`);
const roomRow = () => sql1(`select status from public.rooms where id = '${ROOM}'`);

try {
  // ボット4人のメールをDBから引いて再ログインする
  const rows = sql(
    `select email from auth.users where email like 'kl.lite.bot.b%@gmail.com' order by created_at desc limit 4`);
  if (rows.length !== 4) throw new Error(`ボットが4人見つからない（${rows.length}件）`);
  const bots = [];
  for (const r of rows.reverse()) {
    const sb = mkClient();
    const { data, error } = await sb.auth.signInWithPassword({ email: r.email, password: pw });
    if (error || !data?.session) throw new Error(`再ログイン失敗 ${r.email}: ${error?.message}`);
    bots.push({ sb, id: data.user.id, email: r.email });
  }
  log('ボット4人が再ログインした');

  // 生存アピールも兼ねて1発言（放置判定に触れないように）
  let g = gameRow();
  log(`現在のフェーズ：${g.phase}`);
  if (g.phase === 'discussion') {
    for (const u of bots) {
      const p = await rpc(u, 'ww_post_message', { p_game: GAME, p_body: 'ごめん、一瞬落ちてた。続けて大丈夫！' });
      if (p.error) log(`発言エラー（継続）: ${p.error.message}`);
    }
    log('全員が復帰発言');
  }

  const waitPhase = async (want, timeoutS) => {
    const start = Date.now();
    for (;;) {
      const row = gameRow();
      if (row.phase === want || row.phase === 'done') return row;
      if ((Date.now() - start) / 1000 > timeoutS) throw new Error(`phase ${want} に進まなかった（現在 ${row.phase}）`);
      await sleepMs(3000);
    }
  };

  g = await waitPhase('voting', 420);
  if (g.phase === 'voting') {
    log('投票フェーズ');
    const target = bots[2];
    for (const u of bots) {
      const tgt = u.id === target.id ? bots[0].id : target.id;
      const v = await rpc(u, 'ww_cast_vote', { p_game: GAME, p_target: tgt });
      if (v.error) throw new Error(`cast_vote: ${v.error.message}`);
    }
    log('全員投票完了');
    g = await waitPhase('done', 240).catch(() => gameRow());
  }
  if (g.phase === 'reversal') {
    log('逆転回答フェーズ');
    const wolfBot = bots.find((b) => b.id === g.exiled_id);
    const choices = g.reversal_choices ?? [];
    if (wolfBot && choices.length) {
      const ans = await rpc(wolfBot, 'ww_submit_reversal', { p_game: GAME, p_choice: choices[0] });
      if (ans.error) throw new Error(`submit_reversal: ${ans.error.message}`);
      log(`ウルフが逆転回答を提出（選択肢：${choices.join(' / ')}）`);
    }
    g = await waitPhase('done', 240);
  }
  log(`ゲーム終了：winner=${g.winner} reason=${g.win_reason}`);
  if (g.phase !== 'done') throw new Error(`done に到達しなかった（現在 ${g.phase}）`);

  const start = Date.now();
  for (;;) {
    if (roomRow().status === 'lobby') break;
    if ((Date.now() - start) / 1000 > 180) throw new Error('ルームが待機状態に戻らなかった');
    await sleepMs(3000);
  }
  log('ルームが待機室に戻った');
  const msg = await rpc(bots[1], 'ww_post_room_message', { p_room: ROOM, p_body: 'おつかれさま！また遊ぼうね' });
  if (msg.error) throw new Error(`post_room_message: ${msg.error.message}`);
  log('待機室でチャット送信OK');
  for (const u of bots) await rpc(u, 'ww_leave_room', { p_room: ROOM });
  await sleepMs(1500);
  const left = sql1(`select count(*)::int as n from public.rooms where id = '${ROOM}' and status <> 'closed'`);
  log(`全員退室。開いたままの部屋：${left.n}件`);
  console.log('\n=== REHEARSAL PASS（再開分）：投票→終了→待機室→退室まで完走 ===');
} catch (e) {
  console.error(`\n=== REHEARSAL FAIL（再開分）: ${e.message} ===`);
  try {
    sql(`delete from public.room_members where room_id = '${ROOM}'`);
    sql(`update public.rooms set status = 'closed' where id = '${ROOM}'`);
    console.error('後片付け：部屋を closed 化した');
  } catch {}
  process.exit(1);
}
