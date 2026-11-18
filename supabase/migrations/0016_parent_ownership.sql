-- ===========================================================================
-- 0016 — a child row's parent must belong to the same user.
--
-- Run after 0015. Finishes the job 0009 §3 started: 0009 made three parent
-- links ownership-checked (strategy_versions, backtests and backtest_trades);
-- seven more were left checking existence only. This makes every user-owned
-- child in the core schema reference its parent by (id, user_id).
--
-- THE DEFECT
-- Every RLS policy here is `auth.uid() = user_id`. That validates the row's own
-- user_id and says nothing about its parent. These seven foreign keys referenced
-- the parent by id alone:
--
--   journal_entries.strategy_id          -> strategies         on delete set null
--   alerts.strategy_id                   -> strategies         on delete set null
--   backtests.strategy_version_id        -> strategy_versions  on delete set null
--   stress_tests.backtest_id             -> backtests          on delete cascade
--   trade_adherence.entry_id             -> journal_entries    on delete cascade
--   adherence_violations.entry_id        -> journal_entries    on delete cascade
--   journal_entry_images.entry_id        -> journal_entries    on delete cascade
--
-- So a signed-in trader, with the publishable key and no Edge Function involved,
-- could insert a row of their OWN that points at ANOTHER trader's strategy,
-- version, backtest or journal entry — or UPDATE one of their rows to point
-- there. Demonstrated on local PostgreSQL 16 with the Supabase shims for all
-- seven (tests/sql/parent_ownership.sql fails on 0015 for exactly this reason).
--
-- WHAT IT WAS, AND WAS NOT
-- Not a read leak: the parent stays invisible, because its own SELECT policy
-- filters on its own user_id, and the PostgREST embeds the app uses
-- (`strategies (name)`, `journal_entry_images (...)`) are filtered by the
-- embedded table's RLS too. What it did allow:
--
--   * integrity / provenance — a row that claims to be derived from a parent
--     it has no relationship with. journal_entry_images and the adherence tables
--     hang off an entry; a backtest's strategy_version_id is its
--     reproducibility anchor (0009 §2). None of those claims should be
--     assertable about someone else's data.
--   * cascade reach — a CASCADE child planted under another tenant's parent is
--     deleted when THAT tenant deletes their parent. The attacker only loses
--     their own row, but the victim's ordinary delete is now doing work in
--     the attacker's tenancy.
--   * an id-existence oracle — the FK error (23503) differs from success, so a
--     caller could probe whether a given uuid is someone's strategy or entry.
--     Random v4 uuids make this weak, but it is still an answer the database
--     should not give.
--
-- No application path needs a cross-tenant link. Every writer resolves the
-- parent through the caller's own RLS-scoped read (strategy pickers list
-- strategyService.list(); backtestService.run reads strategy_versions under
-- RLS; journalImageService.attach takes the caller's own entry), and
-- stress_tests / trade_adherence / adherence_violations are not written by the
-- app at all yet (index.ts and adherenceService.ts derive them). Starter
-- strategies from seedService are inserted as the user's own rows, not shared.
--
-- THE FIX — the same declarative one 0009 chose, for the same reasons
-- A composite foreign key (child_col, user_id) -> parent (id, user_id). "The
-- parent is mine" becomes a structural property checked on every INSERT and
-- every UPDATE of either column, with no policy predicate to keep in step and
-- no trigger. It subsumes the single-column key — the parent must still exist —
-- so the old one is dropped. It needs a UNIQUE (id, user_id) on each parent:
-- strategies and backtests have one since 0009; strategy_versions and
-- journal_entries gain one here. Each is redundant with the primary key on its
-- own and costs one index.
--
-- Delete semantics are preserved exactly:
--
--   CASCADE stays CASCADE.
--
--   SET NULL becomes SET NULL (<the reference column>). Plain `on delete set
--   null` on a composite key nulls EVERY referencing column, including user_id,
--   which is NOT NULL — so deleting a strategy would fail outright instead of
--   detaching the trader's journal entries and alerts. The column-list form
--   nulls only the reference and leaves user_id alone. That syntax exists from
--   PostgreSQL 15. config.toml pins `major_version = 17` and says it must match
--   the remote; §0 checks the server anyway and refuses with a sentence rather
--   than a syntax error halfway through.
--
--   ON UPDATE stays NO ACTION. One consequence is new and intended: a parent's
--   user_id can no longer change while children reference it, and a child's
--   user_id can no longer move away from its parent's. RLS `with check` already
--   stopped a trader doing either; this stops the service role doing it by
--   accident too.
--
-- Null references are still allowed (MATCH SIMPLE: a composite key with any
-- null column is not checked), so a journal entry or alert with no strategy,
-- and a pre-0009 backtest with no resolvable version, are unaffected.
--
-- No new child-side index is needed. Each referencing column already leads an
-- index (0001 §12, 0009 §2, 0015 §5, trade_adherence's primary key), and the
-- ON DELETE action looks children up by that column first.
--
-- EXISTING DATA: CHECKED, NEVER REPAIRED
-- §1 counts rows that already point across tenants, or at a parent that does
-- not exist, and RAISES if there are any — before anything is altered. It does
-- not delete, re-own or null anything. A mismatch is either an injection
-- attempt or a bug in this app's writes, and both need looking at before
-- the evidence is erased. Run supabase/checks/0016_parent_ownership_precheck.sql
-- (read-only, counts only) ahead of time to know whether this will apply.
--
-- Constraints are added WITHOUT `not valid`, so ADD CONSTRAINT itself validates
-- every existing row and is a second, independent refusal if §1 were ever
-- bypassed. `not valid` + VALIDATE is the usual way to shorten locks on a big
-- table, but it only helps when the two run in separate transactions; in one
-- migration transaction the ADD's lock is held to commit regardless, and these
-- are per-trader tables, small enough that validation is milliseconds.
--
-- LOCKS AND ATOMICITY
-- `supabase db push` runs a migration file in a transaction (0015's header
-- relies on the same thing), so this either lands whole or not at all. ALTER
-- TABLE takes brief exclusive locks on the seven children and four parents;
-- concurrent writes to them wait for the migration rather than fail. Run it at
-- a quiet moment, not during a broker sync.
--
-- WHAT AN OPERATOR SEES IF IT REFUSES
--   ERROR:  0016 refused: N child row(s) reference a parent owned by a different
--           user or a parent that does not exist. Nothing was changed.
--   DETAIL: one line per affected relationship with its two counts
--   HINT:   run the precheck, inspect, decide; do not delete blindly
-- and the transaction rolls back with every table exactly as it was.
--
-- Idempotent: the guard is read-only, the unique keys are added only when
-- missing, each composite key is dropped-if-exists then added, and the
-- single-column keys are found in the catalog and dropped only if present.
-- Re-running against a database that already has 0016 changes nothing.
--
-- Reversible: see supabase/rollback/0016_rollback.sql. Rolling back reopens
-- the hole; it does not lose data.
-- ===========================================================================


-- ---------------------------------------------------------------------------
-- 0. The server must support ON DELETE SET NULL (column_list).
-- ---------------------------------------------------------------------------
do $$
begin
  if current_setting('server_version_num')::int < 150000 then
    raise exception
      '0016 needs PostgreSQL 15 or later (for ON DELETE SET NULL (column)); '
      'this server is %. Nothing was changed.',
      current_setting('server_version');
  end if;
end;
$$;


-- ---------------------------------------------------------------------------
-- 1. Refuse to proceed if the hole was already used.
-- ---------------------------------------------------------------------------
-- The same predicates as supabase/checks/0016_parent_ownership_precheck.sql.
-- Without this block the first ADD CONSTRAINT below would still refuse, but
-- with a bare "violates foreign key constraint" naming a constraint that did
-- not exist a moment ago and no count. This turns it into a sentence that
-- names every affected relationship at once, so one run tells the operator
-- everything rather than one failure per re-run.
do $$
declare
  r record;
  v_cross bigint;
  v_orphan bigint;
  v_total bigint := 0;
  v_detail text := '';
begin
  for r in
    select *
    from (values
      (1, 'journal_entries',      'strategy_id',         'strategies'),
      (2, 'alerts',               'strategy_id',         'strategies'),
      (3, 'backtests',            'strategy_version_id', 'strategy_versions'),
      (4, 'stress_tests',         'backtest_id',         'backtests'),
      (5, 'trade_adherence',      'entry_id',            'journal_entries'),
      (6, 'adherence_violations', 'entry_id',            'journal_entries'),
      (7, 'journal_entry_images', 'entry_id',            'journal_entries')
    ) as t (ord, child, col, parent)
    order by ord
  loop
    execute format(
      'select count(*) filter (where p.id is not null and p.user_id <> c.user_id),
              count(*) filter (where p.id is null)
         from public.%1$I c
         left join public.%2$I p on p.id = c.%3$I
        where c.%3$I is not null',
      r.child, r.parent, r.col)
    into v_cross, v_orphan;

    if v_cross + v_orphan > 0 then
      v_total := v_total + v_cross + v_orphan;
      v_detail := v_detail || format(
        E'\n  %s.%s -> %s: %s owned by a different user, %s with no parent',
        r.child, r.col, r.parent, v_cross, v_orphan);
    end if;
  end loop;

  if v_total > 0 then
    raise exception
      '0016 refused: % child row(s) reference a parent owned by a different user '
      'or a parent that does not exist. Nothing was changed.', v_total
      using
        detail = 'Affected relationships:' || v_detail,
        hint = 'Run supabase/checks/0016_parent_ownership_precheck.sql for the '
               'counts, inspect the rows with the same predicates, and decide '
               'what they are before re-running. They could not have been '
               'written by their owner through the UI. Do not delete them blindly.';
  end if;
end;
$$;


-- ---------------------------------------------------------------------------
-- 2. The (id, user_id) keys the composite foreign keys reference.
-- ---------------------------------------------------------------------------
-- Added only if missing rather than dropped and re-added: once §3 exists the
-- composite keys depend on these indexes, and dropping one on a re-run would
-- fail. strategies and backtests are listed for completeness — 0009 created
-- both, so on any database that has 0009 those two are no-ops.
do $$
declare
  r record;
begin
  for r in
    select *
    from (values
      ('strategies',        'strategies_id_user_id_key'),
      ('strategy_versions', 'strategy_versions_id_user_id_key'),
      ('backtests',         'backtests_id_user_id_key'),
      ('journal_entries',   'journal_entries_id_user_id_key')
    ) as t (tbl, conname)
  loop
    if not exists (
      select 1
      from pg_constraint
      where conrelid = format('public.%I', r.tbl)::regclass
        and conname = r.conname
    ) then
      execute format(
        'alter table public.%I add constraint %I unique (id, user_id)',
        r.tbl, r.conname);
    end if;
  end loop;
end;
$$;


-- ---------------------------------------------------------------------------
-- 3. The composite foreign keys.
-- ---------------------------------------------------------------------------
-- Each is added BEFORE the single-column key it replaces is dropped (§4), so
-- no child is ever without a parent check, even for a statement.

-- Deleting a strategy keeps the trades logged against it; only the link goes.
-- 0001 §7 and 0004 explain why a deleted strategy must not delete the journal.
alter table public.journal_entries
  drop constraint if exists journal_entries_strategy_id_user_id_fkey;
alter table public.journal_entries
  add constraint journal_entries_strategy_id_user_id_fkey
  foreign key (strategy_id, user_id)
  references public.strategies (id, user_id)
  on delete set null (strategy_id);

-- Same for alerts: deleting a strategy must not silently delete the alerts a
-- trader is still watching (0001 §7).
alter table public.alerts
  drop constraint if exists alerts_strategy_id_user_id_fkey;
alter table public.alerts
  add constraint alerts_strategy_id_user_id_fkey
  foreign key (strategy_id, user_id)
  references public.strategies (id, user_id)
  on delete set null (strategy_id);

-- A backtest outlives its version row, degrading to the text label (0009 §2).
alter table public.backtests
  drop constraint if exists backtests_strategy_version_id_user_id_fkey;
alter table public.backtests
  add constraint backtests_strategy_version_id_user_id_fkey
  foreign key (strategy_version_id, user_id)
  references public.strategy_versions (id, user_id)
  on delete set null (strategy_version_id);

-- A stress test is meaningless without its run.
alter table public.stress_tests
  drop constraint if exists stress_tests_backtest_id_user_id_fkey;
alter table public.stress_tests
  add constraint stress_tests_backtest_id_user_id_fkey
  foreign key (backtest_id, user_id)
  references public.backtests (id, user_id)
  on delete cascade;

-- Adherence and images are derived from, or attached to, one entry.
alter table public.trade_adherence
  drop constraint if exists trade_adherence_entry_id_user_id_fkey;
alter table public.trade_adherence
  add constraint trade_adherence_entry_id_user_id_fkey
  foreign key (entry_id, user_id)
  references public.journal_entries (id, user_id)
  on delete cascade;

alter table public.adherence_violations
  drop constraint if exists adherence_violations_entry_id_user_id_fkey;
alter table public.adherence_violations
  add constraint adherence_violations_entry_id_user_id_fkey
  foreign key (entry_id, user_id)
  references public.journal_entries (id, user_id)
  on delete cascade;

-- 0015 §5 denormalised user_id onto this table so the RLS policy needs no join,
-- and said "the foreign key to journal_entries keeps the two honest together".
-- With a single-column key it did not; with this one it does.
alter table public.journal_entry_images
  drop constraint if exists journal_entry_images_entry_id_user_id_fkey;
alter table public.journal_entry_images
  add constraint journal_entry_images_entry_id_user_id_fkey
  foreign key (entry_id, user_id)
  references public.journal_entries (id, user_id)
  on delete cascade;


-- ---------------------------------------------------------------------------
-- 4. Drop the single-column foreign keys the composite ones replace.
-- ---------------------------------------------------------------------------
-- Found in the catalog by shape — a foreign key on exactly that one column of
-- that child, referencing that parent — rather than by name. 0001 declared them
-- inline, so their names are Postgres-generated (`<table>_<column>_fkey`), and a
-- name is the one thing about them a hand repair in the SQL Editor could have
-- changed. Leaving one behind would be harmless for safety (the composite key
-- is stricter) but would leave a reader unsure which constraint owns the
-- delete action, which is the same reason 0009 §3 dropped its three.
do $$
declare
  r record;
begin
  for r in
    select c.conrelid::regclass as child, c.conname
    from pg_constraint c
    join (values
      ('public.journal_entries'::regclass,      'strategy_id'::name,         'public.strategies'::regclass),
      ('public.alerts'::regclass,               'strategy_id'::name,         'public.strategies'::regclass),
      ('public.backtests'::regclass,            'strategy_version_id'::name, 'public.strategy_versions'::regclass),
      ('public.stress_tests'::regclass,         'backtest_id'::name,         'public.backtests'::regclass),
      ('public.trade_adherence'::regclass,      'entry_id'::name,            'public.journal_entries'::regclass),
      ('public.adherence_violations'::regclass, 'entry_id'::name,            'public.journal_entries'::regclass),
      ('public.journal_entry_images'::regclass, 'entry_id'::name,            'public.journal_entries'::regclass)
    ) as t (child, col, parent)
      on c.conrelid = t.child and c.confrelid = t.parent
    join pg_attribute a
      on a.attrelid = t.child and a.attname = t.col
    where c.contype = 'f'
      and c.conkey = array[a.attnum]
  loop
    execute format('alter table %s drop constraint %I', r.child, r.conname);
  end loop;
end;
$$;
