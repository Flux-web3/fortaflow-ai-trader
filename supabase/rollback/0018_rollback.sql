-- ---------------------------------------------------------------------------
-- Rollback for 0018_advisor_hardening.sql
--
-- NOT in supabase/migrations/ on purpose: `supabase db push` applies every .sql
-- in that directory in sorted order and reads the version from the numeric
-- prefix, so a rollback filed there would be version 0018 too and would undo
-- its own migration on the very next deploy. Same reasoning as the other files
-- in this directory. Paste this into the SQL Editor by hand, on purpose, or not
-- at all.
--
-- THIS FILE REOPENS WHAT 0018 CLOSED. Run the smallest section that unblocks
-- whatever broke, not the whole file. The sections are independent. Only §1 is
-- live as written: running the file unedited restores touch_updated_at()'s
-- unpinned search_path and nothing else. §2-§4 are commented out and,
-- uncommented together with §1, restore the pre-0018 privileges exactly (the
-- platform-default grants; grantor postgres).
--
-- WHAT COULD HAVE BROKEN, AND HOW IT WOULD LOOK
--   §1 touch_updated_at()   Nothing should: `now()` is pg_catalog's and the
--                           tests update every table carrying the trigger. Kept
--                           live because it is the one section that reopens
--                           nothing exploitable from the API.
--   §2 broker_credentials   `42501 permission denied for table
--                           broker_credentials` — from a caller using the
--                           publishable key or a user's session. No code in this
--                           repo does; the `broker` Edge Function uses the
--                           service-role key, which 0018 does not touch. Such a
--                           caller is the bug: with RLS on and no policy it
--                           could only ever see zero rows anyway.
--   §3 handle_new_user()    `permission denied for function handle_new_user`.
--                           Signup cannot produce it — trigger functions are not
--                           EXECUTE-checked when they fire — so if it appears,
--                           something is calling the function directly.
--   §4 rls_auto_enable()    Only on a project that has it (production). The
--                           event trigger does not need EXECUTE; this section
--                           exists only to restore the exact prior state.
-- None of these sections touches the ensure_rls event trigger, which 0018 did
-- not touch either.
-- ---------------------------------------------------------------------------


-- ---------------------------------------------------------------------------
-- §1 — touch_updated_at(): back to the caller's search_path.
-- ---------------------------------------------------------------------------

alter function public.touch_updated_at() reset search_path;


-- ---------------------------------------------------------------------------
-- §2 — broker_credentials: the platform-default grants to the API roles.
-- Reopens TRUNCATE and TRIGGER, which RLS does not filter.
-- ---------------------------------------------------------------------------

-- grant all on public.broker_credentials to anon, authenticated;


-- ---------------------------------------------------------------------------
-- §3 — handle_new_user(): EXECUTE for PUBLIC and the API roles.
-- ---------------------------------------------------------------------------

-- grant execute on function public.handle_new_user() to public, anon, authenticated;


-- ---------------------------------------------------------------------------
-- §4 — rls_auto_enable(): EXECUTE for PUBLIC and the API roles, where it exists.
-- ---------------------------------------------------------------------------

-- do $$
-- begin
--   if to_regprocedure('public.rls_auto_enable()') is not null then
--     grant execute on function public.rls_auto_enable() to public, anon, authenticated;
--   end if;
-- end $$;
