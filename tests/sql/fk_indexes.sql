-- ===========================================================================
-- Foreign-key index coverage (migration 0019).
--
-- WHAT IT ASSERTS
--   1. Each of the four foreign keys 0019 indexes has a valid, ready index
--      whose leading column is the referencing column. A partial index counts
--      only if its predicate is exactly `<column> IS NOT NULL`, which is what
--      the RI query's `= $1` implies.
--   2. The query PostgreSQL's RI trigger runs for that key's ON DELETE action,
--      planned GENERICALLY (as the trigger plans it, with $1 unknown), can use
--      that index: with sequential scans priced out, the plan has an Index
--      Cond on the column. This is what proves a partial index is provable
--      from a parameter, not just present.
--   3. The same for the app's own read on broker_credentials.user_id
--      (supabase/functions/broker/index.ts:177-179).
--   4. Schema-wide guard: every foreign key in `public` has a valid index led
--      by its first referencing column, except provider_credentials.user_id,
--      which 0019 leaves unindexed on purpose (see its header). For the
--      composite (child_col, user_id) keys from 0009/0016 this is the index on
--      child_col, which is what their RI lookups use. A new foreign key added
--      without an index fails here.
--
-- Before 0019 assertions 1, 2, 3 and 4 fail; after it they pass. It holds with
-- or without 0016 (single-column or composite parent keys), so it runs against
-- production's 0001-0015 + 0019 as well as staging's 0001-0017 + 0019.
--
-- HOW TO RUN IT
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f tests/sql/fk_indexes.sql
-- or, on local PostgreSQL 16 + Supabase shims, via stdin. It writes nothing:
-- one transaction, only catalog reads and EXPLAIN without ANALYZE, then
-- ROLLBACK. A failure is a raised exception, so ON_ERROR_STOP turns it into a
-- non-zero exit code.
-- ===========================================================================

begin;

-- ---------------------------------------------------------------------------
-- 1. Catalog: the four keys 0019 covers.
-- ---------------------------------------------------------------------------
do $$
declare
  r record;
  v_missing text := '';
begin
  for r in
    select *
    from (values
      ('public.journal_entries'::regclass,      'provider_account_id'::name, 'public.provider_accounts'::regclass),
      ('public.connector_pairings'::regclass,   'claimed_device_id'::name,   'public.connector_devices'::regclass),
      ('public.broker_credentials'::regclass,   'user_id'::name,             'auth.users'::regclass),
      ('public.journal_entry_images'::regclass, 'user_id'::name,             'auth.users'::regclass)
    ) as t (child, col, parent)
  loop
    -- The foreign key itself must still be there, single-column, as 0019 assumed.
    if not exists (
      select 1
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
      where c.contype = 'f' and c.conrelid = r.child and c.confrelid = r.parent
        and cardinality(c.conkey) = 1 and a.attname = r.col
    ) then
      raise exception 'FK INDEX FAIL: no single-column foreign key %.% -> %', r.child, r.col, r.parent;
    end if;

    if not exists (
      select 1
      from pg_index i
      join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
      where i.indrelid = r.child
        and a.attname = r.col
        and i.indisvalid and i.indisready
        and i.indexprs is null
        and (i.indpred is null
             or pg_get_expr(i.indpred, i.indrelid) = format('(%I IS NOT NULL)', r.col))
    ) then
      v_missing := v_missing || format(E'\n  %s.%s', r.child, r.col);
    end if;
  end loop;

  if v_missing <> '' then
    raise exception 'FK INDEX FAIL: no valid index led by the foreign-key column on:%', v_missing
      using hint = 'Apply supabase/migrations/0019_fk_indexes.sql.';
  end if;
end;
$$;


-- ---------------------------------------------------------------------------
-- 2 and 3. The RI trigger's own query shapes, and the app read, planned
-- generically. `enable_seqscan = off` prices a sequential scan out without
-- forbidding it, so a plan without an Index Cond on the column means no
-- usable index exists for that shape. EXPLAIN without ANALYZE: nothing runs.
-- ---------------------------------------------------------------------------
set local plan_cache_mode = force_generic_plan;
set local enable_seqscan = off;
set local enable_bitmapscan = on;

-- The statements ri_triggers.c issues for these actions (ON DELETE SET NULL
-- and ON DELETE CASCADE), plus the token-refresh lookup.
prepare fk_je_set_null (uuid) as
  update only public.journal_entries set provider_account_id = null where $1 = provider_account_id;
prepare fk_pairing_set_null (uuid) as
  update only public.connector_pairings set claimed_device_id = null where $1 = claimed_device_id;
prepare fk_broker_cred_cascade (uuid) as
  delete from only public.broker_credentials where $1 = user_id;
prepare fk_image_cascade (uuid) as
  delete from only public.journal_entry_images where $1 = user_id;
prepare app_broker_cred_by_user (uuid) as
  select connection_id from public.broker_credentials where user_id = $1;

do $$
declare
  r record;
  line text;
  plan text;
  v_failed text := '';
begin
  for r in
    select *
    from (values
      ('fk_je_set_null',          'provider_account_id'),
      ('fk_pairing_set_null',     'claimed_device_id'),
      ('fk_broker_cred_cascade',  'user_id'),
      ('fk_image_cascade',        'user_id'),
      ('app_broker_cred_by_user', 'user_id')
    ) as t (stmt, col)
  loop
    plan := '';
    for line in execute format(
      'explain (costs off) execute %I(%L)', r.stmt, '00000000-0000-4000-8000-000000000000')
    loop
      plan := plan || line || E'\n';
    end loop;

    -- Generic plan: the condition must be on $1, and it must be an index
    -- condition, not a filter over a scan.
    if plan !~ ('(Index|Recheck) Cond: \(' || r.col || ' = \$1\)') then
      v_failed := v_failed || format(E'\n--- %s (needs an index on %s):\n%s', r.stmt, r.col, plan);
    end if;
  end loop;

  if v_failed <> '' then
    raise exception 'FK INDEX FAIL: generic plan cannot use an index for:%', v_failed
      using hint = 'Apply supabase/migrations/0019_fk_indexes.sql.';
  end if;
end;
$$;

deallocate fk_je_set_null;
deallocate fk_pairing_set_null;
deallocate fk_broker_cred_cascade;
deallocate fk_image_cascade;
deallocate app_broker_cred_by_user;


-- ---------------------------------------------------------------------------
-- 4. Schema-wide guard: every public foreign key has a valid index led by its
--    first referencing column, bar the one documented exception.
-- ---------------------------------------------------------------------------
do $$
declare
  v_missing text;
begin
  select string_agg(format('%s.%s (%s)', c.conrelid::regclass, a.attname, c.conname), E'\n  '
                    order by c.conrelid::regclass::text, c.conname)
    into v_missing
  from pg_constraint c
  join pg_namespace n on n.oid = c.connamespace
  join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
  where c.contype = 'f'
    and n.nspname = 'public'
    -- 0019 header: no app query, one row per connection, auth-user delete only.
    and not (c.conrelid = 'public.provider_credentials'::regclass and a.attname = 'user_id')
    and not exists (
      select 1
      from pg_index i
      where i.indrelid = c.conrelid
        and i.indkey[0] = c.conkey[1]
        and i.indisvalid and i.indisready
        and i.indexprs is null
        and (i.indpred is null
             or pg_get_expr(i.indpred, i.indrelid) = format('(%I IS NOT NULL)', a.attname))
    );

  if v_missing is not null then
    raise exception E'FK INDEX FAIL: foreign keys with no index led by their first column:\n  %', v_missing
      using hint = 'Index the referencing column, or document the exception here and in the migration.';
  end if;
end;
$$;

\echo 'fk_indexes: all assertions passed'

rollback;
