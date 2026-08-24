-- ---------------------------------------------------------------------------
-- 0009  Strategy version integrity
-- ---------------------------------------------------------------------------
-- Makes a stored backtest keep pointing at the rules that produced it.
--
-- THE DEFECT
-- Until now the chain from a result back to its rules was broken in three places
-- at once, and each one on its own would have been enough:
--
--   * strategy_versions recorded a version label, a change summary and two metric
--     snapshots. It did not record the strategy definition. There was nothing in
--     the database that said what "v1.0" meant.
--   * strategies was UPDATEd in place on every save, so the only copy of any
--     definition was the current one.
--   * backtests.strategy_version was unconstrained text defaulting to 'v1.0' —
--     not a foreign key to anything, so nothing joined a run to a version row even
--     in principle.
--
-- Together: edit a strategy, and every backtest already run against it silently
-- re-attributes itself to whatever the conditions are now. The comparison view
-- lines two runs up side by side and labels each with the rules it did not use.
-- The detail page tells the trader "definitions are versioned, never overwritten"
-- while the definition is being overwritten.
--
-- That inverts the product's whole reason to exist. A backtest is a claim about
-- the past that has to survive being checked later, and this one could not.
--
-- WHAT THIS MIGRATION DOES
--   1. Stores the definition on every version row, going forward and backwards.
--   2. Adds a real foreign key from a backtest to the version row it ran.
--   3. Makes the two writes that produce a version atomic, via an RPC.
--   4. Closes a cross-tenant write hole that let one user insert version rows into
--      another user's strategy.
--
-- Reversible: see supabase/rollback/0009_rollback.sql.

-- ---------------------------------------------------------------------------
-- 1. The definition snapshot
-- ---------------------------------------------------------------------------
-- jsonb rather than a column per field, matching the reasoning in 0001 for
-- strategies.entry_conditions and in 0007 for diagnostics: the shape belongs to
-- the strategy schema, which is about to gain typed operands and nested condition
-- groups. A column per field would mean a migration every time the builder learns
-- a new rule type, and this table is only ever read whole, by primary key.
--
-- The snapshot deliberately includes more than the rules. instruments, timeframe
-- and sessions all change what a backtest measures, so a version that changed the
-- timeframe and nothing else is still a different thing to have tested. name and
-- description are in there because the AI summary quotes them back and a result
-- that cites a name the strategy no longer has is confusing in a way that costs
-- trust for no reason.

alter table public.strategy_versions
  add column if not exists definition jsonb,
  -- Whether the snapshot is the real thing or the best reconstruction available.
  --
  -- Every row that existed before this migration is 'reconstructed': the true
  -- definition was destroyed by the in-place UPDATE that this migration exists to
  -- stop, so the backfill below copies the strategy's *current* definition into
  -- every one of its historical versions. For any strategy edited more than once
  -- that is wrong, and there is no way to make it right — the data is gone.
  --
  -- Recording that it is a guess is the whole point of the column. The UI already
  -- has the vocabulary for this: RunProvenance says so plainly when a run predates
  -- the provenance feature rather than rendering a blank panel. Same treatment
  -- here, because a reconstruction presented as a snapshot is worse than an
  -- absence — the trader would have no reason to doubt it.
  add column if not exists definition_source text not null default 'snapshot';

alter table public.strategy_versions
  drop constraint if exists strategy_versions_definition_source_check;
alter table public.strategy_versions
  add constraint strategy_versions_definition_source_check
  check (definition_source in ('snapshot', 'reconstructed'));

-- Backfill, then tighten to NOT NULL. Done in this order because the column has no
-- default: a default would be a lie in exactly the way described above, and there
-- is no honest value for "the rules, unknown".
update public.strategy_versions v
set definition = jsonb_build_object(
      'name', s.name,
      'description', s.description,
      'market', s.market,
      'instruments', to_jsonb(s.instruments),
      'timeframe', s.timeframe,
      'sessions', to_jsonb(s.sessions),
      'entryConditions', s.entry_conditions,
      'exitConditions', s.exit_conditions,
      'actions', s.actions,
      'risk', s.risk
    ),
    definition_source = 'reconstructed'
from public.strategies s
where s.id = v.strategy_id
  and v.definition is null;

alter table public.strategy_versions
  alter column definition set not null;

-- ---------------------------------------------------------------------------
-- 2. The foreign key from a run to its rules
-- ---------------------------------------------------------------------------
-- on delete set null, not cascade and not restrict.
--
--   * cascade would delete the backtest when its version row went, which destroys
--     the result to protect a reference to it. Backwards.
--   * restrict would block deleting a strategy: strategies cascades to both
--     strategy_versions and backtests, and the order those two cascades fire in is
--     not something to depend on.
--
-- set null degrades to exactly what exists today — the text label, still there,
-- still readable — so the worst case is the state the product was already in.
--
-- The text column stays. Rows written before this migration cannot be resolved to
-- a version id with any confidence (see the backfill note below), and dropping the
-- label would delete the only thing they do know.

alter table public.backtests
  add column if not exists strategy_version_id uuid
    references public.strategy_versions (id) on delete set null;

-- Match old runs to version rows on (strategy_id, version), which is unique.
--
-- This is a safe join and a weak one at the same time. Safe, because the unique
-- constraint means it cannot match two rows. Weak, because the version row it
-- finds now carries a 'reconstructed' definition, so pointing at it does not
-- recover the rules — it recovers the honest statement that the rules are not
-- known. That is still worth doing: it is what lets the UI distinguish "this run
-- predates version snapshots" from "this run's version row is missing entirely".
--
-- The label is stored without a leading "v" (the UI adds it when rendering), while
-- the 0001 column default is 'v1.0'. Both forms are compared so a row that took
-- the default still matches.
update public.backtests b
set strategy_version_id = v.id
from public.strategy_versions v
where v.strategy_id = b.strategy_id
  and v.version = ltrim(b.strategy_version, 'v')
  and b.strategy_version_id is null;

create index if not exists backtests_strategy_version_id_idx
  on public.backtests (strategy_version_id);

-- ---------------------------------------------------------------------------
-- 3. Close the cross-tenant write hole
-- ---------------------------------------------------------------------------
-- Every RLS policy in 0001 is `auth.uid() = user_id`, which validates the row's
-- own user_id and says nothing about whether its *parent* belongs to the caller.
-- So a signed-in user could insert a strategy_versions row carrying their own
-- user_id and someone else's strategy_id.
--
-- Reading it back is impossible — the SELECT policy filters on user_id — which is
-- why this is a write problem rather than a leak. It is still worth closing, and
-- the sharpest reason is availability rather than integrity: strategy_versions is
-- UNIQUE on (strategy_id, version), so an attacker who knows a strategy id can
-- pre-insert the labels that strategy is about to use and every save the owner
-- attempts fails on a unique violation. The owner sees a broken product and no
-- explanation, and nothing in their own data looks wrong.
--
-- Fixed declaratively with composite foreign keys rather than a policy rewrite or
-- a trigger. A composite FK to (id, user_id) makes "the parent is mine" a
-- structural property the database checks on every write, with no predicate to
-- keep in step across future migrations. The extra unique constraints it needs are
-- redundant on their own — id is already the primary key — and cost one index each.

/*
 * First, refuse to proceed if the hole was already used.
 *
 * The composite FKs below are added without `not valid`, so Postgres validates
 * every existing row as it adds them. If a row already pairs one user's user_id
 * with another user's parent — exactly what the hole allowed — the ALTER aborts
 * with a bare "violates foreign key constraint" naming a constraint that did not
 * exist a moment ago, halfway through a migration, with no clue about which rows or
 * why. This block turns that into a sentence and a count.
 *
 * It raises rather than repairing. Deleting the rows would be the convenient move
 * and it is the wrong one: a mismatch here is either evidence of an injection
 * attempt or a bug in this app's own writes, and both are things to look at before
 * they are erased. The operator can inspect with the same predicates and decide.
 */
do $$
declare
  v_versions int;
  v_backtests int;
  v_trades int;
begin
  select count(*) into v_versions
  from public.strategy_versions v
  join public.strategies s on s.id = v.strategy_id
  where s.user_id <> v.user_id;

  select count(*) into v_backtests
  from public.backtests b
  join public.strategies s on s.id = b.strategy_id
  where s.user_id <> b.user_id;

  select count(*) into v_trades
  from public.backtest_trades t
  join public.backtests b on b.id = t.backtest_id
  where b.user_id <> t.user_id;

  if v_versions + v_backtests + v_trades > 0 then
    raise exception
      'Cannot add ownership constraints: % strategy_versions, % backtests and % '
      'backtest_trades rows have a user_id that disagrees with their parent''s. '
      'These could not have been written by the owner through the UI. Inspect them '
      'before deciding what to do — do not delete them blindly.',
      v_versions, v_backtests, v_trades;
  end if;
end;
$$;

alter table public.strategies
  drop constraint if exists strategies_id_user_id_key;
alter table public.strategies
  add constraint strategies_id_user_id_key unique (id, user_id);

alter table public.backtests
  drop constraint if exists backtests_id_user_id_key;
alter table public.backtests
  add constraint backtests_id_user_id_key unique (id, user_id);

-- strategy_versions -> strategies. Replaces the single-column FK from 0001, which
-- this one subsumes: it still enforces that strategy_id exists, and now also that
-- it is the caller's.
alter table public.strategy_versions
  drop constraint if exists strategy_versions_strategy_id_user_id_fkey;
alter table public.strategy_versions
  add constraint strategy_versions_strategy_id_user_id_fkey
  foreign key (strategy_id, user_id)
  references public.strategies (id, user_id) on delete cascade;

alter table public.backtests
  drop constraint if exists backtests_strategy_id_user_id_fkey;
alter table public.backtests
  add constraint backtests_strategy_id_user_id_fkey
  foreign key (strategy_id, user_id)
  references public.strategies (id, user_id) on delete cascade;

alter table public.backtest_trades
  drop constraint if exists backtest_trades_backtest_id_user_id_fkey;
alter table public.backtest_trades
  add constraint backtest_trades_backtest_id_user_id_fkey
  foreign key (backtest_id, user_id)
  references public.backtests (id, user_id) on delete cascade;

-- The old single-column FKs are now redundant. Dropped so a reader is not left
-- wondering which of two constraints is the one that matters, and so the composite
-- one is unambiguously responsible for the cascade.
alter table public.strategy_versions drop constraint if exists strategy_versions_strategy_id_fkey;
alter table public.backtests drop constraint if exists backtests_strategy_id_fkey;
alter table public.backtest_trades drop constraint if exists backtest_trades_backtest_id_fkey;

-- 0001 states the rule that every RLS predicate needs its column indexed or the
-- query degrades to a sequential scan, then does not apply it here.
-- strategy_versions is the one table whose user_id was never indexed, and it is
-- read on every strategy detail page.
create index if not exists strategy_versions_user_id_idx
  on public.strategy_versions (user_id);

-- ---------------------------------------------------------------------------
-- 4. Make saving a version atomic
-- ---------------------------------------------------------------------------
-- Saving a version is two writes: bump the strategy, append the history row. The
-- client did them as two statements and the comment in strategyService.ts explains
-- why it chose that order — of the two ways to be non-atomic it was the recoverable
-- one, because a failed second write left a strategy whose next save simply bumped
-- past the gap.
--
-- Adding the definition snapshot removes that consolation. Now a failed second
-- write leaves a strategy sitting at v1.1 with no row anywhere recording what v1.1
-- is, and a backtest run in that state points at nothing. The failure mode is the
-- exact corruption this migration exists to prevent, so the two writes have to
-- stop being separable.
--
-- SECURITY INVOKER (the default, stated for the avoidance of doubt): every
-- statement inside runs as the caller, so the RLS policies on both tables apply
-- unchanged and this function grants no reach that a direct UPDATE would not. It
-- buys atomicity and nothing else, which is the whole intent — a SECURITY DEFINER
-- function here would have to re-implement the ownership checks the policies
-- already make, and that is a second place to get them wrong.
--
-- search_path is pinned empty and every name fully qualified, so a caller cannot
-- shadow a table or function this body resolves.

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

comment on function public.save_strategy_version(uuid, jsonb, text) is
  'Bumps a strategy and appends its version row with a definition snapshot, in one '
  'transaction. Runs as the caller, so RLS applies to both writes.';

-- CREATE FUNCTION grants EXECUTE to PUBLIC by default, which would let `anon` call
-- this. Harmless in effect — RLS makes every strategy invisible to an anonymous
-- caller, so it could only ever raise 'Strategy not found' — but a default-open
-- grant that happens to be saved by a policy elsewhere is not something anyone
-- should have to reason about. Revoked first so the grant below is the whole truth
-- about who can call it.
revoke execute on function public.save_strategy_version(uuid, jsonb, text) from public;
grant execute on function public.save_strategy_version(uuid, jsonb, text) to authenticated;
