-- 0074: 追記専用ガードの record フィールド参照修正（0072追随）
-- 0072の kl__append_only_guard は、対象テーブルに存在しない
-- new.user_id を条件式で参照し、アカウント削除時の匿名化UPDATE
-- （audit_events / room_events 等の actor_id・target_user_id の
-- set null）で record "new" has no field "user_id" となり削除自体を
-- 止めていた（verify-account-delete-db 実DBで検出）。
-- 全テーブルを to_jsonb 経由の比較に統一し、許可するのは
-- 「匿名化キー以外は不変、匿名化キーは同値または null 化のみ」。

create or replace function public.kl__append_only_guard()
returns trigger language plpgsql set search_path = public
as $$
declare
  v_keys text[];
  v_key text;
  v_old jsonb := to_jsonb(old);
  v_new jsonb;
begin
  if current_setting('kl.allow_audit_purge', true) = 'on' then
    return coalesce(new, old);
  end if;
  if tg_op = 'UPDATE' then
    v_new := to_jsonb(new);
    v_keys := case tg_table_name
      when 'coin_ledger' then array['user_id']
      when 'gift_history' then array['sender_id', 'receiver_id']
      when 'audit_events' then array['actor_id', 'target_user_id']
      when 'room_events' then array['actor_id', 'target_user_id']
      when 'gacha_draws' then array['user_id']
      else array[]::text[]
    end;
    if (v_new - v_keys) = (v_old - v_keys) then
      foreach v_key in array v_keys loop
        if v_new -> v_key <> 'null'::jsonb
           and v_new -> v_key is distinct from v_old -> v_key then
          raise exception 'APPEND_ONLY: % は追記専用です', tg_table_name
            using errcode = 'P0001';
        end if;
      end loop;
      return new;
    end if;
  end if;
  raise exception 'APPEND_ONLY: % は追記専用です', tg_table_name using errcode = 'P0001';
end $$;
