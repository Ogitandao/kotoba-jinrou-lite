// セキュリティ修正バッチ7（最終：G20・G24・G27・G31〜G36）の攻撃再現・封鎖確認。
// 実行: node scripts/verify-security-batch7-db.mjs
// push実送信はしない。NGワードはテスト専用フレーズを一時投入して消す
// （実際の運用ワードはこのスクリプトに載せない）。
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { JSDOM } from 'jsdom';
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
const HEAVY = '検証用重度フレーズ'; // 9文字（名前・ルーム名の上限内）
const HEAVY_KANA = 'カタカナ検証語';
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
async function signup(tag, { displayName = null, setup = true } = {}) {
  const sb = createClient(cfg.supabaseUrl, cfg.supabaseKey,
    { auth: { persistSession: false, autoRefreshToken: false } });
  const email = `kl.lite.secb7.${tag}${stamp}@gmail.com`;
  let data, error;
  for (let i = 0; i < 6; i++) {
    ({ data, error } = await sb.auth.signUp({ email, password: PW,
      options: { data: { test_marker: 'test/lite',
        display_name: displayName ?? `封鎖検証7${tag}` } } }));
    if (!error || !/fetch failed/i.test(error.message ?? '')) break;
    await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
  }
  if (error || !data?.session) throw new Error(`signup ${tag} 失敗: ${error?.message ?? 'session なし'}`);
  if (setup) {
    await sb.rpc('kl_agree_rules');
    await sb.rpc('kl_set_birthdate', { p_birthdate: '1995-01-01' });
  }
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
const friend = (x, y) => {
  const [a, b] = x.id < y.id ? [x.id, y.id] : [y.id, x.id];
  sql(`insert into public.friendships (user_a, user_b) values ('${a}', '${b}')
       on conflict do nothing`);
};
const sweepPast = (gameId) => {
  sql(`update public.ww_games set phase_deadline_at = now() - interval '1 second'
        where id = '${gameId}'`);
  sql('select public.ww_sweep()');
};
const gameRow = (gameId) => sql1(
  `select phase, winner, win_reason, exiled_id from public.ww_games where id = '${gameId}'`);

async function main() {
  const A = await signup('a'), B = await signup('b'), C = await signup('c'),
        D = await signup('d'), J = await signup('j');
  friend(A, B); friend(A, D);

  // ===== G34: デイリー＋スターター同時付与の台帳 before/after =====
  {
    const r = await rpc(J, 'kl_claim_login_bonus');
    check('G34: 新規ユーザーはデイリー＋スターターを同時受取できる',
      !r.error && r.data?.claimed && r.data?.amount === 10 && r.data?.starterAmount === 50,
      r.code ?? JSON.stringify(r.data));
    const rows = sql(`select reason, delta_free, balance_free_before, balance_free_after
      from public.coin_ledger where user_id = '${J.id}'
        and reason in ('daily_login', 'starter_login') order by created_at, id`);
    const daily = rows.find((x) => x.reason === 'daily_login');
    const starter = rows.find((x) => x.reason === 'starter_login');
    check('G34: 台帳の残高が付与ごとに連続する（100→110→160）',
      daily?.balance_free_before === 100 && daily?.balance_free_after === 110
        && starter?.balance_free_before === 110 && starter?.balance_free_after === 160,
      JSON.stringify(rows));
  }

  // ===== G31: NG正規化と適用面（ルーム名・グループ名・登録名） =====
  let dmId = null, groupId = null, groupMsgId = null, roomId = null, roomMsgId = null;
  sql(`insert into public.ng_words (pattern, severity)
       values ('${HEAVY}', 'heavy'), ('${HEAVY_KANA}', 'heavy')`);
  try {
    const evasions = [
      `検証用\u200b重度フレーズ`,   // ゼロ幅スペース
      `検証用\u200d重度フレーズ`,   // ZWJ
      `検証用\ufeff重度フレーズ`,   // BOM/ZWNBSP
      `検証用\u00ad重度フレーズ`,   // ソフトハイフン
      `検証用\u2060重度フレーズ`,   // ワードジョイナー
      `検証用\ufe0f重度フレーズ`,   // 異体字セレクタ
      `検証用\u034f重度フレーズ`,   // 結合用グラフェムジョイナー
      `検証用\u202e重度フレーズ`,   // 双方向制御
      `ｶﾀｶﾅ検証語`,               // 半角カタカナ（NFKC）
      `カタカナ\u200b検証語`,
    ];
    let blocked = 0;
    for (const body of evasions) {
      const r = await rpc(A, 'kl_send_dm', { p_to: B.id, p_body: body });
      if (r.code === 'NG_WORD') blocked++;
    }
    check('G31: ゼロ幅・制御文字・半角カナ挿入の回避は全てNG_WORD',
      blocked === evasions.length, `${blocked}/${evasions.length}`);
    const normal = await rpc(A, 'kl_send_dm', { p_to: B.id, p_body: '普通のメッセージです' });
    dmId = normal.data?.id ?? null;
    check('G31: 通常文は送信できる', !normal.error && !!dmId, normal.code ?? '');

    const badRoom = await rpc(A, 'ww_create_room',
      { p_title: HEAVY, p_is_private: false, p_capacity: 4 });
    check('G31: ルーム名の重度NGはNG_WORD', badRoom.code === 'NG_WORD', badRoom.code ?? '通ってしまった');
    const badRoomZw = await rpc(A, 'ww_create_room',
      { p_title: `検証用\u200b重度フレーズ`, p_is_private: false, p_capacity: 4 });
    check('G31: ルーム名のゼロ幅回避もNG_WORD', badRoomZw.code === 'NG_WORD', badRoomZw.code ?? '通ってしまった');
    // 修正前は作れてしまうため、その場で閉じて公開ルーム上限に触れないようにする
    for (const r of [badRoom, badRoomZw]) {
      if (r.data?.id) {
        roomIds.push(r.data.id);
        sql(`delete from public.room_members where room_id = '${r.data.id}'`);
        sql(`update public.rooms set status = 'closed' where id = '${r.data.id}'`);
      }
    }

    const badGroup = await rpc(A, 'kl_create_group', { p_name: HEAVY, p_member_ids: [B.id] });
    check('G31: グループ名の重度NGはNG_WORD', badGroup.code === 'NG_WORD', badGroup.code ?? '通ってしまった');
    const g = await must(A, 'kl_create_group', { p_name: '検証グループ7', p_member_ids: [B.id] });
    groupId = g.id;
    const badRename = await rpc(A, 'kl_rename_group', { p_group: groupId, p_name: HEAVY });
    check('G31: グループ改名の重度NGはNG_WORD', badRename.code === 'NG_WORD', badRename.code ?? '通ってしまった');
    const gm = await must(A, 'kl_send_group_message', { p_group: groupId, p_body: 'グループの普通の文' });
    groupMsgId = gm.id;

    const room = await must(A, 'ww_create_room',
      { p_title: '検証ルーム7', p_is_private: false, p_capacity: 4 });
    roomId = room.id; roomIds.push(roomId);
    const rm = await must(A, 'ww_post_room_message', { p_room: roomId, p_body: '待機室の普通の文' });
    roomMsgId = rm.id;

    // 登録時表示名（handle_new_user）：重度NG・記号のみは既定名＋未決定に戻る
    const M1 = await signup('m1', { displayName: HEAVY, setup: false });
    const p1 = sql1(`select display_name, name_decided_at from public.profiles where id = '${M1.id}'`);
    check('G31: 登録名の重度NGは既定名に落ちて名前未決定になる',
      p1.display_name === 'ななし' && p1.name_decided_at === null,
      `${p1.display_name}/${p1.name_decided_at}`);
    const M2 = await signup('m2', { displayName: '!!!', setup: false });
    const p2 = sql1(`select display_name, name_decided_at from public.profiles where id = '${M2.id}'`);
    check('G31: 登録名の記号のみも既定名に落ちて名前未決定になる',
      p2.display_name === 'ななし' && p2.name_decided_at === null,
      `${p2.display_name}/${p2.name_decided_at}`);
    const M3 = await signup('m3', { displayName: 'まともな名前', setup: false });
    const p3 = sql1(`select display_name, name_decided_at from public.profiles where id = '${M3.id}'`);
    check('G31: まともな登録名はそのまま決定済みになる',
      p3.display_name === 'まともな名前' && p3.name_decided_at !== null,
      `${p3.display_name}/${p3.name_decided_at}`);
  } finally {
    sql(`delete from public.ng_words where pattern in ('${HEAVY}', '${HEAVY_KANA}')`);
  }

  // ===== G32: 無効化・所有剥奪・有料化されたアイコンの装着残留 =====
  {
    const key = `secb7-${stamp}`;
    try {
      sql(`insert into public.icons (key, name, tier, price_coins, sort, active)
           values ('${key}', '検証アイコン7', 'coin', 100, 999, true)`);
      sql(`insert into public.user_icons (user_id, icon_key) values ('${J.id}', '${key}')`);
      const set1 = await rpc(J, 'kl_set_icon', { p_icon_key: key });
      check('G32: 所有アイコンは装着できる', !set1.error, set1.code ?? '');
      sql(`update public.icons set active = false where key = '${key}'`);
      let prof = sql1(`select icon_key from public.profiles where id = '${J.id}'`);
      check('G32: アイコン無効化で装着が無料既定へ戻る', prof.icon_key === 'wolf', prof.icon_key);
      sql(`update public.icons set active = true where key = '${key}'`);
      await must(J, 'kl_set_icon', { p_icon_key: key });
      sql(`delete from public.user_icons where user_id = '${J.id}' and icon_key = '${key}'`);
      prof = sql1(`select icon_key from public.profiles where id = '${J.id}'`);
      check('G32: 所有剥奪で装着が無料既定へ戻る', prof.icon_key === 'wolf', prof.icon_key);
      // 無料→有料化：所有していない装着者だけ戻り、所有者は残る
      sql(`update public.icons set tier = 'free', price_coins = null where key = '${key}'`);
      await must(J, 'kl_set_icon', { p_icon_key: key });
      sql(`insert into public.user_icons (user_id, icon_key) values ('${A.id}', '${key}')`);
      await must(A, 'kl_set_icon', { p_icon_key: key });
      sql(`update public.icons set tier = 'coin', price_coins = 100 where key = '${key}'`);
      prof = sql1(`select icon_key from public.profiles where id = '${J.id}'`);
      const profA = sql1(`select icon_key from public.profiles where id = '${A.id}'`);
      check('G32: 無料→有料化で未所有の装着だけ戻り、所有者は残る',
        prof.icon_key === 'wolf' && profA.icon_key === key,
        `J=${prof.icon_key} A=${profA.icon_key}`);
      // 勝利数条件の引き上げでも未達の装着は戻る
      sql(`update public.profiles set wordwolf_wins = 5 where id = '${J.id}'`);
      sql(`update public.icons set tier = 'win', price_coins = null, win_threshold = 1
            where key = '${key}'`);
      await must(J, 'kl_set_icon', { p_icon_key: key });
      sql(`update public.icons set win_threshold = 99999 where key = '${key}'`);
      prof = sql1(`select icon_key from public.profiles where id = '${J.id}'`);
      check('G32: 勝利数条件の引き上げで未達の装着が戻る', prof.icon_key === 'wolf', prof.icon_key);
    } finally {
      sql(`update public.profiles set icon_key = 'wolf' where icon_key = '${key}'`);
      sql(`delete from public.user_icons where icon_key = '${key}'`);
      sql(`delete from public.icons where key = '${key}'`);
    }
  }

  // ===== G33: 未完了アカウント掃除の競合 =====
  {
    const L = await signup('l', { setup: false });
    const L2 = await signup('l2', { setup: false });
    sql(`update public.profiles set created_at = now() - interval '31 days'
          where id in ('${L.id}', '${L2.id}')`);
    await L.sb.rpc('kl_agree_rules');
    const bd = await L.sb.rpc('kl_set_birthdate', { p_birthdate: '1995-01-01' });
    check('G33: 掃除直前に年齢確認を完了できる', !bd.error, bd.error?.message ?? '');
    sql('select public.kl__retention_cleanup()');
    const alive = count(`select count(*)::int n from auth.users where id = '${L.id}'`);
    const purged = count(`select count(*)::int n from auth.users where id = '${L2.id}'`);
    check('G33: 年齢確認完了済みアカウントは掃除で消えない', alive === 1, `alive=${alive}`);
    check('G33: 未完了のまま期限超過のアカウントは掃除される', purged === 0, `remain=${purged}`);
    const def = funcDef('kl__retention_cleanup');
    check('G33: DELETE自体で生年月日未設定・期限超過を再確認する',
      /delete from auth\.users[\s\S]*birthdate is null/.test(def));
  }

  // ===== G35: 通報者trust稼ぎ防止と当事者確認 =====
  {
    // 当事者でないJは、他人のDM／待機室／グループ発言を通報できない
    for (const [kind, ref] of [['dm_message', dmId], ['room_message', roomMsgId],
                               ['group_message', groupMsgId]]) {
      const r = await rpc(J, 'kl_report', { p_target_kind: kind, p_target_ref: ref,
        p_target_user: A.id, p_reason: '検証' });
      check(`G35: 非当事者は${kind}を通報できない`, !!r.error, r.code ?? '通ってしまった');
    }
    const memberReport = await rpc(B, 'kl_report', { p_target_kind: 'dm_message',
      p_target_ref: dmId, p_target_user: A.id, p_reason: '検証（当事者）' });
    check('G35: 当事者の通報は受け付けられる', !memberReport.error, memberReport.code ?? '');

    // trust稼ぎ：暫定非表示／episode_cap では上がらず、確定処分でのみ上がる
    const trustOf = () => Number(sql1(
      `select coalesce((select trust_score from public.reporter_stats where user_id = '${A.id}'), 1.0) as t`).t);
    const upheldOf = () => count(
      `select coalesce((select reports_upheld from public.reporter_stats where user_id = '${A.id}'), 0)::int n`);
    sql(`insert into public.reporter_stats (user_id, trust_score) values ('${A.id}', 1.0)
         on conflict (user_id) do update set trust_score = 1.0, reports_upheld = 0`);
    const mkCase = async (label) => {
      const msg = await must(D, 'kl_send_dm', { p_to: A.id, p_body: `trust検証 ${label}` });
      const rep = sql1(`insert into public.reports
          (reporter_id, target_user_id, target_kind, target_ref, reason, target_snapshot)
        values ('${A.id}', '${D.id}', 'dm_message', '${msg.id}', '検証', 'trust検証 ${label}')
        returning id`);
      const c = sql1(`insert into public.moderation_cases
          (target_user_id, surface, target_ref, report_ids, snapshot_text, report_weight, content_key)
        values ('${D.id}', 'dm', '${msg.id}', array['${rep.id}']::uuid[],
                'trust検証 ${label}', 3.0, 'secb7:${stamp}:${label}')
        returning id`);
      return c.id;
    };
    const finalize = (caseId, harassment) => sql1(
      `select public.kl__finalize_case('${caseId}',
         '{"scores":{"harassment":${harassment}},"flagged":{}}'::jsonb) as r`).r;

    const c1 = await mkCase('provisional');
    finalize(c1, 0.65); // 中間帯＋重み3.0 → 暫定非表示（確定違反ではない）
    check('G35: 暫定非表示では通報者trustが上がらない',
      trustOf() === 1.0 && upheldOf() === 0, `trust=${trustOf()} upheld=${upheldOf()}`);

    // episode上限：直近24時間に確定2件ある状態で確定スコアでも処分なし
    sql(`insert into public.moderation_cases
           (target_user_id, surface, snapshot_text, decision, decided_at, scored_at, content_key)
         values ('${D.id}', 'dm', 'secb7 episode 1', 'warned', now(), now(), 'secb7:${stamp}:ep1'),
                ('${D.id}', 'dm', 'secb7 episode 2', 'penalized', now(), now(), 'secb7:${stamp}:ep2')`);
    const c2 = await mkCase('episodecap');
    finalize(c2, 0.95);
    const c2row = sql1(`select decision, decision_reason from public.moderation_cases where id = '${c2}'`);
    check('G35: episode_capでは通報者trustが上がらない',
      c2row.decision_reason === 'episode_cap' && trustOf() === 1.0 && upheldOf() === 0,
      `${c2row.decision}/${c2row.decision_reason} trust=${trustOf()}`);
    sql(`delete from public.moderation_cases
          where content_key in ('secb7:${stamp}:ep1', 'secb7:${stamp}:ep2')`);

    const c3 = await mkCase('confirmed');
    finalize(c3, 0.95); // 確定違反 → 警告／処分
    const c3row = sql1(`select decision from public.moderation_cases where id = '${c3}'`);
    check('G35: 警告・処分が確定した場合だけtrustが上がる',
      ['warned', 'penalized'].includes(c3row.decision) && trustOf() === 1.1 && upheldOf() === 1,
      `${c3row.decision} trust=${trustOf()} upheld=${upheldOf()}`);
  }

  // ===== G36: 会話一覧の集約と履歴ページング =====
  {
    // 大量履歴（gift種別はpushトリガー対象外。実送信を起こさない）
    sql(`insert into public.dm_messages
           (sender_id, recipient_id, kind, body, gift_payload, created_at)
         select '${B.id}', '${A.id}', 'gift', '履歴フィラー' || i,
                '{"giftKey":"secb7","name":"検証","icon":"🎁","price":1}'::jsonb,
                now() - interval '2 days' + (i || ' seconds')::interval
           from generate_series(1, 250) i`);
    sql(`insert into public.kl_group_messages (group_id, sender_id, kind, body, created_at)
         select '${groupId}', '${B.id}', 'text', 'グループ履歴' || i,
                now() - interval '2 days' + (i || ' seconds')::interval
           from generate_series(1, 250) i`);

    const sums = await rpc(A, 'kl_list_dm_conversations', { p_limit: 100 });
    const convB = Array.isArray(sums.data)
      ? sums.data.find((c) => c.partnerId === B.id) : null;
    check('G36: DM会話一覧は相手ごとの最新集約で返る（全履歴を落とさない）',
      !sums.error && !!convB && convB.last?.body === '普通のメッセージです' && convB.unread >= 250,
      sums.code ?? JSON.stringify(convB)?.slice(0, 200));
    const gsums = await rpc(A, 'kl_list_group_conversations', { p_limit: 100 });
    const gconv = Array.isArray(gsums.data)
      ? gsums.data.find((c) => c.groupId === groupId) : null;
    check('G36: グループ会話一覧も最新集約で返る',
      !gsums.error && !!gconv && gconv.last?.body === 'グループの普通の文',
      gsums.code ?? JSON.stringify(gconv)?.slice(0, 200));

    const page1 = await rpc(A, 'kl_dm_history', { p_other: B.id, p_limit: 50 });
    const rows1 = Array.isArray(page1.data) ? page1.data : [];
    check('G36: DM履歴は最新50件のページで返る（昇順）',
      rows1.length === 50 && rows1[49]?.body === '普通のメッセージです'
        && rows1[0]?.body === '履歴フィラー202',
      page1.code ?? `n=${rows1.length} first=${rows1[0]?.body} last=${rows1[49]?.body}`);
    const page2 = rows1.length
      ? await rpc(A, 'kl_dm_history', { p_other: B.id, p_limit: 50,
          p_before: rows1[0].created_at, p_before_id: rows1[0].id })
      : { data: [] };
    const rows2 = Array.isArray(page2.data) ? page2.data : [];
    check('G36: カーソルで過去ページを辿れる（重なりなし）',
      rows2.length === 50 && rows2[49]?.body === '履歴フィラー201'
        && !rows2.some((r) => r.id === rows1[0].id),
      page2.code ?? `n=${rows2.length} last=${rows2[49]?.body}`);
    const gpage = await rpc(A, 'kl_group_history', { p_group: groupId, p_limit: 50 });
    const grows = Array.isArray(gpage.data) ? gpage.data : [];
    check('G36: グループ履歴も最新50件のページで返る',
      grows.length === 50 && grows[49]?.body === 'グループの普通の文',
      gpage.code ?? `n=${grows.length}`);
    const capped = await rpc(A, 'kl_dm_history', { p_other: B.id, p_limit: 100000 });
    check('G36: 履歴の取得件数には上限がある',
      Array.isArray(capped.data) && capped.data.length <= 200,
      capped.code ?? `n=${capped.data?.length}`);
    const stranger = await rpc(J, 'kl_group_history', { p_group: groupId, p_limit: 50 });
    check('G36: 非メンバーはグループ履歴を取得できない',
      Array.isArray(stranger.data) && stranger.data.length === 0,
      stranger.code ?? `n=${stranger.data?.length}`);
  }

  // ===== G27: ゲーム進行の競合と離脱・放置判定 =====
  {
    for (const u of [B, C, D]) await must(u, 'ww_join_room', { p_room: roomId });
    for (const u of [B, C, D]) await must(u, 'ww_set_ready', { p_room: roomId, p_ready: true });
    const started = await must(A, 'ww_start_game', { p_room: roomId });
    const gameId = started.gameId;
    const gameMsg = await must(A, 'ww_post_message', { p_game: gameId, p_body: '対戦の普通の文' });
    const strangerReport = await rpc(J, 'kl_report', { p_target_kind: 'game_message',
      p_target_ref: gameMsg.id, p_target_user: A.id, p_reason: '検証' });
    check('G35: 非当事者はgame_messageを通報できない', !!strangerReport.error,
      strangerReport.code ?? '通ってしまった');

    // 離れたプレイヤーは古いplayer_idsで操作できない
    await must(B, 'ww_leave_room', { p_room: roomId });
    const postAfterLeave = await rpc(B, 'ww_post_message', { p_game: gameId, p_body: '離脱後の発言' });
    check('G27: ルームを離れたプレイヤーはゲーム発言できない',
      postAfterLeave.code === 'NOT_A_MEMBER', postAfterLeave.code ?? '通ってしまった');
    sweepPast(gameId); // intro/discussion → voting
    let g = gameRow(gameId);
    if (g.phase === 'discussion') { sweepPast(gameId); g = gameRow(gameId); }
    check('G27: 投票フェーズへ進む', g.phase === 'voting', g.phase);
    const voteAfterLeave = await rpc(B, 'ww_cast_vote', { p_game: gameId, p_target: A.id });
    check('G27: ルームを離れたプレイヤーは投票できない',
      voteAfterLeave.code === 'NOT_A_MEMBER', voteAfterLeave.code ?? '通ってしまった');
    for (const u of [A, C, D]) await must(u, 'ww_cast_vote', { p_game: gameId, p_target: B.id });
    sweepPast(gameId); // 投票解決（B追放）
    g = gameRow(gameId);
    if (g.phase === 'reversal') {
      const revAfterLeave = await rpc(B, 'ww_submit_reversal',
        { p_game: gameId, p_choice: 'x' });
      check('G27: ルームを離れた追放ウルフは逆転回答できない',
        revAfterLeave.code === 'NOT_A_MEMBER', revAfterLeave.code ?? '通ってしまった');
      sweepPast(gameId);
      g = gameRow(gameId);
    }
    // 結果フェーズを過ぎたら待機室へ戻るまで掃除する
    for (let i = 0; i < 4 && !['result', 'done'].includes(g.phase); i++) {
      sweepPast(gameId); g = gameRow(gameId);
    }
    sweepPast(gameId);
    for (const u of [A, C, D]) await rpc(u, 'ww_leave_room', { p_room: roomId });
    sql(`update public.rooms set status = 'closed' where id = '${roomId}'`);

    // 結果フェーズ中の離脱は放置扱いしない。
    // Bは前シナリオの離脱で放置罰を受けているため、検証用アカウントの
    // 罰だけ解除して次の部屋に入れるようにする
    sql(`update public.profiles set penalty_until = null where id = '${B.id}'`);
    const room2 = await must(A, 'ww_create_room', { p_title: '結果検証7',
      p_is_private: false, p_capacity: 4, p_reversal_enabled: false });
    roomIds.push(room2.id);
    for (const u of [B, C, D]) await must(u, 'ww_join_room', { p_room: room2.id });
    for (const u of [B, C, D]) await must(u, 'ww_set_ready', { p_room: room2.id, p_ready: true });
    const started2 = await must(A, 'ww_start_game', { p_room: room2.id });
    const game2 = started2.gameId;
    sweepPast(game2);
    let g2 = gameRow(game2);
    if (g2.phase === 'discussion') { sweepPast(game2); g2 = gameRow(game2); }
    for (const u of [A, B, C]) await must(u, 'ww_cast_vote', { p_game: game2, p_target: D.id });
    await must(D, 'ww_cast_vote', { p_game: game2, p_target: A.id }); // 全員投票で早期解決
    g2 = gameRow(game2);
    check('G27: 結果フェーズに入る', g2.phase === 'result', `${g2.phase}/${g2.winner}`);
    const winnerBefore = g2.winner;
    // セット開始から120秒以上経った状態で、Dが結果確認中に離脱する
    const setId = sql1(`select set_id from public.ww_games where id = '${game2}'`).set_id;
    sql(`update public.ww_sets set created_at = now() - interval '3 minutes' where id = '${setId}'`);
    sql(`update public.room_members set last_heartbeat_at = now()
          where room_id = '${room2.id}' and user_id <> '${D.id}'`);
    await must(D, 'ww_leave_room', { p_room: room2.id });
    sql('select public.ww__detect_abandons()');
    g2 = gameRow(game2);
    const room2row = sql1(`select status from public.rooms where id = '${room2.id}'`);
    const abandonPenalties = count(`select count(*)::int n from public.penalty_events
      where user_id = '${D.id}' and kind = 'abandon'`);
    check('G27: 結果フェーズ中の離脱は放置罰・セット強制終了にならない',
      g2.phase === 'result' && g2.winner === winnerBefore
        && room2row.status === 'playing' && abandonPenalties === 0,
      `${g2.phase}/${g2.winner} room=${room2row.status} pen=${abandonPenalties}`);
    sweepPast(game2); // 結果期限切れ → 待機室
    for (const u of [A, B, C]) await rpc(u, 'ww_leave_room', { p_room: room2.id });
    sql(`update public.rooms set status = 'closed' where id = '${room2.id}'`);

    // 競合ロックの定義確認（同時実行の再現は定義＋上記挙動で担保）
    check('G27: ww_post_messageはゲーム行をロックしてから窓判定する',
      /from public\.ww_games where id = p_game for update/.test(funcDef('ww_post_message')));
    const detectDef = funcDef('ww__detect_abandons');
    check('G27: 放置検知はゲーム行ロック＋result/done除外で判定する',
      /from public\.ww_games[\s\S]{0,220}for update/.test(detectDef)
        && /phase in \('result', 'done'\)/.test(detectDef));
  }

  // ===== G20: 秘密失効後のバッチ停止（Edgeソース確認。実送信なし） =====
  {
    const push = readFileSync(new URL('../supabase/functions/push-send/index.ts', import.meta.url), 'utf8');
    const mod = readFileSync(new URL('../supabase/functions/moderation-run/index.ts', import.meta.url), 'utf8');
    check('G20: push-sendはバッチ途中で秘密を再確認して止まる',
      /secretStillValid|recheckSecret/.test(push) && /aborted/.test(push));
    check('G20: moderation-runは確定前に秘密を再確認して止まる',
      /secretStillValid|recheckSecret/.test(mod) && /aborted/.test(mod));
    let rotation = '';
    try {
      rotation = readFileSync(new URL('../docs/secret-rotation.md', import.meta.url), 'utf8');
    } catch { /* 未作成ならFAILとして数える */ }
    check('G20: ローテーション手順（更新＋ドレイン待ち）が運用メモにある',
      rotation.includes('ドレイン') && rotation.includes('push_secret'));
  }

  // ===== G24: Sim／実セッション振り分け・デモ表示・Simログアウト =====
  {
    const adapter = readFileSync(new URL('../client/js/data-adapter.js', import.meta.url), 'utf8');
    const app = readFileSync(new URL('../client/js/app.js', import.meta.url), 'utf8');
    const html = readFileSync(new URL('../client/index.html', import.meta.url), 'utf8');
    check('G24: 認証系操作は実セッション側へ振り分ける',
      adapter.includes('authBackend.signOut()')
        && adapter.includes('authBackend.deleteMyAccount()')
        && adapter.includes('authBackend.clearSeen()')
        && adapter.includes('authBackend.removePushSubscription(')
        && adapter.includes('authBackend.refreshSession()')
        && !adapter.includes('signOut: () => active.signOut()')
        && !adapter.includes('deleteMyAccount: () => active.deleteMyAccount()'));
    check('G24: Simスタブは認証系で成功したふりをしない',
      /deleteMyAccount\(\) \{ return Promise\.reject/.test(adapter)
        && /removePushSubscription\(\) \{ return Promise\.reject/.test(adapter));
    check('G24: デモ常時表示バナーと起動失敗の可視化がある',
      html.includes('demo-banner') && app.includes('demo-banner')
        && /bootstrapError/.test(adapter) && /bootstrapError/.test(app));
    check('G24: 認証はPKCEでURLハッシュのセッション注入を受けない',
      /flowType:\s*'pkce'/.test(adapter));
    check('G36: クライアント履歴取得に上限がある（無制限selectなし）',
      !/listConversations\(\) \{[\s\S]{0,400}from\('kl_dm_messages_v'\)/.test(adapter)
        && adapter.includes('kl_list_dm_conversations')
        && /\.limit\(500\)/.test(adapter));

    // jsdom: Simログアウトでデモ身元・同意・保存キーが残らない
    const base = new URL('../client/', import.meta.url);
    const dom = new JSDOM(readFileSync(new URL('index.html', base), 'utf8'), {
      url: pathToFileURL(new URL('index.html', base).pathname).href,
      runScripts: 'dangerously', resources: 'usable', pretendToBeVisual: true,
    });
    await new Promise((resolve) => {
      if (dom.window.document.readyState === 'complete') resolve();
      else dom.window.addEventListener('load', resolve);
    });
    await new Promise((r) => setTimeout(r, 120));
    const w = dom.window;
    const banner = w.document.getElementById('demo-banner');
    check('G24: Simモードではデモバナーが表示される',
      w.KL_DATA.mode === 'sim' && !!banner && !banner.classList.contains('hidden'),
      `mode=${w.KL_DATA.mode} banner=${banner?.className}`);
    dom.window.close();

    // Sim単体（httpsオリジンでlocalStorageが使える形）：ログアウトで
    // デモ身元・同意・保存キーが次のデモログインへ残らない
    const dummy = readFileSync(new URL('../client/js/dummy-data.js', import.meta.url), 'utf8');
    const adapterSrc = readFileSync(new URL('../client/js/data-adapter.js', import.meta.url), 'utf8');
    const simDom = new JSDOM(
      `<!doctype html><script>window.KL_CONFIG={}</script>`
        + `<script>${dummy}</script><script>${adapterSrc}</script>`,
      { url: 'https://localhost/', runScripts: 'dangerously' });
    const sw = simDom.window;
    await sw.KL_DATA.bootstrap();
    await sw.KL_DATA.agreeRules();
    sw.localStorage.setItem('kl_starter_days', '3');
    sw.localStorage.setItem('kl_icon_key', 'cat');
    const before = await sw.KL_DATA.getMe();
    await sw.KL_DATA.signOut();
    const agreed = await sw.KL_DATA.getRulesAgreed();
    const after = await sw.KL_DATA.getMe();
    check('G24: Simログアウトで同意・スターター・アイコン保存が消える',
      before.rulesAgreed === true && agreed === false && after.rulesAgreed === false
        && sw.localStorage.getItem('kl_rules_agreed') === null
        && sw.localStorage.getItem('kl_starter_days') === null
        && sw.localStorage.getItem('kl_icon_key') === null,
      `agreed=${agreed}`);
    let deleteRejected = false;
    try { await sw.KL_DATA.deleteMyAccount(); } catch { deleteRejected = true; }
    check('G24: Simのアカウント削除は成功したふりをしない', deleteRejected);
    simDom.window.close();
  }

  // 後片付け：検証ルームを閉じる（アカウントはtest-accountsが終了時に掃除）
  for (const id of roomIds) {
    sql(`update public.rooms set status = 'closed' where id = '${id}'`);
  }
  const openRooms = count(`select count(*)::int n from public.rooms where status <> 'closed'`);
  check('後片付け: 開き部屋0件', openRooms === 0, `open=${openRooms}`);

  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n=== ${results.length - failed}/${results.length} PASS ===`);
  process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
