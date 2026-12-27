// Cloudflare Pages ビルド用：環境変数から client/kl-config.js を生成する。
// 本家（人狼NIGHT）の build-pages-config.mjs のパターンをコピーし、
// Lite 用に独立させたもの（環境変数は KL_ プレフィックス）。
// index.html がアプリ本体より先に kl-config.js を読み、client/config.js が
// window.__KL_CONFIG__ として拾う。実値はリポジトリにコミットしない
// （kl-config.js は .gitignore 済み）。
//
// セキュリティ修正バッチ4（G10）：生成物は全訪問者へ配信される静的ファイル
// なので、環境変数に secret / service-role キーが誤って入っていたら
// そのまま公開されてしまう。未設定・キー種別不正の場合は警告で済ませず
// ビルドを失敗させ、ファイルも書かない。受け付けるのは
//   - publishable キー（sb_publishable_ プレフィックス）
//   - 旧 anon キー（JWT で payload の role が "anon"）
// の2種だけ。キー値そのものはログに出さない。
import { writeFileSync } from 'node:fs';

function fail(message) {
  console.error(`[build-pages-config] ERROR: ${message}`);
  process.exit(1);
}

const supabaseUrl = (process.env.KL_SUPABASE_URL ?? '').trim();
const supabaseKey = (process.env.KL_SUPABASE_KEY ?? '').trim();

if (!supabaseUrl) fail('KL_SUPABASE_URL が未設定です。ビルドを中止します。');
if (!supabaseKey) fail('KL_SUPABASE_KEY が未設定です。ビルドを中止します。');

let parsedUrl;
try {
  parsedUrl = new URL(supabaseUrl);
} catch {
  fail('KL_SUPABASE_URL が URL として解釈できません。ビルドを中止します。');
}
if (parsedUrl.protocol !== 'https:') {
  fail('KL_SUPABASE_URL は https:// で始まる必要があります。ビルドを中止します。');
}

function isPublishableKey(key) {
  return /^sb_publishable_[A-Za-z0-9_-]+$/.test(key);
}

function isAnonJwt(key) {
  const parts = key.split('.');
  if (parts.length !== 3) return false;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1].replace(/-/g, '+').replace(/_/g, '/'), 'base64')
        .toString('utf8'),
    );
    return payload?.role === 'anon';
  } catch {
    return false;
  }
}

if (!isPublishableKey(supabaseKey) && !isAnonJwt(supabaseKey)) {
  fail(
    'KL_SUPABASE_KEY が publishable / anon キーではありません' +
      '（secret / service-role キーの誤設定の疑い）。' +
      '公開クライアント設定へ書かずにビルドを中止します。',
  );
}

const cfg = { supabaseUrl, supabaseKey };
writeFileSync(
  new URL('../client/kl-config.js', import.meta.url),
  `window.__KL_CONFIG__ = ${JSON.stringify(cfg, null, 2)};\n`,
);
console.log('[build-pages-config] client/kl-config.js を生成しました（キー種別検証済み）');
