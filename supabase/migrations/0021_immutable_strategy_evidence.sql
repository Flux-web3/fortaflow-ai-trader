-- ===========================================================================
-- 0021 — Immutable strategy versions and saved backtest evidence (FFB-090, R-60)
-- ===========================================================================
--
-- THE PROBLEM
-- 0001 gave strategy_versions, backtests and backtest_trades one `own rows` policy
-- each, FOR ALL. RLS answers "whose row is this?", not "may this row still change?".
-- So the Data API let a signed-in trader, with their own publishable key and session:
--
--   * rewrite a past version's `definition`, so a backtest's "rules it ran" silently
--     became rules it never ran (the corruption 0009 exists to stop, reopened from the
--     side 0009 did not guard);
--   * delete a version row, which nulls every backtest's link to it (0009 §2 SET NULL);
--   * UPDATE a finished run's metrics, equity curve or AI summary;
--   * INSERT, UPDATE or DELETE individual trades of a finished run, so the trade list,
--     the DNA profile and the stored metrics stop agreeing;
--   * INSERT a run already marked `complete`, with no trades and no version.
--
-- Each of those affects only the caller's own data — the composite keys from 0009 and
-- 0016 already stop cross-tenant writes — but the product's claim is that a saved
-- result is evidence, and evidence its owner can edit after the fact is not evidence.
--
-- WHAT THIS MIGRATION ENFORCES (the database is the authority, whatever the client)
--
--   strategy_versions  append-only. API roles keep SELECT and INSERT; UPDATE and
--                      DELETE are revoked. A trigger refuses UPDATE for every role,
--                      service_role and the owner included. Rows still go away with
--                      their strategy or user (FK cascade runs as the table owner and
--                      is not a privileged statement of the caller).
--
--   backtests          lifecycle:  INSERT as `running`  ->  `complete` | `failed`.
--                      API roles may UPDATE only the `status` column (column grant),
--                      and only running -> complete | failed (trigger). A run that is
--                      `complete` or `failed` is FINALIZED: no role may change any
--                      column, with one exception — the FK action that nulls
--                      strategy_version_id when its version row is deleted with the
--                      strategy (0009 §2), which is detected, not trusted.
--                      A new run from an API role must name its exact version row,
--                      and that row must belong to the same strategy and carry the
--                      same label as `strategy_version`.
--                      DELETE stays with the owner: removing a whole run (and, by
--                      cascade, its trades and stress tests) is the trader's explicit
--                      retention choice. Removing *part* of a run is not offered.
--
--   backtest_trades    written once, while their run is `running`. API roles keep
--                      SELECT and INSERT; UPDATE and DELETE are revoked. A trigger
--                      refuses UPDATE for every role, and refuses INSERT into a run
--                      that is finalized, for every role. Trades go away only with
--                      their run (cascade).
--
-- LIFECYCLE, as FFB-090 names it, mapped onto the existing `backtest_status` enum:
--   draft      — not a stored state: nothing is written until data and computation
--                succeed (backtestService.run, "Data and computation come before the
--                first write").
--   running    — `running`. Trades may be added; only `status` may change.
--   finalized  — `complete`. Immutable.
--   failed     — `failed`. Immutable.
--   deleted    — the row is gone: the owner deleted the run, the strategy, or the user.
--   (`queued`, from 0001, is never written by the app; an API-role INSERT of it is
--    refused, and a row already in it is treated like `running`.)
--
-- WHAT THIS DOES NOT DO (stated so nobody reads more into it)
--   * The backtest engine runs in the browser. The database cannot know that the
--     metrics a client inserts are the ones the engine computed; it can only stop them
--     changing afterwards. A trader can still fabricate a run of their own, visible only
--     to themselves. Server-side computation is a separate item, not this one.
--   * service_role and the database owner are trusted operators, as they are for RLS.
--     They are held to the immutability triggers (finalized runs, versions, trades),
--     but not to the INSERT lifecycle rules, so fixtures and operator repairs can seed
--     rows in any state.
--   * strategies create/duplicate still write the strategy and its first version in two
--     client statements. Atomic creation needs an RPC and an app change; tracked
--     separately (FFB-090 follow-up). Append-only history does not depend on it.
--   * stress_tests is not written by the app (stress results are derived on read) and
--     is unchanged here.
--
-- COMPATIBILITY
-- No current app path is affected: backtestService.run inserts `running` with the
-- version id it resolved, inserts trades, then updates `status` only; strategyService
-- only INSERTs versions (directly, or via save_strategy_version, which is SECURITY
-- INVOKER and inserts). Nothing in src/ or supabase/functions/ updates or deletes a
-- version or a trade, or updates a backtest column other than status (inventory in
-- docs/security/ffb-090-evidence-immutability.md).
--
-- Idempotent: every object is created with `create or replace` / `drop ... if exists`,
-- and grants/revokes are absolute. Safe to re-run.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 0. Preconditions
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regclass('public.strategy_versions') is null
     or to_regclass('public.backtests') is null
     or to_regclass('public.backtest_trades') is null then
    raise exception '0021: strategy_versions, backtests and backtest_trades must exist (0001).';
  end if;
  if not exists (
    select 1 from pg_constraint
    where conname = 'backtests_strategy_version_id_user_id_fkey'
      and conrelid = 'public.backtests'::regclass
  ) then
    raise exception '0021: the composite version key from 0016 is missing; apply 0016 first.';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 1. strategy_versions: append-only
-- ---------------------------------------------------------------------------
create or replace function public.strategy_versions_immutable()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  raise exception 'strategy version % is immutable: versions are append-only', old.id
    using errcode = '55000',
          hint = 'Save a new version instead (save_strategy_version).';
end;
$$;

drop trigger if exists strategy_versions_immutable on public.strategy_versions;
create trigger strategy_versions_immutable
  before update on public.strategy_versions
  for each row execute function public.strategy_versions_immutable();

revoke update, delete, truncate on public.strategy_versions from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. backtests: lifecycle and finalized immutability
-- ---------------------------------------------------------------------------
create or replace function public.backtests_lifecycle()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_api_role boolean := current_user in ('anon', 'authenticated');
  v_version  record;
begin
  if tg_op = 'INSERT' then
    if not v_api_role then
      return new;
    end if;
    if new.status is distinct from 'running'::public.backtest_status then
      raise exception 'a backtest is created as running, not %', new.status
        using errcode = '55000',
              hint = 'Insert the run as running, add its trades, then set status complete or failed.';
    end if;
    if new.strategy_version_id is null then
      raise exception 'a new backtest must name the exact strategy version it ran'
        using errcode = '23502';
    end if;
    -- Must be the version row of THIS strategy with THIS label. The composite FK
    -- already proves the row is the caller's; this proves it is the right one.
    select v.strategy_id, v.version into v_version
    from public.strategy_versions v
    where v.id = new.strategy_version_id;
    if found and (v_version.strategy_id <> new.strategy_id
                  or pg_catalog.ltrim(v_version.version, 'v')
                     <> pg_catalog.ltrim(new.strategy_version, 'v')) then
      raise exception 'backtest version % does not match strategy % at version %',
        new.strategy_version_id, new.strategy_id, new.strategy_version
        using errcode = '23514';
    end if;
    -- Not found: left to the composite FK, which reports 23503 for a missing or
    -- another tenant's version row.
    return new;
  end if;

  -- UPDATE.
  -- The one change any role may make to any run: the FK action nulling the version
  -- link when that version row is deleted with its strategy (0009 §2). Recognised by
  -- what it changes, nothing else, and by running inside the RI trigger.
  if pg_catalog.pg_trigger_depth() > 1
     and new.strategy_version_id is null
     and old.strategy_version_id is not null
     and (pg_catalog.to_jsonb(new) - 'strategy_version_id')
         = (pg_catalog.to_jsonb(old) - 'strategy_version_id') then
    return new;
  end if;

  if old.status in ('complete', 'failed') then
    raise exception 'backtest % is finalized (%) and cannot be changed', old.id, old.status
      using errcode = '55000',
            hint = 'A finished run is evidence. Run the strategy again for a new result.';
  end if;

  -- running (or legacy queued). Operators may repair; API roles may only finish it.
  if not v_api_role then
    return new;
  end if;
  if (pg_catalog.to_jsonb(new) - 'status') <> (pg_catalog.to_jsonb(old) - 'status') then
    raise exception 'only the status of a running backtest may change'
      using errcode = '55000';
  end if;
  if new.status is distinct from old.status
     and new.status not in ('complete', 'failed') then
    raise exception 'a running backtest can only become complete or failed, not %', new.status
      using errcode = '55000';
  end if;
  return new;
end;
$$;

drop trigger if exists backtests_lifecycle on public.backtests;
create trigger backtests_lifecycle
  before insert or update on public.backtests
  for each row execute function public.backtests_lifecycle();

-- Column-level: API roles may UPDATE `status` and nothing else.
revoke update, truncate on public.backtests from anon, authenticated;
grant update (status) on public.backtests to authenticated;

-- ---------------------------------------------------------------------------
-- 3. backtest_trades: written once, while the run is running
-- ---------------------------------------------------------------------------
create or replace function public.backtest_trades_immutable()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_status public.backtest_status;
begin
  if tg_op = 'UPDATE' then
    raise exception 'backtest trade % is immutable', old.id
      using errcode = '55000';
  end if;

  -- INSERT. The parent is read under the caller's own RLS. A parent the caller cannot
  -- see (another tenant's, or none) is left to the composite FK, which refuses it with
  -- 23503 — the error the ownership suite asserts.
  select b.status into v_status from public.backtests b where b.id = new.backtest_id;
  if found and v_status in ('complete', 'failed') then
    raise exception 'backtest % is finalized (%); its trades cannot be added to', new.backtest_id, v_status
      using errcode = '55000';
  end if;
  return new;
end;
$$;

drop trigger if exists backtest_trades_immutable on public.backtest_trades;
create trigger backtest_trades_immutable
  before insert or update on public.backtest_trades
  for each row execute function public.backtest_trades_immutable();

revoke update, delete, truncate on public.backtest_trades from anon, authenticated;

-- ---------------------------------------------------------------------------
-- 4. Trigger functions are not callable over the Data API (0017 convention)
-- ---------------------------------------------------------------------------
revoke execute on function public.strategy_versions_immutable() from public, anon, authenticated;
revoke execute on function public.backtests_lifecycle()         from public, anon, authenticated;
revoke execute on function public.backtest_trades_immutable()   from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 5. Self-check: the privileges this migration promises are the ones in effect
-- ---------------------------------------------------------------------------
do $$
declare
  v_bad text;
begin
  select string_agg(format('%s %s %s', r.rolname, t.relname, p.privilege), ', ')
  into v_bad
  from (values ('anon'), ('authenticated')) r(rolname)
  cross join (values ('strategy_versions', 'UPDATE'), ('strategy_versions', 'DELETE'),
                     ('backtest_trades', 'UPDATE'),   ('backtest_trades', 'DELETE'))
             p(relname, privilege)
  join pg_class t on t.relname = p.relname and t.relnamespace = 'public'::regnamespace
  where has_table_privilege(r.rolname, t.oid, p.privilege);
  if v_bad is not null then
    raise exception '0021 self-check: privilege still granted: %', v_bad;
  end if;

  if has_column_privilege('authenticated', 'public.backtests', 'metrics', 'UPDATE')
     or has_column_privilege('authenticated', 'public.backtests', 'strategy_version_id', 'UPDATE')
     or not has_column_privilege('authenticated', 'public.backtests', 'status', 'UPDATE')
     or not has_table_privilege('authenticated', 'public.backtests', 'DELETE')
     or not has_table_privilege('authenticated', 'public.strategy_versions', 'INSERT')
     or not has_table_privilege('authenticated', 'public.backtest_trades', 'INSERT') then
    raise exception '0021 self-check: backtests/versions/trades grants are not as intended';
  end if;

  if (select count(*) from pg_trigger
      where tgname in ('strategy_versions_immutable', 'backtests_lifecycle', 'backtest_trades_immutable')
        and not tgisinternal and tgenabled = 'O') <> 3 then
    raise exception '0021 self-check: the three evidence triggers are not all present and enabled';
  end if;
end;
$$;
