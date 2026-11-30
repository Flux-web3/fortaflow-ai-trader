-- Rollback for 0024 (Strategy Builder V1 spec, workflow, drafts, imports). LOCAL OR
-- STAGING ONLY; never production without a separate owner decision.
--
-- Drops strategy_imports and strategy_drafts (their rows are lost: unsaved drafts and
-- import reports), drops strategies.spec and strategies.workflow with their checks, and
-- restores 0023's version_write_guard, strategy_definition_of, create_strategy and the
-- 0023 save_strategy_version signature exactly (the bodies below are copied verbatim
-- from 0023 by the generator noted in the PR, and the parity test compares md5s).
-- Version snapshots are immutable and are NOT edited: a version saved under 0024 keeps
-- the "spec"/"workflow" keys in its stored definition. Removes the 0024 ledger row where
-- a Supabase ledger exists. tests/sql/spec_rollback_parity.sql proves the catalog
-- returns exactly to its pre-0024 state.
--
--   psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 --single-transaction -f supabase/rollback/0024_rollback.sql
-- No BEGIN/COMMIT here, so the parity test can run it inside its own transaction.

drop table if exists public.strategy_imports;
drop table if exists public.strategy_drafts;

-- 0023's functions and triggers, verbatim.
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
  v_existing public.strategy_versions;
  v_request_md5 text;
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

  -- The request, as a fingerprint: a replay must be this same create (G10).
  v_request_md5 := pg_catalog.md5(pg_catalog.jsonb_build_object(
    'op', 'create', 'strategy', v_input, 'summary', p_change_summary, 'authoring', p_authoring)::text);

  -- A retry of a create that already happened returns it.
  select * into v_existing
  from public.strategy_versions v
  where v.user_id = v_uid and v.request_id = p_request_id;
  if found then
    if v_existing.request_operation is distinct from 'create' or v_existing.request_md5 is distinct from v_request_md5 then
      raise exception 'request id % was already used for a different request', p_request_id
        using errcode = '22023', hint = 'Send a new request id for a new request.';
    end if;
    v_version_id := v_existing.id;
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
      authoring, lineage, parent_version_id, request_id, request_operation, request_md5
    ) values (
      v_row.id, v_uid, '1.0', coalesce(p_change_summary, ''),
      public.strategy_definition_of(v_row), 'snapshot',
      p_authoring, 'root', null, p_request_id, 'create', v_request_md5
    )
    returning id into v_version_id;
  exception when unique_violation then
    -- A concurrent retry with the same key won the race; its rows are committed now.
    perform pg_catalog.set_config('fortaflow.version_write', '', true);
    select * into v_existing
    from public.strategy_versions v
    where v.user_id = v_uid and v.request_id = p_request_id;
    if not found then
      raise;
    end if;
    if v_existing.request_operation is distinct from 'create' or v_existing.request_md5 is distinct from v_request_md5 then
      raise exception 'request id % was already used for a different request', p_request_id
        using errcode = '22023', hint = 'Send a new request id for a new request.';
    end if;
    v_version_id := v_existing.id;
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
  v_label text;
  v_matches int;
  v_request_md5 text;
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

  -- The request, as a fingerprint: a replay must be this same save (G10).
  v_request_md5 := pg_catalog.md5(pg_catalog.jsonb_build_object(
    'op', 'save', 'strategy', p_strategy_id, 'patch', v_patch, 'summary', p_change_summary,
    'expected', p_expected_version_id, 'authoring', p_authoring)::text);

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
    if v_existing.request_operation is distinct from 'save' or v_existing.request_md5 is distinct from v_request_md5 then
      raise exception 'request id % was already used for a different request', p_request_id
        using errcode = '22023', hint = 'Send a new request id for a new request.';
    end if;
    return pg_catalog.jsonb_build_object('strategy', pg_catalog.to_jsonb(v_current), 'version_id', v_existing.id, 'replayed', true);
  end if;

  -- The current version row, matched by the one label rule (G9). A malformed label or
  -- two rows answering to the same label is refused, never resolved by guessing.
  v_label := public.strategy_version_label(v_current.version);
  if v_label is null then
    raise exception 'strategy % has a version label (%) that is not a version number', p_strategy_id, v_current.version
      using errcode = '55000', hint = 'An operator has to correct this strategy''s version label before it can be saved.';
  end if;
  select count(*) into v_matches
  from public.strategy_versions v
  where v.strategy_id = p_strategy_id and public.strategy_version_label(v.version) = v_label;
  if v_matches > 1 then
    raise exception 'strategy % has % version rows labelled %; refusing to guess which one is current', p_strategy_id, v_matches, v_label
      using errcode = '55000';
  end if;
  select v.id into v_current_version_id
  from public.strategy_versions v
  where v.strategy_id = p_strategy_id and public.strategy_version_label(v.version) = v_label;
  -- NULL expected is right only for a strategy with no version row on file (a legacy
  -- state); its first recorded snapshot is then a root, with no guessed ancestry.
  if v_current_version_id is distinct from p_expected_version_id then
    raise exception 'this strategy changed since you opened it: it is now at version %', v_label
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

  -- Bumped from the CANONICAL label: 'v1.0' -> '1.1', never 'v1.1' (G9). Both parts are
  -- at most 9 digits (the label rule), so the cast cannot overflow.
  v_version := pg_catalog.split_part(v_label, '.', 1) || '.' ||
               (pg_catalog.split_part(v_label, '.', 2)::int + 1)::text;
  if exists (select 1 from public.strategy_versions v
             where v.strategy_id = p_strategy_id and public.strategy_version_label(v.version) = v_version) then
    raise exception 'strategy % already has a version %; refusing to create a second one', p_strategy_id, v_version
      using errcode = '55000';
  end if;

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
    authoring, lineage, parent_version_id, request_id, request_operation, request_md5
  ) values (
    p_strategy_id, v_next.user_id, v_version, coalesce(p_change_summary, ''),
    public.strategy_definition_of(v_next), 'snapshot',
    p_authoring,
    case when v_current_version_id is null then 'root' else 'child' end,
    v_current_version_id, p_request_id, 'save', v_request_md5
  )
  returning id into v_version_id;
  perform pg_catalog.set_config('fortaflow.version_write', '', true);

  return pg_catalog.jsonb_build_object('strategy', pg_catalog.to_jsonb(v_next), 'version_id', v_version_id, 'replayed', false);
end;
$$;

-- 0023's privileges on the functions it defines, verbatim.
revoke all on function public.version_write_guard() from public, anon, authenticated, service_role;
revoke all on function public.strategy_definition_of(public.strategies) from public, anon, authenticated, service_role;
revoke all on function public.create_strategy(jsonb, text, jsonb, uuid) from public, anon, service_role;
revoke all on function public.save_strategy_version(uuid, jsonb, text, uuid, uuid, jsonb) from public, anon, service_role;
grant execute on function public.create_strategy(jsonb, text, jsonb, uuid) to authenticated;
grant execute on function public.save_strategy_version(uuid, jsonb, text, uuid, uuid, jsonb) to authenticated;
grant execute on function public.strategy_definition_of(public.strategies) to authenticated;

alter table public.strategies drop constraint if exists strategies_workflow_shape;
alter table public.strategies drop constraint if exists strategies_spec_shape;
alter table public.strategies drop column if exists workflow, drop column if exists spec;

do $$
begin
  if pg_catalog.to_regclass('supabase_migrations.schema_migrations') is not null then
    delete from supabase_migrations.schema_migrations where version = '0024';
  end if;
end;
$$;
