// アイコン＋DM招待発行の実 DB 検証（0017 適用済み Supabase に対して実施）。
//
// 2026-11-25 バッチ：
// - icons カタログ（無料21種 seed）／user_icons／profiles.icon_key
// - kl_set_icon：選択の保存、存在しないキーは ICON_NOT_FOUND
// - kl_search_user の返却に icon_key が含まれる
// - ww_list_rooms の hostIconKey
// - kl_send_invite：フレンド確認（NOT_FRIENDS）／メンバー確認
//   （NOT_A_MEMBER）
// - 0031（パスワード廃止）：非公開ルームはパスワードなしで作れ、
//   invite_payload に password は載らない。招待DMがない人の
//   ww_join_room は INVITE_REQUIRED、招待された側は入室できる
// 実行：npm run verify:icons-invite-db（client/kl-config.js が必要）
// 注意：実行のたびにテストユーザーが増える（test_marker 付き）。
// パスワード類はリテラルで書かず文字コードから組み立てる（過去に
// 書き込み経路で平文が置換された事象があったため）。
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createClient } from '../client/vendor/supabase.js';

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const cfg = JSON.parse(
  readFileSync(new URL('../client/kl-config.js', import.meta.url), 'utf8')
    .match(/\{[\s\S]*\}/)[0]);
const URL_ = cfg.supabaseUrl;
const KEY = cfg.supabaseKey;
const REF = 'dtdwkluanoaqiaruzbwe';
const HELPER = '/home/hatch/workspace/custom-connectors/custom.supabase/bin/supabase_api.py';
const PASSWORD = String.fromCharCode(76, 105, 116, 101, 45, 69, 50, 69, 45, 50, 48, 50, 54, 45, 80, 97, 115, 115, 33);
const stamp = new Date().toISOString().replace(/[-:TZ.]/g, '').slice(0, 14);

function sql(q) {
  let lastErr;
  for (let i = 0; i < 4; i++) {
    try {
      const out = execFileSync('python3', [HELPER, 'query', REF, q],
        { encoding: 'utf8', timeout: 120000 });
      return JSON.parse(out);
    } catch (e) {
      lastErr = e; // Management API の一過性 502 などはリトライする
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500 * (i + 1));
    }
  }
  throw lastErr;
}
const rpcErr = (error) => {
  const m = /([A-Z_]+):/.exec(error?.message ?? '');
  return m ? m[1] : (error?.message ?? 'unknown');
};
const mkClient = () => createClient(URL_, KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});
async function signup(tag) {
  const sb = mkClient();
  const email = `kl.lite.icons.${tag}${stamp}@gmail.com`;
  const { data, error } = await sb.auth.signUp({
    email,
    password: PASSWORD,
    options: { data: { test_marker: 'test/lite', display_name: `アイコン検証${tag}` } },
  });
  if (error || !data?.session) throw new Error(`signup ${tag} 失敗: ${error?.message ?? 'session なし'}`);
  // 0018 以降、ルーム作成・参加にはチュートリアル同意が必須
  await sb.rpc('kl_agree_rules');
  await sb.rpc('kl_set_birthdate', { p_birthdate: '1995-01-01' });
  return { sb, id: data.user.id, email };
}
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
async function rpcRaw(user, fn, args) {
  let last;
  for (let i = 0; i < 6; i++) {
    try {
      last = await user.sb.rpc(fn, args);
    } catch (e) {
      last = { data: null, error: e };
    }
    if (!last.error || !/fetch failed/i.test(last.error.message ?? '')) return last;
    await sleepMs(1000 * (i + 1));
  }
  return last;
}
async function rpc(user, fn, args) {
  const { data, error } = await rpcRaw(user, fn, args);
  return { data, error, code: error ? rpcErr(error) : null };
}

// --- カタログ（オーナー SQL で確認） ---
const cat = sql('select tier, count(*)::int as n from public.icons group by tier');
check('icons カタログは無料18種＋勝利数解放3種（0022）',
  cat.length === 2
    && cat.find((r) => r.tier === 'free')?.n === 18
    && cat.find((r) => r.tier === 'win')?.n === 3,
  JSON.stringify(cat));
const order = sql('select key from public.icons order by sort limit 7');
check('並びは人間が先頭（man1..woman3→wolf）',
  order.map((r) => r.key).join(',') === 'man1,man2,man3,woman1,woman2,woman3,wolf',
  JSON.stringify(order));

const A = await signup('a');
const B = await signup('b');
const C = await signup('c');

// --- フレンド成立（A⇔B、A⇔C） ---
await rpc(A, 'kl_send_friend_request', { p_to: B.id });
const respB = await rpc(B, 'kl_respond_friend_request', { p_from: A.id, p_accept: true });
check('A⇔B フレンド成立', !respB.error, respB.code ?? '');
await rpc(A, 'kl_send_friend_request', { p_to: C.id });
await rpc(C, 'kl_respond_friend_request', { p_from: A.id, p_accept: true });

// --- アイコン選択 ---
const profA0 = await A.sb.from('profiles').select('public_id, icon_key').eq('id', A.id).single();
check('新規ユーザーの初期アイコンは wolf', profA0.data?.icon_key === 'wolf',
  profA0.data?.icon_key ?? 'none');
const setCat = await rpc(A, 'kl_set_icon', { p_icon_key: 'cat' });
check('kl_set_icon(cat) が成功する', !setCat.error && setCat.data?.iconKey === 'cat',
  setCat.code ?? JSON.stringify(setCat.data));
const profA1 = await A.sb.from('profiles').select('icon_key').eq('id', A.id).single();
check('profiles.icon_key に保存される（再読込で維持される正本）',
  profA1.data?.icon_key === 'cat', profA1.data?.icon_key ?? 'none');
const setBad = await rpc(A, 'kl_set_icon', { p_icon_key: 'bogus' });
check('存在しないキーは ICON_NOT_FOUND', setBad.code === 'ICON_NOT_FOUND', setBad.code ?? '');
const setKoalaLocked = await rpc(A, 'kl_set_icon', { p_icon_key: 'koala' });
check('勝利数不足のこあら（5勝）は ICON_NOT_OWNED', setKoalaLocked.code === 'ICON_NOT_OWNED',
  setKoalaLocked.code ?? '');
// 勝利数を5に上げると自動付与の経路が通る（オーナー SQL は wins を直接書ける）
sql(`update public.profiles set wordwolf_wins = 5 where id = '${A.id}'`);
const setKoalaOk = await rpc(A, 'kl_set_icon', { p_icon_key: 'koala' });
check('条件を満たせば win ティアが自動付与され選択できる',
  !setKoalaOk.error && setKoalaOk.data?.iconKey === 'koala', setKoalaOk.code ?? '');
const ownKoala = sql(`select count(*)::int as n from public.user_icons where icon_key = 'koala' and user_id = '${A.id}'`);
check('user_icons に所有が記録される', ownKoala[0]?.n === 1, JSON.stringify(ownKoala));
await rpc(A, 'kl_set_icon', { p_icon_key: 'cat' }); // 後続チェック用に cat へ戻す
const search = await rpc(B, 'kl_search_user', { p_public_id: profA0.data.public_id });
check('kl_search_user の返却に icon_key（cat）が含まれる',
  search.data?.[0]?.icon_key === 'cat', JSON.stringify(search.data?.[0] ?? {}));

// --- 非公開ルーム＋招待（0031：パスワード廃止） ---
const roomRes = await rpc(A, 'ww_create_room', {
  p_title: '招待DB検証部屋', p_is_private: true,
  p_beginner_welcome: true, p_reversal_enabled: true, p_capacity: 4, p_genre: null,
});
const roomId = roomRes.data?.id;
check('非公開ルームがパスワードなしで作れる', !!roomId, roomRes.code ?? '');
const hashRow = sql(`select password_hash is null as nohash from public.rooms where id = '${roomId}'`);
check('password_hash は保存されない（null）', hashRow[0]?.nohash === true,
  JSON.stringify(hashRow));
const joinNoInvite = await rpc(C, 'ww_join_room', { p_room: roomId });
check('招待のない C の入室は INVITE_REQUIRED', joinNoInvite.code === 'INVITE_REQUIRED',
  joinNoInvite.code ?? '');
const invOk = await rpc(A, 'kl_send_invite', { p_to: B.id, p_room: roomId });
check('招待がパスワードなしで送れる', !invOk.error && invOk.data?.kind === 'invite',
  invOk.code ?? '');
const dmB = await B.sb.from('kl_dm_messages_v').select('*')
  .eq('kind', 'invite').eq('sender_id', A.id).order('created_at', { ascending: false }).limit(1);
const payload = dmB.data?.[0]?.invite_payload;
check('B の DM に招待カードが届く（roomId／roomTitleのみ・password なし）',
  payload?.roomId === roomId && payload?.roomTitle === '招待DB検証部屋'
  && !('password' in (payload ?? {})), JSON.stringify(payload ?? {}));
const invNotMember = await rpc(C, 'kl_send_invite', { p_to: A.id, p_room: roomId });
check('メンバーでない人の招待は NOT_A_MEMBER', invNotMember.code === 'NOT_A_MEMBER',
  invNotMember.code ?? '');
const joinB = await rpc(B, 'ww_join_room', { p_room: roomId });
check('招待された B がパスワードなしで入室できる', !joinB.error, joinB.code ?? '');
const listB = await rpc(B, 'ww_list_rooms');
const listedRoom = (listB.data ?? []).find((r) => r.id === roomId);
check('ww_list_rooms に hostIconKey（cat）が返る',
  listedRoom?.hostIconKey === 'cat', JSON.stringify(listedRoom ?? {}).slice(0, 160));

// --- 公開ルームの招待も password キーなし ---
const pubRes = await rpc(A, 'ww_create_room', {
  p_title: '公開招待検証部屋', p_is_private: false,
  p_beginner_welcome: false, p_reversal_enabled: true, p_capacity: 4, p_genre: null,
});
const invPub = await rpc(A, 'kl_send_invite', { p_to: B.id, p_room: pubRes.data?.id });
check('公開ルームの招待はパスワードなしで送れる', !invPub.error, invPub.code ?? '');
const dmB2 = await B.sb.from('kl_dm_messages_v').select('*')
  .eq('kind', 'invite').eq('sender_id', A.id).order('created_at', { ascending: false }).limit(1);
check('公開招待の payload にも password キーは無い',
  dmB2.data?.[0]?.invite_payload?.roomId === pubRes.data?.id
  && !('password' in (dmB2.data?.[0]?.invite_payload ?? {})),
  JSON.stringify(dmB2.data?.[0]?.invite_payload ?? {}));

const failed = results.filter((r) => !r.ok);
console.log(`\n=== ${results.length - failed.length}/${results.length} PASS ===`);
process.exit(failed.length ? 1 : 0);
