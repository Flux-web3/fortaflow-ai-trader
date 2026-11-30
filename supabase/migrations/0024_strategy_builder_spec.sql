-- ===========================================================================
-- 0024 — Strategy Builder V1: the canonical spec, staged workflows, drafts and
-- Pine imports.
--
-- LOCAL ONLY UNTIL APPROVED. Not applied to Staging or Production by this
-- change; promotion is a separate, explicit owner decision.
--
-- §1 strategies.spec / strategies.workflow
--   spec      the canonical, versioned authoring representation
--             (src/lib/strategy/spec, schema "fortaflow.strategy/1"): what the
--             trader built, with its origins and conversion provenance.
--   workflow  the compiled staged setup -> confluence -> entry lifecycle the
--             engine runs (StagedWorkflowRules), when the strategy is staged.
--   Both are NULL on every existing row. strategy_definition_of adds each key
--   ONLY when it is not null, so every definition (and definition_md5) written
--   before this migration, and every legacy strategy saved after it, is byte-
--   for-byte what it was. A version's spec and workflow are therefore part of
--   its immutable snapshot, never a mutable side table.
--
-- §2 the write paths: the two RPCs accept the keys, the save copies them, and
--   the write guard treats them as rules (they change only by a new version).
--
-- §3 strategy_drafts: unsaved work from any of the three creation methods,
--   owner-only, optionally bound to the strategy and version it edits.
--
-- §4 strategy_imports: one row per Pine import analysis. Stores the source
--   FINGERPRINT (SHA-256) and the conversion report, never the source text,
--   and the time the user confirmed their right to process the script.
--   Append-only for API roles: no UPDATE policy.
-- ===========================================================================

-- §1 -------------------------------------------------------------------------
alter table public.strategies
  add column if not exists spec jsonb,
  add column if not exists workflow jsonb;

alter table public.strategies
  drop constraint if exists strategies_spec_shape,
  add constraint strategies_spec_shape check (
    spec is null or (
      pg_catalog.jsonb_typeof(spec) = 'object'
      and spec ->> 'schema' = 'fortaflow.strategy/1'
      and pg_catalog.octet_length(spec::text) <= 262144
    )
  ),
  drop constraint if exists strategies_workflow_shape,
  add constraint strategies_workflow_shape check (
    workflow is null or (
      pg_catalog.jsonb_typeof(workflow) = 'object'
      and workflow ? 'setup' and workflow ? 'entry' and workflow ? 'expiry'
      and pg_catalog.octet_length(workflow::text) <= 65536
    )
  );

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
  || case when s.workflow is null then '{}'::jsonb
          else pg_catalog.jsonb_build_object('workflow', s.workflow) end
  || case when s.spec is null then '{}'::jsonb
          else pg_catalog.jsonb_build_object('spec', s.spec) end
$$;

-- §2 -------------------------------------------------------------------------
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
      new.entry_conditions, new.exit_conditions, new.actions, new.risk, new.version,
      new.spec, new.workflow)
     is distinct from
     (old.name, old.description, old.market, old.instruments, old.timeframe, old.sessions,
      old.entry_conditions, old.exit_conditions, old.actions, old.risk, old.version,
      old.spec, old.workflow) then
    raise exception 'a strategy''s rules change only by saving a new version'
      using errcode = '42501',
            hint = 'Use save_strategy_version; status, tags and stats can still be updated directly.';
  end if;
  return new;
end;
$$;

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
    'tags', 'entry_conditions', 'exit_conditions', 'actions', 'risk', 'stats',
    'spec', 'workflow'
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

  v_request_md5 := pg_catalog.md5(pg_catalog.jsonb_build_object(
    'op', 'create', 'strategy', v_input, 'summary', p_change_summary, 'authoring', p_authoring)::text);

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
    'status', 'tags', 'entry_conditions', 'exit_conditions', 'actions', 'risk', 'stats',
    'spec', 'workflow'
  ];
begin
  if v_uid is null then
    raise exception 'sign in to save a strategy' using errcode = '42501';
  end if;
  if p_request_id is null then
    raise exception 'a save needs a request id (the idempotency key)' using errcode = '22023';
  end if;

  select * into v_current from public.strategies where id = p_strategy_id for update;
  if not found then
    raise exception 'Strategy not found' using errcode = 'P0002';
  end if;

  v_request_md5 := pg_catalog.md5(pg_catalog.jsonb_build_object(
    'op', 'save', 'strategy', p_strategy_id, 'patch', v_patch, 'summary', p_change_summary,
    'expected', p_expected_version_id, 'authoring', p_authoring)::text);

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
  if v_current_version_id is distinct from p_expected_version_id then
    raise exception 'this strategy changed since you opened it: it is now at version %', v_label
      using errcode = 'PT409',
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
    stats = v_next.stats, spec = v_next.spec, workflow = v_next.workflow, version = v_version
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

-- §3 -------------------------------------------------------------------------
create table if not exists public.strategy_drafts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  -- Set when the draft edits an existing strategy; the same owner, always.
  strategy_id uuid,
  base_version_id uuid,
  method text not null check (method in ('visual', 'natural-language', 'pine', 'legacy')),
  title text not null default '' check (pg_catalog.char_length(title) <= 200),
  spec jsonb not null check (
    pg_catalog.jsonb_typeof(spec) = 'object'
    and spec ->> 'schema' = 'fortaflow.strategy/1'
    and pg_catalog.octet_length(spec::text) <= 262144
  ),
  validation_status text not null default 'incomplete' check (validation_status in (
    'structurally-invalid', 'needs-clarification', 'conversion-review-required',
    'semantically-invalid', 'timeframe-incompatible', 'potential-lookahead-bias',
    'unsupported', 'incomplete', 'validated', 'ready-for-backtesting')),
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint strategy_drafts_id_user_id_key unique (id, user_id),
  constraint strategy_drafts_strategy_id_user_id_fkey
    foreign key (strategy_id, user_id) references public.strategies (id, user_id) on delete cascade,
  constraint strategy_drafts_base_version_id_user_id_fkey
    foreign key (base_version_id, user_id) references public.strategy_versions (id, user_id)
    on delete set null (base_version_id),
  constraint strategy_drafts_base_needs_strategy check (base_version_id is null or strategy_id is not null)
);

create index if not exists strategy_drafts_user_id_idx on public.strategy_drafts (user_id, updated_at desc);
create index if not exists strategy_drafts_strategy_id_idx on public.strategy_drafts (strategy_id) where strategy_id is not null;
create index if not exists strategy_drafts_base_version_id_idx on public.strategy_drafts (base_version_id) where base_version_id is not null;

alter table public.strategy_drafts enable row level security;
alter table public.strategy_drafts force row level security;
drop policy if exists "own rows" on public.strategy_drafts;
create policy "own rows" on public.strategy_drafts
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

drop trigger if exists strategy_drafts_touch_updated_at on public.strategy_drafts;
create trigger strategy_drafts_touch_updated_at
  before update on public.strategy_drafts
  for each row execute function public.touch_updated_at();

-- The platform's default privileges grant ALL on new public tables to anon and
-- authenticated, including TRUNCATE (which ignores RLS) and TRIGGER. Revoked from both,
-- then only the four row verbs are granted back; RLS decides which rows.
revoke all on public.strategy_drafts from public, anon, authenticated;
grant select, insert, update, delete on public.strategy_drafts to authenticated;

-- §4 -------------------------------------------------------------------------
create table if not exists public.strategy_imports (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null default auth.uid() references auth.users (id) on delete cascade,
  draft_id uuid,
  source_kind text not null default 'pine' check (source_kind = 'pine'),
  source_fingerprint text not null check (source_fingerprint ~ '^[0-9a-f]{64}$'),
  source_bytes integer not null check (source_bytes between 0 and 262144),
  pine_version integer check (pine_version between 1 and 99),
  script_type text not null check (script_type in ('strategy', 'indicator', 'library', 'unknown')),
  status text not null check (status in (
    'fully-mapped', 'mapped-with-warnings', 'needs-clarification',
    'needs-manual-editing', 'unsupported', 'rejected')),
  report jsonb not null check (
    pg_catalog.jsonb_typeof(report) = 'object'
    and pg_catalog.octet_length(report::text) <= 262144
  ),
  rights_confirmed_at timestamptz not null,
  created_at timestamptz not null default now(),
  constraint strategy_imports_draft_id_user_id_fkey
    foreign key (draft_id, user_id) references public.strategy_drafts (id, user_id)
    on delete set null (draft_id)
);

create index if not exists strategy_imports_user_id_idx on public.strategy_imports (user_id, created_at desc);
create index if not exists strategy_imports_draft_id_idx on public.strategy_imports (draft_id) where draft_id is not null;

alter table public.strategy_imports enable row level security;
alter table public.strategy_imports force row level security;
drop policy if exists "own rows (read)" on public.strategy_imports;
create policy "own rows (read)" on public.strategy_imports
  for select to authenticated using ((select auth.uid()) = user_id);
drop policy if exists "own rows (insert)" on public.strategy_imports;
create policy "own rows (insert)" on public.strategy_imports
  for insert to authenticated with check ((select auth.uid()) = user_id);
drop policy if exists "own rows (delete)" on public.strategy_imports;
create policy "own rows (delete)" on public.strategy_imports
  for delete to authenticated using ((select auth.uid()) = user_id);

-- As above; and no UPDATE: an import record is never rewritten through the API.
revoke all on public.strategy_imports from public, anon, authenticated;
grant select, insert, delete on public.strategy_imports to authenticated;

-- §5 privileges (as 0023: the RPCs and the definition builder) ----------------
revoke all on function public.version_write_guard() from public, anon, authenticated, service_role;
revoke all on function public.strategy_definition_of(public.strategies) from public, anon, authenticated, service_role;
revoke all on function public.create_strategy(jsonb, text, jsonb, uuid) from public, anon, service_role;
revoke all on function public.save_strategy_version(uuid, jsonb, text, uuid, uuid, jsonb) from public, anon, service_role;
grant execute on function public.create_strategy(jsonb, text, jsonb, uuid) to authenticated;
grant execute on function public.save_strategy_version(uuid, jsonb, text, uuid, uuid, jsonb) to authenticated;
grant execute on function public.strategy_definition_of(public.strategies) to authenticated;
