-- ---------------------------------------------------------------------------
-- Rollback for 0020_ensure_rls_fail_closed.sql
--
-- NOT in supabase/migrations/ on purpose: `supabase db push` applies every .sql
-- in that directory and reads the version from the numeric prefix, so a
-- rollback filed there would be version 0020 too and undo its own migration on
-- the next deploy. Paste this into the SQL Editor by hand, on purpose, or not
-- at all. Run it as postgres, the owner of the function and the trigger.
--
-- THE PRIOR STATE IS NOT THE SAME ON EVERY PROJECT
--   §1 (live)        Production's state before 0020: the same ensure_rls
--                    trigger, untouched, calling production's own
--                    log-and-continue body again (option 1 of
--                    docs/security/ensure-rls-event-trigger-options.md; prosrc
--                    md5 99be20677b456ea8d3be47bdd44fb369, byte for byte).
--                    CREATE OR REPLACE keeps the oid, owner and ACL, so
--                    EXECUTE stays revoked from PUBLIC, anon and authenticated,
--                    as 0018 §4 left it before 0020 ran. Running the file
--                    unedited does this and nothing else.
--   §2 (commented)   Staging's state before 0020, and any database built from
--                    0001-0019: no trigger and no function. Uncomment and run
--                    it on its own (§1 first is harmless; it is dropped anyway).
--                    ON PRODUCTION THIS REMOVES A PROTECTION production has had
--                    since the trigger was pasted in: that is option 3, a
--                    decision, not a rollback.
--
-- WHAT §1 GIVES BACK
-- A table whose RLS cannot be enabled is created anyway, with RLS off, and a
-- LOG line records it. Use it only if 0020's fail-closed behaviour is blocking
-- something that must ship; the error 0020 raised names the table and the
-- real cause.
--
-- Idempotent: §1 is CREATE OR REPLACE; §2's drops are IF EXISTS. Neither
-- touches any other event trigger.
-- ---------------------------------------------------------------------------


-- ---------------------------------------------------------------------------
-- §1 — back to production's log-and-continue body. The trigger is not touched.
-- Body exactly as production had it (pg_get_functiondef, read-only, 18 Nov 2026).
-- ---------------------------------------------------------------------------

create or replace function public.rls_auto_enable()
returns event_trigger
language plpgsql
security definer
set search_path = pg_catalog
as $function$
DECLARE
  cmd record;
BEGIN
  FOR cmd IN
    SELECT *
    FROM pg_event_trigger_ddl_commands()
    WHERE command_tag IN ('CREATE TABLE', 'CREATE TABLE AS', 'SELECT INTO')
      AND object_type IN ('table','partitioned table')
  LOOP
     IF cmd.schema_name IS NOT NULL AND cmd.schema_name IN ('public') AND cmd.schema_name NOT IN ('pg_catalog','information_schema') AND cmd.schema_name NOT LIKE 'pg_toast%' AND cmd.schema_name NOT LIKE 'pg_temp%' THEN
      BEGIN
        EXECUTE format('alter table if exists %s enable row level security', cmd.object_identity);
        RAISE LOG 'rls_auto_enable: enabled RLS on %', cmd.object_identity;
      EXCEPTION
        WHEN OTHERS THEN
          RAISE LOG 'rls_auto_enable: failed to enable RLS on %', cmd.object_identity;
      END;
     ELSE
        RAISE LOG 'rls_auto_enable: skip % (either system schema or not in enforced list: %.)', cmd.object_identity, cmd.schema_name;
     END IF;
  END LOOP;
END;
$function$;

-- 0020's comment describes the fail-closed body; it would now be false.
comment on function public.rls_auto_enable() is null;


-- ---------------------------------------------------------------------------
-- §2 — staging's prior state: no trigger, no function. NOT FOR PRODUCTION.
-- ---------------------------------------------------------------------------

-- drop event trigger if exists ensure_rls;
-- drop function if exists public.rls_auto_enable();
