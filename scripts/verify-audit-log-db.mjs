// 監査ログ基盤（0072）の検証。
// 静的チェック（migrationファイル）と、実DBチェック（要Lite用トークン）の二段。
// 実DBは Management API 経由で読み取りクエリのみ実行する（書き込みなし）。
// 使い方: node scripts/verify-audit-log-db.mjs [--static-only]
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const sql = readFileSync(new URL('../supabase/migrations/0072_audit_log_foundation.sql', import.meta.url), 'utf8');
let fail = 0;
const check = (name, cond) => { console.log(`${cond ? 'ok' : 'NG'} ${name}`); if (!cond) fail++; };

for (const t of ['audit_events', 'room_events', 'coin_orders', 'coin_order_events', 'gacha_draws'])
  check(`table ${t}`, sql.includes(`create table if not exists public.${t}`));
for (const c of ['balance_free_before', 'balance_paid_after', 'idempotency_key', 'metadata'])
  check(`coin_ledger.${c}`, sql.includes(c));
check('ledger FK set null', /coin_ledger[\s\S]*on delete set null/.test(sql));
check('append-only guard', sql.includes('kl__append_only_guard'));
check('play purchase RPC', sql.includes('kl_record_play_purchase'));
check('play refund RPC', sql.includes('kl_record_play_refund'));
check('order id unique', sql.includes('store_order_id text not null unique'));
check('token hash only', sql.includes('purchase_token_hash'));
check('room event trigger', sql.includes('rooms_audit_event'));
check('login daily', sql.includes('login_daily'));
check('RPCs service_role only', (sql.match(/revoke all on function public\.kl_(apply_coin|record_play|audit)/g) || []).length >= 4);

if (!process.argv.includes('--static-only')) {
  const q = `select
    (select count(*) from information_schema.tables where table_schema='public'
       and table_name in ('audit_events','room_events','coin_orders','coin_order_events','gacha_draws')) as tables,
    (select count(*) from information_schema.columns where table_schema='public'
       and table_name='coin_ledger' and column_name in
       ('balance_free_before','balance_free_after','balance_paid_before','balance_paid_after','idempotency_key','metadata')) as ledger_cols`;
  try {
    const out = execFileSync('python3', [
      `${process.env.HOME}/workspace/custom-connectors/custom.supabase/bin/supabase_api.py`,
      'query', 'dtdwkluanoaqiaruzbwe', q], { encoding: 'utf8' });
    console.log(out.trim());
    check('実DB: 0072適用済み（tables=5, ledger_cols=6）',
      /"tables":\s*5/.test(out) && /"ledger_cols":\s*6/.test(out));
  } catch (e) {
    console.log('実DBチェック不可（トークン切替待ちの可能性）:', String(e.stdout || e.message).slice(0, 200));
    fail++;
  }
}
process.exit(fail ? 1 : 0);
