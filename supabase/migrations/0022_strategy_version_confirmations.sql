-- ===========================================================================
-- 0022 — Explicit, durable confirmation of an exact strategy version (FFB-005, FFR-002)
-- ===========================================================================
--
-- THE PROBLEM
-- A strategy version became backtestable the moment it was saved. The builder's Save
-- button wrote the strategy and its first version, and backtestService.run accepted
-- any version row it could resolve. Nothing recorded that the trader had reviewed the
-- final definition — including the parser's assumptions and the phrases it could not
-- read — and agreed that it is their strategy. A disabled button would not fix that:
-- the Data API, a forged request or a direct visit to /backtests/new would not care.
--
-- WHAT THIS MIGRATION ADDS
--   strategy_version_confirmations — append-only, one row per confirmed version:
--     * the exact version (composite FK to strategy_versions (id, user_id), so a
--       confirmation can only ever name the confirming user's own version);
--     * the user and the server's timestamp;
--     * definition_md5: md5 of the version's stored definition, computed by the
--       server, binding the confirmation to that exact content;
--     * dispositions: what the trader decided about each finding and assumption
--       shown at review (acknowledged limitation, accepted assumption, excluded rule),
--       kept as evidence beside the confirmation.
--   confirm_strategy_version(version, reviewed_definition, dispositions) — the ONLY
--     write path. SECURITY DEFINER with explicit ownership checks: the caller must own
--     the version, and the definition they reviewed must equal the stored one (else the
--     screen was stale and nothing is recorded). Idempotent: confirming twice returns
--     the first confirmation unchanged.
--   backtests_require_confirmation — a BEFORE INSERT trigger: an API-role backtest
--     must name a confirmed version. Runs after 0021's backtests_lifecycle (trigger
--     names fire alphabetically), which has already required a non-null version that
--     belongs to the run's strategy and label.
--
-- WHY A SEPARATE TABLE, NOT A COLUMN ON strategy_versions
-- 0021 made strategy_versions append-only: no role may UPDATE a version. A
-- `confirmed_at` column would need exactly the UPDATE 0021 forbids. A separate
-- append-only row keeps 0021's guarantee intact and gives each confirmation its own
-- identity, user and time. A new version (any material edit goes through
-- save_strategy_version, which inserts a new row) has no confirmation of its own, so
-- it cannot inherit the previous one; the old version keeps its confirmation forever.
--
-- LIFECYCLE NAMES (applied consistently in the app)
--   unresolved draft   — on screen in the builder, not saved.
--   saved, unconfirmed — a strategy_versions row with no confirmation row.
--   confirmed version  — a version with a confirmation row.
--   backtest-eligible  — a confirmed version. Confirmation is the eligibility rule;
--                        unresolved warnings were explicitly acknowledged at
--                        confirmation and travel with it as dispositions.
--
-- EXISTING DATA
-- Versions that exist before this migration have no confirmation: they stay readable,
-- their past backtests are untouched, and a NEW backtest of them needs the trader to
-- confirm first. Nothing is confirmed on anyone's behalf.
--
-- BOUNDARIES (same conventions as 0021)
--   * anon: nothing on the table, no EXECUTE on the function.
--   * authenticated: SELECT own rows (RLS); writes only through the function.
--   * every role (owner and service_role included): no UPDATE, no TRUNCATE; a DELETE
--     only as part of the cascade from deleting the version's strategy or the user.
--   * the backtest gate applies to API roles; operators (owner, service_role) keep the
--     same seeding exemption 0021 gives them for backtest INSERT.
--
-- Idempotent; reversible with supabase/rollback/0022_rollback.sql; checked read-only by
-- supabase/checks/0022_strategy_version_confirmations_check.sql; tested by
-- tests/sql/version_confirmation.sql and tests/sql/confirmation_rollback_parity.sql.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 0. Preconditions
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regprocedure('public.backtests_lifecycle()') is null then
    raise exception '0022: migration 0021 (backtests_lifecycle) must be applied first.';
  end if;
  if not exists (select 1 from pg_constraint
                 where conname = 'strategy_versions_id_user_id_key'
                   and conrelid = 'public.strategy_versions'::regclass) then
    raise exception '0022: strategy_versions (id, user_id) key from 0016 is missing.';
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 0b. How each version was authored (AC-SB-23)
-- ---------------------------------------------------------------------------
-- Both builder modes (guided blocks, text-first conversation) produce the same
-- definition. What differs is how it was arrived at: the trader's original text, the
-- questions FortaFlow asked and the answers given, the attachments and whether each was
-- actually interpreted, which interpreter read the text, and the assumptions made. That
-- record is written with the version and, like the version, never changes afterwards
-- (0021's trigger refuses every UPDATE of strategy_versions). It is NOT part of the
-- definition, so it does not move the confirmation hash. Bounded to 64 KB.
alter table public.strategy_versions add column if not exists authoring jsonb;
alter table public.strategy_versions drop constraint if exists strategy_versions_authoring_shape;
alter table public.strategy_versions add constraint strategy_versions_authoring_shape
  check (authoring is null
         or (jsonb_typeof(authoring) = 'object' and octet_length(authoring::text) <= 65536));
comment on column public.strategy_versions.authoring is
  'Authoring record for this version (migration 0022): mode, interpreter, original text, '
  'clarification conversation, attachment provenance and assumptions. Immutable with the row.';

-- ---------------------------------------------------------------------------
-- 1. The table
-- ---------------------------------------------------------------------------
create table if not exists public.strategy_version_confirmations (
  id                  uuid primary key default gen_random_uuid(),
  strategy_version_id uuid not null,
  user_id             uuid not null references auth.users (id) on delete cascade,
  definition_md5      text not null,
  dispositions        jsonb not null default '[]'::jsonb,
  confirmed_at        timestamptz not null default now(),
  constraint strategy_version_confirmations_one_per_version unique (strategy_version_id),
  constraint strategy_version_confirmations_version_owner_fkey
    foreign key (strategy_version_id, user_id)
    references public.strategy_versions (id, user_id) on delete cascade,
  constraint strategy_version_confirmations_md5_shape
    check (definition_md5 ~ '^[0-9a-f]{32}$'),
  constraint strategy_version_confirmations_dispositions_shape
    check (jsonb_typeof(dispositions) = 'array' and jsonb_array_length(dispositions) <= 200)
);

comment on table public.strategy_version_confirmations is
  'Append-only record that a trader reviewed and confirmed one exact strategy version '
  '(migration 0022). Written only by confirm_strategy_version(). A version with a row here '
  'is backtest-eligible.';

-- The FK's leading column is covered by the unique constraint; user_id gets its own
-- index for the auth.users cascade (0019 convention).
create index if not exists strategy_version_confirmations_user_id_idx
  on public.strategy_version_confirmations (user_id);

alter table public.strategy_version_confirmations enable row level security;

drop policy if exists "own rows (read)" on public.strategy_version_confirmations;
create policy "own rows (read)" on public.strategy_version_confirmations
  for select to authenticated
  using ((select auth.uid()) = user_id);

revoke all on public.strategy_version_confirmations from public, anon, authenticated;
grant select on public.strategy_version_confirmations to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Immutability: no UPDATE, cascade-only DELETE, no TRUNCATE (every role)
-- ---------------------------------------------------------------------------
create or replace function public.confirmation_immutable()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  raise exception 'strategy version confirmation % is immutable', old.id
    using errcode = '55000',
          hint = 'A confirmation records what was agreed at that moment. Confirm a new version instead.';
end;
$$;

create or replace function public.confirmation_cascade_only_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Inside the FK cascade the version (deleted with its strategy) or the user is already
  -- gone; a direct DELETE finds both still present.
  if exists (select 1 from public.strategy_versions v where v.id = old.strategy_version_id)
     and exists (select 1 from auth.users u where u.id = old.user_id) then
    raise exception 'confirmation % can only be removed with its strategy version (or user)', old.id
      using errcode = '55000';
  end if;
  return old;
end;
$$;

create or replace function public.confirmation_no_truncate()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  raise exception 'TRUNCATE of strategy_version_confirmations is not allowed'
    using errcode = '55000';
end;
$$;

drop trigger if exists confirmation_immutable on public.strategy_version_confirmations;
create trigger confirmation_immutable
  before update on public.strategy_version_confirmations
  for each row execute function public.confirmation_immutable();

drop trigger if exists confirmation_cascade_only on public.strategy_version_confirmations;
create trigger confirmation_cascade_only
  before delete on public.strategy_version_confirmations
  for each row execute function public.confirmation_cascade_only_delete();

drop trigger if exists confirmation_no_truncate on public.strategy_version_confirmations;
create trigger confirmation_no_truncate
  before truncate on public.strategy_version_confirmations
  for each statement execute function public.confirmation_no_truncate();

-- ---------------------------------------------------------------------------
-- 3. The one write path
-- ---------------------------------------------------------------------------
create or replace function public.confirm_strategy_version(
  p_version_id uuid,
  p_reviewed_definition jsonb,
  p_dispositions jsonb default '[]'::jsonb
)
returns public.strategy_version_confirmations
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_version record;
  v_item jsonb;
  v_row public.strategy_version_confirmations;
begin
  if v_uid is null then
    raise exception 'sign in to confirm a strategy version' using errcode = '42501';
  end if;

  -- SECURITY DEFINER bypasses RLS, so ownership is checked here, explicitly. A missing
  -- version and another user's version give the same answer: no existence oracle.
  select v.id, v.user_id, v.definition into v_version
  from public.strategy_versions v
  where v.id = p_version_id;
  if not found or v_version.user_id <> v_uid then
    raise exception 'strategy version % not found', p_version_id using errcode = 'P0002';
  end if;

  if v_version.definition is null then
    raise exception 'strategy version % has no stored definition to confirm', p_version_id
      using errcode = '55000';
  end if;

  -- Bind the confirmation to what was on the trader's screen. jsonb equality is
  -- semantic (key order and whitespace do not matter), so this compares content.
  if p_reviewed_definition is distinct from v_version.definition then
    raise exception 'the definition you reviewed is not the one stored for version %', p_version_id
      using errcode = '55000',
            hint = 'Reload the strategy and review the current definition before confirming.';
  end if;

  if p_dispositions is null or jsonb_typeof(p_dispositions) <> 'array'
     or jsonb_array_length(p_dispositions) > 200 then
    raise exception 'dispositions must be an array of at most 200 items' using errcode = '22023';
  end if;
  for v_item in select value from jsonb_array_elements(p_dispositions) loop
    if jsonb_typeof(v_item) <> 'object'
       or jsonb_typeof(v_item -> 'kind') is distinct from 'string'
       or jsonb_typeof(v_item -> 'subject') is distinct from 'string'
       or length(v_item ->> 'subject') > 500
       or coalesce(v_item ->> 'disposition', '') not in
          ('acknowledged-limitation', 'accepted-assumption', 'excluded-from-test') then
      raise exception 'each disposition needs a kind, a subject (<= 500 chars) and a known disposition'
        using errcode = '22023';
    end if;
  end loop;

  insert into public.strategy_version_confirmations
    (strategy_version_id, user_id, definition_md5, dispositions)
  values (v_version.id, v_uid, md5(v_version.definition::text), p_dispositions)
  on conflict (strategy_version_id) do nothing
  returning * into v_row;

  if v_row.id is null then
    -- Already confirmed: return the original, unchanged (idempotent retry).
    select * into v_row from public.strategy_version_confirmations
    where strategy_version_id = v_version.id;
  end if;
  return v_row;
end;
$$;

comment on function public.confirm_strategy_version(uuid, jsonb, jsonb) is
  'Confirms one exact strategy version for the signed-in user (migration 0022). Refuses a '
  'version the caller does not own, and a reviewed definition that differs from the stored '
  'one. Idempotent.';

-- ---------------------------------------------------------------------------
-- 4. The backtest gate
-- ---------------------------------------------------------------------------
create or replace function public.backtests_require_confirmation()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if current_user not in ('anon', 'authenticated') then
    return new;  -- operators may seed; same exemption as 0021's INSERT rules
  end if;
  -- A null version was already refused by backtests_lifecycle (fires first). A version
  -- the caller cannot see (another tenant's, or none) is left to the composite FK, which
  -- refuses it with 23503 — the same convention 0021 follows, so cross-tenant refusals
  -- keep their meaning and no new existence signal is introduced.
  if new.strategy_version_id is not null
     and not exists (select 1 from public.strategy_versions v where v.id = new.strategy_version_id) then
    return new;
  end if;
  if new.strategy_version_id is null
     or not exists (select 1 from public.strategy_version_confirmations c
                    where c.strategy_version_id = new.strategy_version_id) then
    raise exception 'strategy version % is not confirmed, so it cannot be backtested',
      coalesce(new.strategy_version_id::text, '(none)')
      using errcode = '55000',
            hint = 'Review and confirm this version of the strategy first.';
  end if;
  return new;
end;
$$;

drop trigger if exists backtests_require_confirmation on public.backtests;
create trigger backtests_require_confirmation
  before insert on public.backtests
  for each row execute function public.backtests_require_confirmation();

-- ---------------------------------------------------------------------------
-- 5. EXECUTE: only the confirm function, only for authenticated
-- ---------------------------------------------------------------------------
revoke execute on function public.confirmation_immutable()           from public, anon, authenticated;
revoke execute on function public.confirmation_cascade_only_delete() from public, anon, authenticated;
revoke execute on function public.confirmation_no_truncate()         from public, anon, authenticated;
revoke execute on function public.backtests_require_confirmation()   from public, anon, authenticated;
revoke execute on function public.confirm_strategy_version(uuid, jsonb, jsonb) from public, anon;
grant execute on function public.confirm_strategy_version(uuid, jsonb, jsonb) to authenticated;

-- ---------------------------------------------------------------------------
-- 6. Self-check
-- ---------------------------------------------------------------------------
do $$
declare
  v_bad text;
begin
  if not (select relrowsecurity from pg_class where oid = 'public.strategy_version_confirmations'::regclass) then
    raise exception '0022 self-check: RLS is not enabled on strategy_version_confirmations';
  end if;

  select string_agg(format('%s %s (expected %s)', r, p, e), '; ') into v_bad
  from (values
    ('anon', 'SELECT', false), ('anon', 'INSERT', false), ('anon', 'UPDATE', false),
    ('anon', 'DELETE', false), ('anon', 'TRUNCATE', false),
    ('authenticated', 'SELECT', true), ('authenticated', 'INSERT', false),
    ('authenticated', 'UPDATE', false), ('authenticated', 'DELETE', false),
    ('authenticated', 'TRUNCATE', false)) m(r, p, e)
  where has_table_privilege(r, 'public.strategy_version_confirmations', p) <> e;
  if v_bad is not null then
    raise exception '0022 self-check: table privileges not as intended: %', v_bad;
  end if;

  select string_agg(e.tgname, ', ') into v_bad
  from (values
    ('confirmation_immutable',         'public.strategy_version_confirmations', 'public.confirmation_immutable()',           19),
    ('confirmation_cascade_only',      'public.strategy_version_confirmations', 'public.confirmation_cascade_only_delete()', 11),
    ('confirmation_no_truncate',       'public.strategy_version_confirmations', 'public.confirmation_no_truncate()',         34),
    ('backtests_require_confirmation', 'public.backtests',                      'public.backtests_require_confirmation()',   7)
  ) e(tgname, tbl, fn, tgtype)
  where not exists (select 1 from pg_trigger t
                    where t.tgname = e.tgname and t.tgrelid = e.tbl::regclass and not t.tgisinternal
                      and t.tgfoid = to_regprocedure(e.fn) and t.tgtype = e.tgtype and t.tgenabled = 'O');
  if v_bad is not null then
    raise exception '0022 self-check: triggers missing, disabled or wired differently: %', v_bad;
  end if;

  select string_agg(f, ', ') into v_bad
  from (values ('public.confirmation_immutable()'), ('public.confirmation_cascade_only_delete()'),
               ('public.confirmation_no_truncate()'), ('public.backtests_require_confirmation()'),
               ('public.confirm_strategy_version(uuid,jsonb,jsonb)')) x(f)
  left join pg_proc p on p.oid = to_regprocedure(x.f)
  where p.oid is null
     or not coalesce(p.proconfig @> array['search_path=""'], false)
     or has_function_privilege('anon', p.oid, 'EXECUTE')
     or exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
                where a.grantee = 0 and a.privilege_type = 'EXECUTE')
     or (has_function_privilege('authenticated', p.oid, 'EXECUTE')
         <> (x.f = 'public.confirm_strategy_version(uuid,jsonb,jsonb)'));
  if v_bad is not null then
    raise exception '0022 self-check: function wiring or EXECUTE grants not as intended: %', v_bad;
  end if;
end;
$$;
