// 検証用アカウントの共通基盤（セキュリティ修正バッチ4 / G11）
//
// 方針（固定パスワード・予測可能識別子・残留アカウントの全廃）:
// - パスワードは実行ごとに暗号乱数で生成し、ソースには一切書かない。
// - メール識別子（stamp）も実行ごとの暗号乱数。時刻からは推測できない。
// - このモジュールを import したプロセスは、終了時（正常・失敗・例外いずれも）
//   に stamp を含む検証用アカウントを本番DBから削除する。削除は
//   kl_delete_my_account と同じ付け替え（グループ作成者の引き継ぎ、
//   NO ACTION 外部キーの NULL 化、ユーザーID配列からの除去）を
//   stamp 一致アカウント全体へ一括適用してから auth.users を消す。
// - 残高は削除前に台帳へ戻し入れ（test_cleanup_reversal）を記録してから
//   ゼロ化する。ティッカー検証のような台帳外付与も残らない。
// - モデレーションケースは、対象または紐づく通報が検証用アカウントの
//   ものだけを先に消す（実ユーザーのケース・通報には触らない）。
//
// 使い方: 各 verify スクリプトで
//   import { TEST_PASSWORD, TEST_STAMP } from './test-accounts.mjs';
//   const pw = TEST_PASSWORD; const stamp = TEST_STAMP;
// とし、メールは従来どおり kl.lite.<種別>.<tag>${stamp}@gmail.com 形式にする。
// stamp を含まないメールで作ったアカウントは掃除対象にならないので禁止。
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';

export const TEST_PASSWORD = `Kl!${randomBytes(24).toString('base64url')}`;
export const TEST_STAMP = randomBytes(9).toString('hex');

const REF = 'dtdwkluanoaqiaruzbwe';
const HELPER = `${process.env.HOME}/workspace/custom-connectors/custom.supabase/bin/supabase_api.py`;

// stamp（実行ごとの暗号乱数18桁）一致の検証用アカウント集合。
// stamp を知らない限り実ユーザーのメールが一致することはない。
const TEST_IDS = `select id from auth.users
  where email like 'kl.lite.%${TEST_STAMP}@gmail.com'`;

function sql(q) {
  execFileSync('python3', [HELPER, 'query', REF, q],
    { encoding: 'utf8', timeout: 120000, stdio: ['ignore', 'pipe', 'pipe'] });
}

let cleaned = false;
export function cleanupTestAccounts() {
  if (cleaned) return;
  cleaned = true;
  const statements = [
    // モデレーションケース（対象が検証用、または紐づく通報の通報者／対象が検証用）
    `delete from public.moderation_cases c
      where c.target_user_id in (${TEST_IDS})
         or (c.target_user_id is null and exists (select 1 from public.reports r
                     where r.id = any(c.report_ids)
                       and (r.reporter_id in (${TEST_IDS})
                            or r.target_user_id in (${TEST_IDS}))))`,
    // 残高の台帳戻し入れ（残高がある財布だけ）
    `insert into public.coin_ledger
       (user_id, delta_free, delta_paid, reason,
        balance_free_before, balance_free_after,
        balance_paid_before, balance_paid_after, metadata)
     select w.user_id, -w.free_balance, -w.paid_balance, 'test_cleanup_reversal',
            w.free_balance, 0, w.paid_balance, 0,
            jsonb_build_object('cleanup', 'verify-script-exit')
       from public.coin_wallets w
      where w.user_id in (${TEST_IDS})
        and (w.free_balance <> 0 or w.paid_balance <> 0)`,
    `update public.coin_wallets set free_balance = 0, paid_balance = 0
      where user_id in (${TEST_IDS})`,
    // グループ作成者の引き継ぎ（検証用以外のメンバーがいる場合だけ。
    // 全員検証用なら cascade でグループごと消える）
    `update public.kl_groups g
        set created_by = (
          select m.user_id from public.kl_group_members m
           where m.group_id = g.id
             and m.user_id not in (${TEST_IDS})
           order by m.joined_at asc limit 1)
      where g.created_by in (${TEST_IDS})
        and exists (select 1 from public.kl_group_members m2
                     where m2.group_id = g.id
                       and m2.user_id not in (${TEST_IDS}))`,
    // NO ACTION 外部キーの NULL 化
    `update public.ww_votes set target_id = null where target_id in (${TEST_IDS})`,
    `update public.ww_games set exiled_id = null where exiled_id in (${TEST_IDS})`,
    // ユーザーID配列からの除去
    `update public.ww_sets s
        set player_ids = array(select x from unnest(s.player_ids) x
                                where x not in (${TEST_IDS})),
            terminated_user_ids = array(select x from unnest(s.terminated_user_ids) x
                                         where x not in (${TEST_IDS})),
            terminate_after_game_user_ids =
              array(select x from unnest(s.terminate_after_game_user_ids) x
                     where x not in (${TEST_IDS}))
      where exists (select 1 from unnest(s.player_ids) x where x in (${TEST_IDS}))
         or exists (select 1 from unnest(s.terminated_user_ids) x where x in (${TEST_IDS}))
         or exists (select 1 from unnest(s.terminate_after_game_user_ids) x
                     where x in (${TEST_IDS}))`,
    `update public.ww_game_secrets s
        set wolf_ids = array(select x from unnest(s.wolf_ids) x
                              where x not in (${TEST_IDS}))
      where exists (select 1 from unnest(s.wolf_ids) x where x in (${TEST_IDS}))`,
    // 本体削除（profiles 以下 cascade）
    `delete from auth.users where id in (${TEST_IDS})`,
  ];
  try {
    sql(`begin;\n${statements.join(';\n')};\ncommit;`);
  } catch (e) {
    // 掃除失敗で検証結果を潰さない。ただし黙って残さないよう必ず出す。
    console.error(`[test-accounts] cleanup failed: ${String(e.stdout ?? e.stderr ?? e.message).slice(0, 500)}`);
  }
}

process.on('exit', cleanupTestAccounts);
