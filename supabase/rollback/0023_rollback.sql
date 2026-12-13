-- Rollback for 0023 (strategy version lineage). STAGING OR LOCAL ONLY; never production
-- without a separate owner decision.
--
-- Removes the write guards, create_strategy, the 0023 save signature and the definition
-- helper, restores 0009's save_strategy_version(uuid, jsonb, text) body exactly (its
-- grants from 0017 are untouched by CREATE OR REPLACE), and drops the lineage columns:
-- parent_version_id, lineage, request_id, request_operation, request_md5 and
-- definition_md5, the label-rule constraints and function, and puts the 0001 'v1.0'
-- column defaults back. Every version row, its
-- definition and every confirmation and backtest stay; the recorded ancestry and
-- idempotency keys of saves made after 0023 are lost. Then the 0023 ledger row is
-- removed where a Supabase ledger exists. tests/sql/lineage_rollback_parity.sql proves
-- the catalog returns exactly to its pre-0023 state.
--
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 --single-transaction -f supabase/rollback/0023_rollback.sql
-- No BEGIN/COMMIT here, so the parity test can run it inside its own transaction.

drop trigger if exists strategies_version_write_guard on public.strategies;
drop trigger if exists strategy_versions_write_guard on public.strategy_versions;
drop function if exists public.version_write_guard();
drop function if exists public.create_strategy(jsonb, text, jsonb, uuid);
drop function if exists public.save_strategy_version(uuid, jsonb, text, uuid, uuid, jsonb);
drop function if exists public.strategy_definition_of(public.strategies);

-- 0009's save_strategy_version, verbatim.
create or replace function public.save_strategy_version(
  p_strategy_id uuid,
  -- Column-keyed, exactly as the client's toStrategyPatch builds it. Absent keys
  -- are left alone, which is what makes a partial save partial.
  p_patch jsonb,
  p_change_summary text
)
returns public.strategies
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_current   public.strategies;
  v_as_json   jsonb;
  v_patch     jsonb := coalesce(p_patch, '{}'::jsonb);
  v_unknown   text;
  v_merged    jsonb;
  v_next      public.strategies;
  v_version   text;
  /*
   * Every column this function carries forward, and the whole list of them.
   *
   * Not decoration — it is checked against the patch below, so a column added to
   * strategies by a later migration and forgotten in the UPDATE further down
   * announces itself the first time a save tries to change it, instead of being
   * silently dropped. jsonb_populate_record ignores keys it does not recognise
   * without complaint, and a save that reports success while discarding the one
   * field the trader edited is the worst failure this function could have.
   *
   * id, user_id and created_at are deliberately absent: identity and audit fields
   * are not editable. version is absent because this function computes it.
   */
  v_assignable text[] := array[
    'name', 'description', 'market', 'instruments', 'timeframe', 'sessions',
    'status', 'tags', 'entry_conditions', 'exit_conditions', 'actions', 'risk', 'stats'
  ];
begin
  /*
   * `for update` locks the strategy row for the rest of the transaction.
   *
   * Without it two concurrent saves both read version 1.1, both compute 1.2, and
   * the second fails on strategy_versions_strategy_id_version_key — a unique
   * violation on a table the trader has never heard of, in response to pressing
   * Save twice. The lock makes the second save read 1.2 and produce 1.3, which is
   * what someone editing a strategy in two tabs would expect.
   */
  select * into v_current
  from public.strategies
  where id = p_strategy_id
  for update;

  -- Not found and not-yours are the same answer here, because RLS makes another
  -- user's strategy invisible rather than forbidden. Saying "not found" is both
  -- accurate from the caller's position and the response that reveals least.
  if not found then
    raise exception 'Strategy not found';
  end if;

  -- The row's own jsonb keys are exactly its column names, so this needs no
  -- catalog lookup. Two failure modes caught at once: a camelCase key (the client
  -- maps to snake_case in toStrategyPatch, and a caller that forgets would
  -- otherwise get a version bump with no change) and a key naming a real column
  -- this function does not carry forward.
  v_as_json := to_jsonb(v_current);
  select string_agg(k, ', ' order by k) into v_unknown
  from jsonb_object_keys(v_patch) as k
  where not (v_as_json ? k) or not (k = any (v_assignable));

  if v_unknown is not null then
    raise exception
      'save_strategy_version cannot apply these keys: %. Patch keys must be column '
      'names of strategies, excluding id, user_id, created_at, updated_at and version.',
      v_unknown;
  end if;

  -- Minor-only bumps. This is now the only implementation — the client-side
  -- bumpVersion it replaced was deleted rather than left in place, because two
  -- functions disagreeing about what follows 1.9 would collide on
  -- unique (strategy_id, version) and surface as an error about something else.
  v_version := split_part(v_current.version, '.', 1) || '.' ||
               (coalesce(nullif(split_part(v_current.version, '.', 2), ''), '0')::int + 1)::text;

  -- Merge patch over current, then round-trip through the row type so every value
  -- is validated by its own column's input function before anything is written.
  -- An unknown timeframe or a malformed session array fails here rather than
  -- reaching the table.
  v_merged := v_as_json || v_patch;
  v_next := jsonb_populate_record(null::public.strategies, v_merged);

  update public.strategies set
    name             = v_next.name,
    description      = v_next.description,
    market           = v_next.market,
    instruments      = v_next.instruments,
    timeframe        = v_next.timeframe,
    sessions         = v_next.sessions,
    status           = v_next.status,
    tags             = v_next.tags,
    entry_conditions = v_next.entry_conditions,
    exit_conditions  = v_next.exit_conditions,
    actions          = v_next.actions,
    risk             = v_next.risk,
    stats            = v_next.stats,
    version          = v_version
    -- updated_at is left out: the strategies_touch trigger from 0001 owns it.
  where id = p_strategy_id
  returning * into v_next;

  -- The snapshot is taken from the row as written, not from the patch. Anything a
  -- trigger or a column default changed on the way in is therefore inside the
  -- snapshot, which is the only version of events a later backtest can be
  -- compared against.
  insert into public.strategy_versions (
    strategy_id, user_id, version, change_summary, definition, definition_source
  )
  values (
    p_strategy_id,
    v_next.user_id,
    v_version,
    coalesce(p_change_summary, ''),
    jsonb_build_object(
      'name', v_next.name,
      'description', v_next.description,
      'market', v_next.market,
      'instruments', to_jsonb(v_next.instruments),
      'timeframe', v_next.timeframe,
      'sessions', to_jsonb(v_next.sessions),
      'entryConditions', v_next.entry_conditions,
      'exitConditions', v_next.exit_conditions,
      'actions', v_next.actions,
      'risk', v_next.risk
    ),
    'snapshot'
  );

  return v_next;
end;
$$;

drop index if exists public.strategy_versions_parent_version_id_idx;
-- The label rule (G9): constraints first, then the function they call; defaults back to
-- 0001's 'v1.0'.
alter table public.strategy_versions drop constraint if exists strategy_versions_version_canonical;
alter table public.strategies drop constraint if exists strategies_version_label;
drop function if exists public.strategy_version_label(text);
alter table public.strategies alter column version set default 'v1.0';
alter table public.backtests alter column strategy_version set default 'v1.0';
alter table public.strategy_versions drop constraint if exists strategy_versions_request_shape;
alter table public.strategy_versions drop constraint if exists strategy_versions_lineage_shape;
alter table public.strategy_versions drop constraint if exists strategy_versions_parent_same_strategy_fkey;
alter table public.strategy_versions drop constraint if exists strategy_versions_user_request_key;
alter table public.strategy_versions drop constraint if exists strategy_versions_id_strategy_id_key;
alter table public.strategy_versions
  drop column if exists definition_md5,
  drop column if exists request_md5,
  drop column if exists request_operation,
  drop column if exists request_id,
  drop column if exists lineage,
  drop column if exists parent_version_id;

do $$
begin
  if pg_catalog.to_regclass('supabase_migrations.schema_migrations') is not null then
    delete from supabase_migrations.schema_migrations where version = '0023';
  end if;
end;
$$;
