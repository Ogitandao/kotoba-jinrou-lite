// ビルド時キー検証（G10）の回帰テスト。
// scripts/build-pages-config.mjs が
//   - 環境変数欠落で失敗する
//   - secret / service-role / 不正キーで失敗し、ファイルを書かない
//   - publishable / anon JWT で成功する
// ことを確認する。既存 client/kl-config.js は退避して必ず復元する。
// 実行：node scripts/verify-build-config.mjs
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs';

const cfgPath = new URL('../client/kl-config.js', import.meta.url);
const hadCfg = existsSync(cfgPath);
const savedCfg = hadCfg ? readFileSync(cfgPath, 'utf8') : null;

let failures = 0;
function check(name, ok, detail = '') {
  if (!ok) failures += 1;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' — ' + detail : ''}`);
}

const b64url = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const anonJwt = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ role: 'anon', aud: 'authenticated' })}.fakesig`;
const serviceJwt = `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ role: 'service_role', aud: 'authenticated' })}.fakesig`;
const URL_OK = 'https://example.supabase.co';

function runBuild(env) {
  const r = spawnSync('node', ['scripts/build-pages-config.mjs'], {
    cwd: new URL('..', import.meta.url),
    env: { ...process.env, KL_SUPABASE_URL: '', KL_SUPABASE_KEY: '', ...env },
    encoding: 'utf8',
  });
  return r;
}

try {
  // 失敗ケースでは既存ファイルが書き換わらないことを見るため、目印を置く
  const sentinel = '// sentinel-do-not-overwrite\n';
  writeFileSync(cfgPath, sentinel);

  const failCases = [
    ['両方未設定', {}],
    ['URLだけ未設定', { KL_SUPABASE_KEY: 'sb_publishable_dummy' }],
    ['キーだけ未設定', { KL_SUPABASE_URL: URL_OK }],
    ['secretキー', { KL_SUPABASE_URL: URL_OK, KL_SUPABASE_KEY: 'sb_secret_dummy' }],
    ['service_role JWT', { KL_SUPABASE_URL: URL_OK, KL_SUPABASE_KEY: serviceJwt }],
    ['ただの文字列キー', { KL_SUPABASE_URL: URL_OK, KL_SUPABASE_KEY: 'not-a-key' }],
    ['http URL', { KL_SUPABASE_URL: 'http://example.supabase.co', KL_SUPABASE_KEY: 'sb_publishable_dummy' }],
  ];
  for (const [name, env] of failCases) {
    const r = runBuild(env);
    check(`失敗する: ${name}`, r.status !== 0, `exit=${r.status}`);
    check(`ファイルを書かない: ${name}`, readFileSync(cfgPath, 'utf8') === sentinel);
    check(`キー値をログに出さない: ${name}`,
      !`${r.stdout}${r.stderr}`.includes('sb_secret_dummy')
        && !`${r.stdout}${r.stderr}`.includes(serviceJwt));
  }

  const okCases = [
    ['publishableキー', 'sb_publishable_dummy'],
    ['anon JWT', anonJwt],
  ];
  for (const [name, key] of okCases) {
    const r = runBuild({ KL_SUPABASE_URL: URL_OK, KL_SUPABASE_KEY: key });
    check(`成功する: ${name}`, r.status === 0, `exit=${r.status} ${r.stderr ?? ''}`);
    const written = readFileSync(cfgPath, 'utf8');
    check(`設定が書かれる: ${name}`, written.includes(URL_OK) && written.includes(key));
  }
} finally {
  if (hadCfg) writeFileSync(cfgPath, savedCfg);
  else rmSync(cfgPath, { force: true });
}

console.log(failures === 0 ? '=== ALL PASS ===' : `=== ${failures} FAILURES ===`);
process.exit(failures === 0 ? 0 : 1);
