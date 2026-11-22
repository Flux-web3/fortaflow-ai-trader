-- =============================================================================
-- 0023 — Strategy version lineage, atomic/idempotent/stale-safe saves (FFB-006, SPR-04)
--
-- What 0009/0021/0022 already guarantee, and this migration keeps exactly as it is:
--   0009  a version row holds the full definition snapshot (definition NOT NULL) and
--         save_strategy_version updates the strategy and inserts its snapshot in ONE
--         transaction under a row lock; legacy rows are labelled definition_source =
--         'reconstructed'.
--   0021  versions are immutable (no UPDATE), deleted only by cascade, never truncated;
--         a backtest must name the exact version row of the same strategy and label.
--   0022  confirmation is an append-only row bound to md5(definition) of one version;
--         an API-role backtest of an unconfirmed version is refused.
--
-- What was still open (found in the SPR-04 audit) and what this migration does:
--   G2  the rule columns of `strategies` were writable directly by the owner, so the row
--       could drift from its latest snapshot without a version being created.
--       -> API roles may change them only through the save RPC.
--   G3  no ancestry: nothing recorded which version a new one was edited from.
--       -> parent_version_id (same strategy, enforced by FK) and lineage.
--   G4  a save started from an old version silently overwrote newer work.
--       -> the save names the version it was edited from; any other current version is
--          a conflict (PT409 -> HTTP 409), never a merge. Deliberately NOT 40001
--          (serialization_failure): PostgREST retries a transaction that fails with 40001,
--          and a stale save fails the same way every time, so the request never returns.
--   G5  a retried submit minted a second, identical version.
--       -> a per-user request_id makes a retry return the version it already created.
--   G6  create/duplicate wrote the strategy and its first version in two requests.
--       -> create_strategy writes both in one transaction.
--   G7  API roles could INSERT version rows directly (any label, any definition,
--       definition_source 'reconstructed').
--       -> API-role version rows are written only by the RPCs.
--   G8  no hash on the version row to bind a confirmation to.
--       -> definition_md5, generated from the definition (cannot disagree with it).
--
-- Legacy rows: lineage stays NULL ("not recorded: saved before lineage tracking") and
-- parent_version_id stays NULL. No ancestry is reconstructed or guessed.
--
-- API roles are anon/authenticated (as in 0021). Operators (postgres, service_role,
-- supabase_admin) are not subject to the write guards.
-- Idempotent; safe to re-apply. Rollback: supabase/rollback/0023_rollback.sql.
-- =============================================================================

-- §0 preconditions -------------------------------------------------------------------
do $$
begin
  if to_regprocedure('public.confirm_strategy_version(uuid, jsonb, jsonb)') is null then
    raise exception '0023: migration 0022 (confirm_strategy_version) must be applied first.';
  end if;
  if to_regprocedure('public.save_strategy_version(uuid, jsonb, text)') is null then
    raise exception '0023: migration 0009 (save_strategy_version) must be applied first.';
  end if;
end $$;

-- §1 lineage, idempotency and hash columns ----------------------------------------------
alter table public.strategy_versions
  add column if not exists parent_version_id uuid,
  add column if not exists lineage text,
  add column if not exists request_id uuid,
  add column if not exists definition_md5 text generated always as (md5(definition::text)) stored;

comment on column public.strategy_versions.parent_version_id is
  'The version this one was edited from (same strategy). NULL for a first version, and for rows saved before 0023 (see lineage).';
comment on column public.strategy_versions.lineage is
  '''root'' (first version), ''child'' (edited from parent_version_id), or NULL: saved before 0023, ancestry not recorded.';
comment on column public.strategy_versions.request_id is
  'Client idempotency key of the save that created this row; a retry with the same key returns this row instead of creating another.';
comment on column public.strategy_versions.definition_md5 is
  'md5(definition::text), generated: always the hash of exactly this definition. 0022 confirmations store the same hash.';

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'strategy_versions_id_strategy_id_key') then
    alter table public.strategy_versions
      add constraint strategy_versions_id_strategy_id_key unique (id, strategy_id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'strategy_versions_parent_same_strategy_fkey') then
    -- NO ACTION: a parent is only ever deleted together with its whole strategy (0021
    -- cascade-only), in the same statement as its children.
    alter table public.strategy_versions
      add constraint strategy_versions_parent_same_strategy_fkey
      foreign key (parent_version_id, strategy_id)
      references public.strategy_versions (id, strategy_id);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'strategy_versions_lineage_shape') then
    alter table public.strategy_versions
      add constraint strategy_versions_lineage_shape check (
        lineage is null and parent_version_id is null
        or lineage = 'root' and parent_version_id is null
        or lineage = 'child' and parent_version_id is not null
      );
  end if;
  if not exists (select 1 from pg_constraint where conname = 'strategy_versions_user_request_key') then
    alter table public.strategy_versions
      add constraint strategy_versions_user_request_key unique (user_id, request_id);
  end if;
end $$;

create index if not exists strategy_versions_parent_version_id_idx
  on public.strategy_versions (parent_version_id) where parent_version_id is not null;

-- §2 write guards for API roles ------------------------------------------------------
-- The RPCs below set fortaflow.version_write = 'rpc' for their own transaction only
-- (set_config(..., true)). PostgREST exposes no way for a client to set it.
create or replace function public.version_write_guard()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_api_role boolean := current_user in ('anon', 'authenticated');
  v_rpc boolean := coalesce(current_setting('fortaflow.version_write', true), '') = 'rpc';
begin
  if not v_api_role or v_rpc then
    return new;
  end if;
  if tg_table_name = 'strategy_versions' then
    raise exception 'strategy versions are written only by create_strategy and save_strategy_version'
      using errcode = '42501',
            hint = 'Save the strategy; the new version is created for you.';
  end if;
  -- strategies
  if tg_op = 'INSERT' then
    raise exception 'a strategy is created with its first version by create_strategy'
      using errcode = '42501';
  end if;
  if (new.name, new.description, new.market, new.instruments, new.timeframe, new.sessions,
      new.entry_conditions, new.exit_conditions, new.actions, new.risk, new.version)
     is distinct from
     (old.name, old.description, old.market, old.instruments, old.timeframe, old.sessions,
      old.entry_conditions, old.exit_conditions, old.actions, old.risk, old.version) then
    raise exception 'a strategy''s rules change only by saving a new version'
      using errcode = '42501',
            hint = 'Use save_strategy_version; status, tags and stats can still be updated directly.';
  end if;
  return new;
end;
$$;

drop trigger if exists strategy_versions_write_guard on public.strategy_versions;
create trigger strategy_versions_write_guard
  before insert on public.strategy_versions
  for each row execute function public.version_write_guard();

drop trigger if exists strategies_version_write_guard on public.strategies;
create trigger strategies_version_write_guard
  before insert or update on public.strategies
  for each row execute function public.version_write_guard();

-- §3 the definition snapshot, built one way only ---------------------------------------
create or replace function public.strategy_definition_of(s public.strategies)
returns jsonb
language sql
immutable
set search_path = ''
as $$
  select pg_catalog.jsonb_build_object(
    'name', s.name,
    'description', s.description,
    'market', s.market,
    'instruments', pg_catalog.to_jsonb(s.instruments),
    'timeframe', s.timeframe,
    'sessions', pg_catalog.to_jsonb(s.sessions),
    'entryConditions', s.entry_conditions,
    'exitConditions', s.exit_conditions,
    'actions', s.actions,
    'risk', s.risk
  )
$$;

-- §4 create_strategy: strategy + first version, one transaction, idempotent ------------
create or replace function public.create_strategy(
  p_strategy jsonb,
  p_change_summary text,
  p_authoring jsonb,
  p_request_id uuid
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_input jsonb := coalesce(p_strategy, '{}'::jsonb);
  v_unknown text;
  v_row public.strategies;
  v_version_id uuid;
  v_assignable text[] := array[
    'name', 'description', 'market', 'instruments', 'timeframe', 'sessions',
    'tags', 'entry_conditions', 'exit_conditions', 'actions', 'risk', 'stats'
  ];
begin
  if v_uid is null then
    raise exception 'sign in to save a strategy' using errcode = '42501';
  end if;
  if p_request_id is null then
    raise exception 'create_strategy needs a request id (the idempotency key)' using errcode = '22023';
  end if;
  select string_agg(k, ', ' order by k) into v_unknown
  from pg_catalog.jsonb_object_keys(v_input) as k
  where not (k = any (v_assignable));
  if v_unknown is not null then
    raise exception 'create_strategy cannot set these keys: %', v_unknown using errcode = '22023';
  end if;

  -- A retry of a create that already happened returns it.
  select v.id into v_version_id
  from public.strategy_versions v
  where v.user_id = v_uid and v.request_id = p_request_id;
  if found then
    select s.* into v_row
    from public.strategy_versions v join public.strategies s on s.id = v.strategy_id
    where v.id = v_version_id;
    return pg_catalog.jsonb_build_object('strategy', pg_catalog.to_jsonb(v_row), 'version_id', v_version_id, 'replayed', true);
  end if;

  perform pg_catalog.set_config('fortaflow.version_write', 'rpc', true);
  begin
    -- Every column has an explicit default here, the caller's whitelisted keys overlay
    -- them, and identity/state fields are set last so the caller cannot choose them.
    v_row := pg_catalog.jsonb_populate_record(
      null::public.strategies,
      pg_catalog.jsonb_build_object(
        'description', '', 'market', '', 'instruments', '[]'::jsonb, 'sessions', '[]'::jsonb,
        'tags', '[]'::jsonb, 'entry_conditions', '[]'::jsonb, 'exit_conditions', '[]'::jsonb,
        'actions', '[]'::jsonb, 'risk', '{}'::jsonb, 'stats', '{}'::jsonb)
      || v_input
      || pg_catalog.jsonb_build_object(
        'id', gen_random_uuid(), 'user_id', v_uid, 'version', '1.0', 'status', 'draft',
        'created_at', now(), 'updated_at', now())
    );
    insert into public.strategies select (v_row).* returning * into v_row;

    insert into public.strategy_versions (
      strategy_id, user_id, version, change_summary, definition, definition_source,
      authoring, lineage, parent_version_id, request_id
    ) values (
      v_row.id, v_uid, '1.0', coalesce(p_change_summary, ''),
      public.strategy_definition_of(v_row), 'snapshot',
      p_authoring, 'root', null, p_request_id
    )
    returning id into v_version_id;
  exception when unique_violation then
    -- A concurrent retry with the same key won the race; its rows are committed now.
    perform pg_catalog.set_config('fortaflow.version_write', '', true);
    select v.id into v_version_id
    from public.strategy_versions v
    where v.user_id = v_uid and v.request_id = p_request_id;
    if not found then
      raise;
    end if;
    select s.* into v_row
    from public.strategy_versions v join public.strategies s on s.id = v.strategy_id
    where v.id = v_version_id;
    return pg_catalog.jsonb_build_object('strategy', pg_catalog.to_jsonb(v_row), 'version_id', v_version_id, 'replayed', true);
  end;
  perform pg_catalog.set_config('fortaflow.version_write', '', true);
  return pg_catalog.jsonb_build_object('strategy', pg_catalog.to_jsonb(v_row), 'version_id', v_version_id, 'replayed', false);
end;
$$;

-- §5 save_strategy_version: edited-from version required, stale = conflict, idempotent ---
create or replace function public.save_strategy_version(
  p_strategy_id uuid,
  p_patch jsonb,
  p_change_summary text,
  p_expected_version_id uuid,
  p_request_id uuid,
  p_authoring jsonb default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_current public.strategies;
  v_current_version_id uuid;
  v_existing public.strategy_versions;
  v_patch jsonb := coalesce(p_patch, '{}'::jsonb);
  v_unknown text;
  v_next public.strategies;
  v_version text;
  v_version_id uuid;
  v_assignable text[] := array[
    'name', 'description', 'market', 'instruments', 'timeframe', 'sessions',
    'status', 'tags', 'entry_conditions', 'exit_conditions', 'actions', 'risk', 'stats'
  ];
begin
  if v_uid is null then
    raise exception 'sign in to save a strategy' using errcode = '42501';
  end if;
  if p_request_id is null then
    raise exception 'a save needs a request id (the idempotency key)' using errcode = '22023';
  end if;

  -- Serialise saves of this strategy (0009's lock). Not found and not-yours are the same.
  select * into v_current from public.strategies where id = p_strategy_id for update;
  if not found then
    raise exception 'Strategy not found' using errcode = 'P0002';
  end if;

  -- A retry of a save that already happened returns it, whatever has happened since.
  -- Checked under the lock, so a concurrent duplicate waits and then replays.
  select * into v_existing
  from public.strategy_versions v
  where v.user_id = v_uid and v.request_id = p_request_id;
  if found then
    if v_existing.strategy_id <> p_strategy_id then
      raise exception 'request id % was already used for another strategy', p_request_id
        using errcode = '22023';
    end if;
    return pg_catalog.jsonb_build_object('strategy', pg_catalog.to_jsonb(v_current), 'version_id', v_existing.id, 'replayed', true);
  end if;

  -- The current version row, matched as 0021 matches labels (a leading 'v' is ignored:
  -- the strategies column default is 'v1.0' while saved versions are '1.0').
  select v.id into v_current_version_id
  from public.strategy_versions v
  where v.strategy_id = p_strategy_id
    and pg_catalog.ltrim(v.version, 'v') = pg_catalog.ltrim(v_current.version, 'v')
  order by v.created_at desc, v.id desc
  limit 1;
  -- NULL expected is right only for a strategy with no version row on file (a legacy
  -- state); its first recorded snapshot is then a root, with no guessed ancestry.
  if v_current_version_id is distinct from p_expected_version_id then
    raise exception 'this strategy changed since you opened it: it is now at version %', v_current.version
      using errcode = 'PT409',  -- PostgREST: HTTP 409, never retried (see G4 above)
            detail = coalesce(v_current_version_id::text, 'none'),
            hint = 'Reload the strategy, re-apply your change to the current version, and save again.';
  end if;

  select string_agg(k, ', ' order by k) into v_unknown
  from pg_catalog.jsonb_object_keys(v_patch) as k
  where not (k = any (v_assignable));
  if v_unknown is not null then
    raise exception 'save_strategy_version cannot apply these keys: %', v_unknown using errcode = '22023';
  end if;

  v_next := pg_catalog.jsonb_populate_record(null::public.strategies, pg_catalog.to_jsonb(v_current) || v_patch);
  if public.strategy_definition_of(v_next) = public.strategy_definition_of(v_current) then
    raise exception 'nothing in the strategy''s rules changed, so no new version was created'
      using errcode = '22023';
  end if;

  v_version := pg_catalog.split_part(v_current.version, '.', 1) || '.' ||
               (coalesce(nullif(pg_catalog.split_part(v_current.version, '.', 2), ''), '0')::int + 1)::text;

  perform pg_catalog.set_config('fortaflow.version_write', 'rpc', true);
  update public.strategies set
    name = v_next.name, description = v_next.description, market = v_next.market,
    instruments = v_next.instruments, timeframe = v_next.timeframe, sessions = v_next.sessions,
    status = v_next.status, tags = v_next.tags, entry_conditions = v_next.entry_conditions,
    exit_conditions = v_next.exit_conditions, actions = v_next.actions, risk = v_next.risk,
    stats = v_next.stats, version = v_version
  where id = p_strategy_id
  returning * into v_next;

  insert into public.strategy_versions (
    strategy_id, user_id, version, change_summary, definition, definition_source,
    authoring, lineage, parent_version_id, request_id
  ) values (
    p_strategy_id, v_next.user_id, v_version, coalesce(p_change_summary, ''),
    public.strategy_definition_of(v_next), 'snapshot',
    p_authoring,
    case when v_current_version_id is null then 'root' else 'child' end,
    v_current_version_id, p_request_id
  )
  returning id into v_version_id;
  perform pg_catalog.set_config('fortaflow.version_write', '', true);

  return pg_catalog.jsonb_build_object('strategy', pg_catalog.to_jsonb(v_next), 'version_id', v_version_id, 'replayed', false);
end;
$$;

-- The 0009 signature stays (its grants are part of 0017's contract) but no longer saves:
-- it cannot say which version it edited, so it cannot be made stale-safe.
create or replace function public.save_strategy_version(
  p_strategy_id uuid,
  p_patch jsonb,
  p_change_summary text
)
returns public.strategies
language plpgsql
security invoker
set search_path = ''
as $$
begin
  raise exception 'save_strategy_version now needs the version you edited and a request id'
    using errcode = '0A000',
          hint = 'Call save_strategy_version(p_strategy_id, p_patch, p_change_summary, p_expected_version_id, p_request_id).';
end;
$$;

-- §6 privileges ----------------------------------------------------------------------
revoke all on function public.version_write_guard() from public, anon, authenticated, service_role;
revoke all on function public.strategy_definition_of(public.strategies) from public, anon, authenticated, service_role;
revoke all on function public.create_strategy(jsonb, text, jsonb, uuid) from public, anon, service_role;
revoke all on function public.save_strategy_version(uuid, jsonb, text, uuid, uuid, jsonb) from public, anon, service_role;
grant execute on function public.create_strategy(jsonb, text, jsonb, uuid) to authenticated;
grant execute on function public.save_strategy_version(uuid, jsonb, text, uuid, uuid, jsonb) to authenticated;
-- strategy_definition_of is called inside SECURITY INVOKER RPCs as the caller.
grant execute on function public.strategy_definition_of(public.strategies) to authenticated;

-- §7 self-check ----------------------------------------------------------------------
do $$
declare
  n int;
begin
  select count(*) into n from pg_trigger
  where tgname in ('strategy_versions_write_guard', 'strategies_version_write_guard') and not tgisinternal;
  if n <> 2 then raise exception '0023 self-check: expected 2 write-guard triggers, found %', n; end if;
  if has_function_privilege('anon', 'public.create_strategy(jsonb, text, jsonb, uuid)', 'EXECUTE')
     or has_function_privilege('anon', 'public.save_strategy_version(uuid, jsonb, text, uuid, uuid, jsonb)', 'EXECUTE') then
    raise exception '0023 self-check: anon can execute a save RPC';
  end if;
  if not has_function_privilege('authenticated', 'public.create_strategy(jsonb, text, jsonb, uuid)', 'EXECUTE') then
    raise exception '0023 self-check: authenticated cannot execute create_strategy';
  end if;
  if has_function_privilege('authenticated', 'public.version_write_guard()', 'EXECUTE') then
    raise exception '0023 self-check: version_write_guard is executable by authenticated';
  end if;
  if exists (select 1 from public.strategy_versions where definition_md5 is distinct from md5(definition::text)) then
    raise exception '0023 self-check: definition_md5 disagrees with a definition';
  end if;
end $$;
