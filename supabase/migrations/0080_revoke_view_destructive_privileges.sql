-- セキュリティ修正バッチ3 追補：0078 で作ったマスク済みビューに、
-- Supabase の既定 ACL で TRUNCATE / TRIGGER / REFERENCES が付いたまま
-- 残っていた（0079 の剥奪ループは pg_tables のみでビュー対象外だった）。
-- ビューは SELECT のみに絞る。
revoke insert, update, delete, truncate, trigger, references
  on public.kl_dm_messages_v, public.kl_group_messages_v,
     public.ww_room_messages_v, public.ww_messages_v,
     public.kl_group_members_v
  from public, anon, authenticated;
grant select
  on public.kl_dm_messages_v, public.kl_group_messages_v,
     public.ww_room_messages_v, public.ww_messages_v,
     public.kl_group_members_v
  to authenticated;
