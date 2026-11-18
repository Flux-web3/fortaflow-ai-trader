-- ---------------------------------------------------------------------------
-- Rollback for 0017_function_execute_privileges.sql
--
-- NOT in supabase/migrations/ on purpose: `supabase db push` applies every .sql
-- in that directory in sorted order and reads the version from the numeric
-- prefix, so a rollback filed there would be version 0017 too and would undo
-- its own migration on the very next deploy. Same reasoning as the other files
-- in this directory. Paste this into the SQL Editor by hand, on purpose, or not
-- at all.
--
-- THIS FILE REOPENS WHAT 0017 CLOSED. Run the smallest section that unblocks
-- whatever broke, not the whole file. The sections are independent. Only §1 is
-- live as written: running the file unedited restores service_role's grant on
-- save_strategy_version and nothing else. §2 and §3 are commented out and,
-- uncommented together with §1, restore the pre-0017 privileges exactly.
--
-- WHAT COULD HAVE BROKEN
-- 0017 changes privileges and nothing else, so a breakage looks like one
-- error: `42501 permission denied for function <name>`, surfaced by PostgREST
-- as a 401/403 on `/rest/v1/rpc/<name>`. The function name in that message
-- says which section below to run. Every section re-creates exactly the grant
-- the platform defaults had made before 0017; none of them touches a table, a
-- policy or a function body.
-- ---------------------------------------------------------------------------


-- ---------------------------------------------------------------------------
-- §1 — save_strategy_version for service_role.
--
-- The likeliest one to be wanted: 0017 took it away although no code in this
-- repo used it, so if anything breaks it is a caller outside this repo — a
-- script or tool holding the service-role key. Note what it restores: under
-- service_role the function bypasses RLS and can version ANY trader's
-- strategy. Prefer fixing the caller to use the trader's own session.
-- ---------------------------------------------------------------------------

grant execute on function public.save_strategy_version(uuid, jsonb, text) to service_role;


-- ---------------------------------------------------------------------------
-- §2 — save_strategy_version for anon.
--
-- No legitimate path needs this: the browser only saves a version while signed
-- in, and an anonymous call can only ever answer "Strategy not found". Present
-- for completeness so this file can restore the pre-0017 state exactly.
-- ---------------------------------------------------------------------------

-- grant execute on function public.save_strategy_version(uuid, jsonb, text) to anon;


-- ---------------------------------------------------------------------------
-- §3 — the three backend-only functions for anon and authenticated.
--
-- Commented out because nothing should need it: their only callers are the
-- `integrations` and `connector` Edge Functions, which use the service-role
-- key, and service_role keeps EXECUTE throughout. If a browser call to one of
-- these starts failing after 0017, that call was the bug — it was running a
-- cross-tenant queue operation under a user's token. Uncomment only to buy
-- time while that is fixed.
-- ---------------------------------------------------------------------------

-- grant execute on function
--   public.provider_claim_sync_jobs(integer, timestamptz, integer, integer, uuid)
--   to anon, authenticated;
-- grant execute on function
--   public.provider_count_runnable_sync_jobs(timestamptz, integer, uuid)
--   to anon, authenticated;
-- grant execute on function
--   public.claim_connector_pairing(text, timestamptz, uuid, text, text, text, text)
--   to anon, authenticated;
