// プッシュ通知確認の「1端末1回だけ聞く」設計穴の回帰テスト
// （2026-12-28 おぎ実機：同じ端末で新規アカウントを作っても通知確認が
// 出ず、そのアカウントの kl_push_prefs が未保存のまま push が届かなかった）
//
// 検証範囲：
// - 3経路（maybeAskPushAtSetup / maybeAskPushRetry / maybeAskPush）が
//   すべて「アカウント単位フラグ＋サーバー設定保存済みチェック」を通る
// - 旧・端末単位キー（サフィックスなし）を読みに行かない
// - 許可済み端末では確認なし自動ON保存＋購読、拒否済みではOFF保存
// - getPushPrefs 未保存時は saved:false + master:false（表示と実状態一致）
// - バッジ単独保存で master 既定値の行を作らない（表示状態を一緒に保存）
// - Sim モードでは getPushPrefs が saved:true（従来表示を壊さない）
// 実行: node scripts/verify-push-ask.mjs
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const client = path.join(root, 'client');
const appSrc = readFileSync(path.join(client, 'js/app.js'), 'utf8');
const adapterSrc = readFileSync(path.join(client, 'js/data-adapter.js'), 'utf8');

const results = [];
function check(name, cond, detail = '') {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${cond ? '' : ' — ' + detail}`);
}

// --- フラグはアカウント単位 ---
check('pushAskedKey がユーザーID付きキーを作る',
  /function pushAskedKey\(name\) \{[\s\S]*?state\.me\?\.id[\s\S]*?`\$\{name\}:\$\{uid\}`/.test(appSrc));
check('旧・端末単位キーを直接読んでいない',
  !/localStorage\.getItem\('kl_push_(setup_asked|retry_asked|asked)'\)/.test(appSrc));
check('旧・端末単位キーを直接書いていない',
  !/localStorage\.setItem\('kl_push_(setup_asked|retry_asked|asked)'/.test(appSrc));

// --- 3経路すべてが保存済みチェックを通る ---
const onboarding = appSrc.slice(appSrc.indexOf('async function askPushOnboarding'),
  appSrc.indexOf('// 通知タップからの遷移'));
check('askPushOnboarding が pushPrefsSaved（hasPushPrefs）で止まる',
  onboarding.includes('if (await pushPrefsSaved()) return;'));
check('maybeAskPushAtSetup が共通本体を通る',
  /function maybeAskPushAtSetup\(\) \{\s*return askPushOnboarding\('kl_push_setup_asked', 600\);/.test(appSrc));
check('maybeAskPushRetry が共通本体を通る',
  /function maybeAskPushRetry\(\) \{\s*return askPushOnboarding\('kl_push_retry_asked', 1200\);/.test(appSrc));
const dmAsk = appSrc.slice(appSrc.indexOf('async function maybeAskPush()'),
  appSrc.indexOf('// 通知オンボーディング本体'));
check('maybeAskPush（初回DM）がアカウント単位フラグ＋保存済みチェックを通る',
  dmAsk.includes("pushAlreadyAsked('kl_push_asked')")
  && dmAsk.includes('if (await pushPrefsSaved()) return;')
  && dmAsk.includes("markPushAsked('kl_push_asked')"));
check('pushPrefsSaved は hasPushPrefs を見る（読めない時は聞かない）',
  /async function pushPrefsSaved\(\) \{\s*try \{ return await DATA\.hasPushPrefs\(\); \} catch \{ return true; \}/.test(appSrc));

// --- 許可状態ごとの従来仕様 ---
check('許可済みは確認なし自動ON保存＋購読',
  onboarding.includes("Notification.permission === 'granted'")
  && onboarding.includes('savePushPrefs({ master: true, ...pushCatState })')
  && onboarding.includes('await ensurePushSubscription();'));
check('拒否済みはOFF保存',
  onboarding.includes("Notification.permission === 'denied'")
  && onboarding.includes('savePushPrefs({ master: false,'));
check('push非対応・Simでは静かにスキップ（pushSupported維持）',
  onboarding.includes('if (!pushSupported()) return;')
  && dmAsk.includes('if (!pushSupported()) return;')
  && appSrc.includes("DATA.mode !== 'sim'"));
check('チュートリアル繰り延べ（afterTutorial）維持',
  appSrc.includes('state.afterTutorial = () => maybeAskPushAtSetup();'));

// --- 未保存時の表示と実状態の一致 ---
check('getPushPrefs 未保存は saved:false + master:false',
  adapterSrc.includes('const unsaved = { master: false,')
  && adapterSrc.includes('saved: false }')
  && adapterSrc.includes('return data ? { ...data, saved: true } : unsaved;'));
check('バッジ保存は表示中の master・カテゴリも一緒に保存する',
  /savePushPrefs\(\{\s*badge: pushBadgeOn,\s*master: \$\('push-master'\)\.checked,\s*\.\.\.pushCatState,/.test(appSrc));

// --- Sim モードの実挙動（jsdom） ---
const html = readFileSync(path.join(client, 'index.html'), 'utf8');
const dom = new JSDOM(html, { url: 'http://localhost/', runScripts: 'outside-only', pretendToBeVisual: true });
const { window } = dom;
window.HTMLCanvasElement.prototype.getContext = () => new Proxy({}, {
  get: (t, p) => (typeof p === 'string' ? () => {} : undefined),
  set: () => true,
});
for (const rel of ['js/dummy-data.js', 'js/data-adapter.js']) {
  window.eval(readFileSync(path.join(client, rel), 'utf8'));
}
const simPrefs = await window.KL_DATA.getPushPrefs();
check('Sim getPushPrefs は saved:true + master:true（従来表示維持）',
  simPrefs.saved === true && simPrefs.master === true, JSON.stringify(simPrefs));
check('Sim hasPushPrefs は true（確認を出さない）',
  (await window.KL_DATA.hasPushPrefs()) === true);

const failed = results.filter((r) => !r.ok).length;
console.log(`\n=== ${results.length - failed}/${results.length} PASS ===`);
process.exit(failed ? 1 : 0);
