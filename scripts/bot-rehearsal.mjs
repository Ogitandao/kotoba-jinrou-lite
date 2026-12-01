// ボット4人だけで実時間フルゲームを回すリハーサル（2026-12-01）
// おぎの2台＋ボット2人の実戦テストに先立ち、クライアントと同じRPCだけで
// 1ゲーム完走できるかを実時間（タイマー改変なし・本番cronのsweep任せ）で確認する。
// 状態の読み取りだけSQLを使う（クライアントのポーリング相当）。
// 実行：node scripts/bot-rehearsal.mjs
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createClient } from '../client/vendor/supabase.js';

const cfg = JSON.parse(
  readFileSync(new URL('../client/kl-config.js', import.meta.url), 'utf8')
    .match(/\{[\s\S]*\}/)[0]);
const REF = 'dtdwkluanoaqiaruzbwe';
const HELPER = '/home/hatch/workspace/custom-connectors/custom.supabase/bin/supabase_api.py';
const pw = String.fromCharCode(76, 105, 116, 101, 45, 71, 102, 45, 50, 48, 50, 54, 33);
const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);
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
async function signup(tag, name) {
  const sb = mkClient();
  const email = `kl.lite.bot.${tag}${stamp}@gmail.com`;
  let data, error;
  for (let i = 0; i < 4; i++) {
    try {
      ({ data, error } = await sb.auth.signUp({
        email, password: pw,
        options: { data: { test_marker: 'test/lite', display_name: name } },
      }));
    } catch (e) { error = e; }
    if (!error && data?.session) break;
    await sleepMs(1000 * (i + 1));
  }
  if (error || !data?.session) throw new Error(`signup ${tag} 失敗: ${error?.message ?? 'session なし'}`);
  await sb.rpc('kl_set_birthdate', { p_birthdate: '1995-01-01' });
  await sb.rpc('kl_agree_rules');
  await sleepMs(300);
  return { sb, id: data.user.id, name };
}
const gameRow = (gameId) => sql1(
  `select phase, winner, win_reason, exiled_id, reversal_choices from public.ww_games where id = '${gameId}'`);
const roomRow = (roomId) => sql1(
  `select status from public.rooms where id = '${roomId}'`);

let roomId = null;
const bots = [];
try {
  const names = ['ボット・アル', 'ボット・ビー', 'ボット・シー', 'ボット・ディー'];
  for (let i = 0; i < 4; i++) bots.push(await signup(`b${i}`, names[i]));
  log('ボット4人の登録・セットアップ完了');

  const host = bots[0];
  // 非公開ルームは招待DM経由でしか入れない（INVITE_REQUIRED）ため、
  // リハーサルは公開ルームで回す（作成直後に3人が続けて入るので満室になる）
  const created = await rpc(host, 'ww_create_room', {
    p_title: 'むぜたん動作確認', p_is_private: false, p_capacity: 4, p_reversal_enabled: true,
  });
  if (created.error) throw new Error(`create_room: ${created.error.message}`);
  roomId = created.data.id;
  for (const u of bots.slice(1)) {
    const j = await rpc(u, 'ww_join_room', { p_room: roomId });
    if (j.error) throw new Error(`join_room: ${j.error.message}`);
  }
  for (const u of bots.slice(1)) await rpc(u, 'ww_set_ready', { p_room: roomId, p_ready: true });
  const started = await rpc(host, 'ww_start_game', { p_room: roomId });
  if (started.error) throw new Error(`start_game: ${started.error.message}`);
  const gameId = started.data.gameId;
  log(`ゲーム開始（room=${roomId.slice(0, 8)} game=${gameId.slice(0, 8)}）`);

  // フェーズを見守る（本番cronのsweepが進める。手は出さない）
  const waitPhase = async (want, timeoutS) => {
    const start = Date.now();
    for (;;) {
      const g = gameRow(gameId);
      if (g.phase === want || g.phase === 'done') return g;
      if ((Date.now() - start) / 1000 > timeoutS) throw new Error(`phase ${want} に ${timeoutS}s 以内に進まなかった（現在 ${g.phase}）`);
      await sleepMs(3000);
    }
  };

  let g = await waitPhase('discussion', 180);
  log(`話し合い開始（phase=${g.phase}）`);
  if (g.phase === 'discussion') {
    // 話し合い中に数回ずつ発言する（実時間の流れの確認）
    const lines = [
      'こんにちは！よろしくね',
      'お題、なんとなく分かった気がする',
      'みんなの話を聞いてると、自分だけズレてるかも…',
      'そろそろ決めないとね',
    ];
    for (let round = 0; round < lines.length; round++) {
      for (const u of bots) {
        const p = await rpc(u, 'ww_post_message', { p_game: gameId, p_body: lines[round] });
        if (p.error) throw new Error(`post_message: ${p.error.message}`);
      }
      log(`全員が発言（${round + 1}巡目）`);
      if (round < lines.length - 1) await sleepMs(45000);
    }
    g = await waitPhase('voting', 420);
  }
  if (g.phase === 'voting') {
    log('投票フェーズ');
    const target = bots[2];
    for (const u of bots) {
      if (u.id === target.id) {
        const other = bots[0];
        const v = await rpc(u, 'ww_cast_vote', { p_game: gameId, p_target: other.id });
        if (v.error) throw new Error(`cast_vote(self-side): ${v.error.message}`);
      } else {
        const v = await rpc(u, 'ww_cast_vote', { p_game: gameId, p_target: target.id });
        if (v.error) throw new Error(`cast_vote: ${v.error.message}`);
      }
    }
    log('全員投票完了');
    g = await waitPhase('done', 240).catch(() => gameRow(gameId));
  }
  if (g.phase === 'reversal') {
    log('逆転回答フェーズ');
    const wolfBot = bots.find((b) => b.id === g.exiled_id);
    const choices = g.reversal_choices ?? [];
    if (wolfBot && choices.length) {
      const ans = await rpc(wolfBot, 'ww_submit_reversal', { p_game: gameId, p_choice: choices[0] });
      if (ans.error) throw new Error(`submit_reversal: ${ans.error.message}`);
      log(`ウルフが逆転回答を提出（選択肢：${choices.join(' / ')}）`);
    }
    g = await waitPhase('done', 240);
  }
  log(`ゲーム終了：winner=${g.winner} reason=${g.win_reason}`);
  if (g.phase !== 'done') throw new Error(`done に到達しなかった（現在 ${g.phase}）`);

  // 結果画面の20秒→待機室へ自動で戻るのを見届ける
  const start = Date.now();
  for (;;) {
    const r = roomRow(roomId);
    if (r.status === 'lobby') break;
    if ((Date.now() - start) / 1000 > 180) throw new Error('ルームが待機状態に戻らなかった');
    await sleepMs(3000);
  }
  log('ルームが待機室に戻った');
  const msg = await rpc(bots[1], 'ww_post_room_message', { p_room: roomId, p_body: 'おつかれさま！また遊ぼうね' });
  if (msg.error) throw new Error(`post_room_message: ${msg.error.message}`);
  log('待機室でチャット送信OK');

  for (const u of bots) await rpc(u, 'ww_leave_room', { p_room: roomId });
  await sleepMs(1500);
  const left = sql1(`select count(*)::int as n from public.rooms where id = '${roomId}' and status <> 'closed'`);
  log(`全員退室。開いたままの部屋：${left.n}件`);
  console.log('\n=== REHEARSAL PASS: 実時間で1ゲーム完走 ===');
} catch (e) {
  console.error(`\n=== REHEARSAL FAIL: ${e.message} ===`);
  if (roomId) {
    try {
      sql(`delete from public.room_members where room_id = '${roomId}'`);
      sql(`update public.rooms set status = 'closed' where id = '${roomId}'`);
      console.error('後片付け：部屋を closed 化した');
    } catch {}
  }
  process.exit(1);
}
