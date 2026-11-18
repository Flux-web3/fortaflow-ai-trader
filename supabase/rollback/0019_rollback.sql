-- ---------------------------------------------------------------------------
-- Rollback for 0019_fk_indexes.sql
--
-- NOT in supabase/migrations/ on purpose, for the reason 0001_rollback.sql
-- gives: a file there would be applied by the next `supabase db push`. Paste
-- this into the SQL Editor by hand, on purpose, or not at all.
--
-- WHAT IT COSTS
-- No data and no constraint: only the four indexes go. The foreign keys stay,
-- so referential behaviour is unchanged; what returns is the sequential scan
-- of journal_entries on every provider account removed, of connector_pairings
-- on every connector device removed, and of broker_credentials /
-- journal_entry_images on every auth user removed, plus the unindexed
-- broker_credentials lookup by user_id in the cTrader token refresh.
--
-- LOCKS
-- DROP INDEX takes an ACCESS EXCLUSIVE lock on the table for a moment. On a
-- busy table, run each statement on its own, outside a transaction, as
--   drop index concurrently if exists public.<name>;
-- (CONCURRENTLY cannot run inside a transaction block, which is why the
-- statements below are the plain form.)
--
-- Idempotent: every drop is IF EXISTS.
-- ---------------------------------------------------------------------------

drop index if exists public.journal_entries_provider_account_id_idx;
drop index if exists public.connector_pairings_claimed_device_id_idx;
drop index if exists public.broker_credentials_user_id_idx;
drop index if exists public.journal_entry_images_user_id_idx;
