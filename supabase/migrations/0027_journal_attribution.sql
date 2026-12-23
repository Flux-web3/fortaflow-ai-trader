-- ===========================================================================
-- 0027 — SPR-08 (FFB-014..017): exact-version trade attribution, explicit trade times,
-- idempotent CSV import batches and an append-only journal event log.
--
-- Numbered 0027 and independent of 0025 (PR #34, unmerged) and 0026 (VIE alerts): it
-- touches only journal_entries and the three tables it creates, and reads
-- strategies / strategy_versions / strategy_version_confirmations (0001-0024). It applies
-- cleanly on 0024 alone and on 0024 + 0026; tests/sql/journal_attribution_rollback_parity.sql
-- runs at both.
--
-- ADDITIVE ONLY. New nullable columns, new tables, new functions and triggers. No existing
-- row is rewritten: every new column is NULL on existing rows, and NULL satisfies every
-- new constraint. Existing journal reads (JOURNAL_ENTRY_COLUMNS) and writes do not name a
-- 0027 column, so the app works identically with or without this migration while
-- VITE_JOURNAL_ATTRIBUTION_UI_ENABLED is off.
--
-- WHAT IS HERE
--   journal_entries (new columns)
--     strategy_version_id   exact confirmed version the trade was taken under (§2)
--     entered_local / exited_local   wall-clock times as written or typed (no zone)
--     time_zone_kind / time_zone     how those wall-clock times are to be read (§3)
--     entered_at / exited_at         UTC instants DERIVED by the database from the above
--     entered_offset_seconds / exited_offset_seconds   the UTC offset that applied
--     actual_risk_pct       the risk the trader actually took (0001's risk_pct defaults to
--                           0 and cannot tell "not recorded" from a value, see FFB-017)
--     stop_price            the initial protective stop, on the loss side of entry
--     import_batch_id / import_row_fingerprint   CSV provenance (§5)
--   journal_import_batches   one row per committed CSV import (owner may read)
--   journal_import_rows      one row per source line of a committed import (owner may read)
--   journal_entry_events     append-only event log of every journal row change (owner may read)
--
--   Functions
--     journal_resolve_local_time   wall-clock + zone -> UTC instant, refusing DST gaps and
--                                  repeated (ambiguous) local times (§3)
--     journal_attribution_problem  why an attribution is invalid, or NULL (§2)
--     journal_entries_guard        BEFORE INSERT/UPDATE trigger: provenance, times, attribution
--     journal_entries_log          AFTER INSERT/UPDATE/DELETE trigger: writes the event log
--     journal_append_only          BEFORE UPDATE/DELETE trigger on the three new tables
--     journal_no_truncate          BEFORE TRUNCATE trigger on the three new tables
--     journal_row_source_hash      canonical hash of one CSV row's cells (§5)
--     import_journal_batch         the only way a CSV import with identity is written (§5)
--
-- §1 OWNERSHIP AND STRATEGY: two composite foreign keys from journal_entries onto keys
--    that already exist: (strategy_version_id, user_id) -> strategy_versions (id, user_id)
--    proves the same user; (strategy_version_id, strategy_id) -> strategy_versions
--    (id, strategy_id) (0023's strategy_versions_id_strategy_id_key) proves the same
--    strategy. A version without a strategy is refused by the guard, because MATCH SIMPLE
--    would skip the second key when strategy_id is NULL.
--
-- §2 CONFIRMED WHEN THE TRADE WAS TAKEN. An attribution is accepted only when, for the
--    version V and the row's derived entered_at T:
--      a confirmation row exists for V and the same user (0022; written only by
--      confirm_strategy_version, confirmed_at is the server's now() and immutable);
--      its definition_md5 equals V's generated definition_md5 (0023);
--      confirmed_at <= T.
--    Otherwise the write is refused (55000), on every path: PostgREST, the import RPC,
--    service_role. The trade time itself is what the trader or the broker file says it
--    was: the database proves ordering against that stated time, not that it is true.
--
-- §3 TIMES. A wall-clock time is never read without an explicit zone:
--      iana          an IANA zone name (e.g. Europe/Athens for broker server time)
--      fixed-offset  '+HH:MM' / '-HH:MM', within +/-14:00
--      utc           the trader declared UTC
--      source-offset the CSV cell carried its own offset (stored per timestamp)
--    For iana, a local time that does not exist (spring-forward gap) or exists twice
--    (fall-back repeat) is REFUSED, never resolved silently. See journal_resolve_local_time
--    for the method and the tzdata property it rests on.
--
-- §4 EVENTS. journal_entry_events is written only by the AFTER trigger (SECURITY DEFINER);
--    API roles may only SELECT their own rows. Rows cannot be updated, deleted or
--    truncated; they are removed only when the owning account is deleted (auth.users
--    cascade). They outlive the journal entry they describe (owner decision, SPR-08):
--    deleting an entry writes a 'deleted' event holding its last state.
--
-- §5 CSV IDENTITY. See import_journal_batch.
-- ===========================================================================

-- ---------------------------------------------------------------------------
-- 1. journal_entries: new columns and constraints
-- ---------------------------------------------------------------------------
alter table public.journal_entries
  add column strategy_version_id uuid,
  add column entered_local timestamp,
  add column exited_local timestamp,
  add column time_zone_kind text,
  add column time_zone text,
  add column entered_at timestamptz,
  add column exited_at timestamptz,
  add column entered_offset_seconds integer,
  add column exited_offset_seconds integer,
  add column actual_risk_pct numeric(6, 3),
  add column stop_price numeric(18, 6),
  add column import_batch_id uuid,
  add column import_row_fingerprint text;

alter table public.journal_entries
  add constraint journal_entries_time_zone_kind_check
    check (time_zone_kind is null or time_zone_kind in ('iana', 'fixed-offset', 'utc', 'source-offset')),
  add constraint journal_entries_time_zone_check
    check (time_zone is null or char_length(time_zone) between 1 and 64),
  -- A wall-clock time is meaningless without the zone it was read in.
  add constraint journal_entries_local_time_needs_zone_check
    check ((entered_local is null and exited_local is null) or time_zone_kind is not null),
  add constraint journal_entries_offsets_check
    check (coalesce(abs(entered_offset_seconds), 0) <= 50400 and coalesce(abs(exited_offset_seconds), 0) <= 50400),
  add constraint journal_entries_exit_after_entry_check
    check (entered_at is null or exited_at is null or exited_at >= entered_at),
  add constraint journal_entries_actual_risk_pct_check
    check (actual_risk_pct is null or (actual_risk_pct > 0 and actual_risk_pct <= 100)),
  -- An INITIAL protective stop sits on the loss side of entry. A stop at or past entry is
  -- not a protective stop and would make every stop-distance comparison meaningless.
  add constraint journal_entries_stop_side_check
    check (
      stop_price is null
      or (stop_price > 0 and (
        (direction = 'long' and stop_price < entry_price)
        or (direction = 'short' and stop_price > entry_price)))
    ),
  add constraint journal_entries_import_fingerprint_check
    check (import_row_fingerprint is null or import_row_fingerprint ~ '^[0-9a-f]{64}$'),
  add constraint journal_entries_import_pair_check
    check ((import_batch_id is null) = (import_row_fingerprint is null)),
  add constraint journal_entries_version_owner_fkey
    foreign key (strategy_version_id, user_id)
    references public.strategy_versions (id, user_id)
    on delete set null (strategy_version_id),
  add constraint journal_entries_version_strategy_fkey
    foreign key (strategy_version_id, strategy_id)
    references public.strategy_versions (id, strategy_id)
    on delete set null (strategy_version_id);

create index journal_entries_strategy_version_id_idx
  on public.journal_entries (strategy_version_id) where strategy_version_id is not null;
create index journal_entries_import_batch_id_idx
  on public.journal_entries (import_batch_id) where import_batch_id is not null;
create index journal_entries_user_entered_at_idx
  on public.journal_entries (user_id, entered_at desc) where entered_at is not null;
-- Source-row identity: one journal row per user per fingerprint (§5).
create unique index journal_entries_import_fingerprint_key
  on public.journal_entries (user_id, import_row_fingerprint) where import_row_fingerprint is not null;

-- ---------------------------------------------------------------------------
-- 2. Import batches and rows
-- ---------------------------------------------------------------------------
create table public.journal_import_batches (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users (id) on delete cascade,
  -- SHA-256 of the uploaded bytes (BOM included, nothing else changed). Identifies the
  -- FILE; the name is only a label, so a renamed copy has the same hash.
  file_sha256      text not null check (file_sha256 ~ '^[0-9a-f]{64}$'),
  file_name        text not null check (char_length(file_name) between 1 and 255),
  byte_size        integer not null check (byte_size between 1 and 10485760),
  -- The ticket namespace: broker tickets are unique within one account only.
  account_label    text not null check (char_length(btrim(account_label)) between 1 and 80),
  broker_profile   text check (broker_profile is null or char_length(broker_profile) <= 80),
  mapping          jsonb not null check (jsonb_typeof(mapping) = 'object'),
  date_order       text not null check (date_order in ('dmy', 'mdy', 'year-first')),
  time_zone_kind   text not null check (time_zone_kind in ('iana', 'fixed-offset', 'utc')),
  time_zone        text not null check (char_length(time_zone) between 1 and 64),
  strategy_id      uuid,
  strategy_version_id uuid,
  row_count        integer not null check (row_count between 1 and 5000),
  imported_count   integer,
  already_count    integer,
  skipped_count    integer,
  rejected_count   integer,
  attributed_count integer,
  created_at       timestamptz not null default now(),
  unique (id, user_id)
);
create index journal_import_batches_user_idx on public.journal_import_batches (user_id, created_at desc);
create index journal_import_batches_sha_idx on public.journal_import_batches (user_id, file_sha256);

alter table public.journal_entries
  add constraint journal_entries_import_batch_fkey
    foreign key (import_batch_id, user_id) references public.journal_import_batches (id, user_id);

create table public.journal_import_rows (
  batch_id     uuid not null,
  user_id      uuid not null,
  row_number   integer not null check (row_number > 0),
  raw_cells    text[] not null,
  key_scheme   text not null check (key_scheme in ('ticket', 'row')),
  source_key   text not null,
  occurrence   integer not null check (occurrence > 0),
  fingerprint  text not null check (fingerprint ~ '^[0-9a-f]{64}$'),
  disposition  text not null check (disposition in (
                 'imported', 'override-imported', 'possible-duplicate-imported',
                 'already-imported', 'possible-duplicate-skipped', 'rejected', 'not-a-trade')),
  entry_id     uuid,
  reason       text,
  attribution  text,
  primary key (batch_id, row_number),
  foreign key (batch_id, user_id) references public.journal_import_batches (id, user_id) on delete cascade
);

-- ---------------------------------------------------------------------------
-- 3. The event log
-- ---------------------------------------------------------------------------
create table public.journal_entry_events (
  -- Random, not a counter: owners read this column, and a shared sequence would show them
  -- how many events every other account writes. seq orders one entry's events.
  id           uuid primary key default gen_random_uuid(),
  user_id      uuid not null references auth.users (id) on delete cascade,
  -- No foreign key: events outlive the entry (§4).
  entry_id     uuid not null,
  seq          integer not null check (seq > 0),
  event_type   text not null check (event_type in (
                 'created', 'corrected', 'attributed', 'unattributed', 'reattributed', 'deleted')),
  actor        uuid,
  actor_role   text not null,
  reason       text,
  batch_id     uuid,
  -- Full row for created / deleted; {column: {old, new}} for every update event.
  snapshot     jsonb,
  changes      jsonb,
  occurred_at  timestamptz not null default now(),
  unique (user_id, entry_id, seq),
  check ((event_type in ('created', 'deleted')) = (snapshot is not null)),
  check ((event_type in ('created', 'deleted')) = (changes is null))
);
create index journal_entry_events_user_idx on public.journal_entry_events (user_id, occurred_at desc);

-- ---------------------------------------------------------------------------
-- 4. Row-level security and privileges
-- ---------------------------------------------------------------------------
alter table public.journal_import_batches enable row level security;
alter table public.journal_import_rows enable row level security;
alter table public.journal_entry_events enable row level security;

create policy "read own rows" on public.journal_import_batches
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "read own rows" on public.journal_import_rows
  for select to authenticated using ((select auth.uid()) = user_id);
create policy "read own rows" on public.journal_entry_events
  for select to authenticated using ((select auth.uid()) = user_id);

-- Supabase's default privileges grant everything on new tables to anon and authenticated.
-- These three are written only by SECURITY DEFINER code.
revoke all on public.journal_import_batches, public.journal_import_rows, public.journal_entry_events
  from public, anon, authenticated;
grant select on public.journal_import_batches, public.journal_import_rows, public.journal_entry_events
  to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Times: wall clock + zone -> instant
-- ---------------------------------------------------------------------------
-- '+HH:MM' / '-HH:MM' -> seconds, or NULL if malformed or outside +/-14:00.
-- Parsed by hand: a POSIX string handed to AT TIME ZONE ('UTC+3') means three hours WEST.
create or replace function public.journal_parse_offset(p text)
returns integer
language sql
immutable
set search_path = ''
as $$
  select case
    when p ~ '^[+-](0[0-9]|1[0-4]):[0-5][0-9]$'
     and (substr(p, 2, 2)::int * 60 + substr(p, 5, 2)::int) <= 840
    then (case when left(p, 1) = '-' then -1 else 1 end)
         * (substr(p, 2, 2)::int * 3600 + substr(p, 5, 2)::int * 60)
  end;
$$;

-- An IANA region/city name Postgres knows. Etc/ zones are excluded because their signs are
-- inverted (Etc/GMT+3 is UTC-3), which is exactly the silent misreading §3 forbids;
-- abbreviations and POSIX strings are excluded by the pattern.
create or replace function public.journal_valid_zone(p text)
returns boolean
language plpgsql
stable
set search_path = ''
as $$
declare v timestamp;
begin
  if p is null or p !~ '^[A-Za-z]+(/[A-Za-z0-9_+-]+)+$' or p ~ '^Etc/' then
    return false;
  end if;
  v := pg_catalog.now() at time zone p;
  return true;
exception when invalid_parameter_value then
  return false;
end;
$$;

-- Resolves one wall-clock time. Returns (instant, offset_seconds, problem); problem is NULL
-- on success and a stable code otherwise. Never raises for bad input, so a CSV row can be
-- rejected on its own; the trigger raises on any problem.
--
-- METHOD FOR iana (proves both DST cases, it does not sample):
--   Every instant t whose local time in zone Z is L satisfies t = L - off(t), and every
--   offset is within +/-14h (max |offset| in the database's tzdata is 50400 s), so t lies
--   in W = [L-14h, L+14h] (L read as if UTC). In the tzdata this database uses
--   (2026f, measured over 1900-2100 by docs/journal/attribution.md §Time method), no zone
--   holds an offset for less than 601200 s (~7 days), so W, and the wider
--   [L-24h, L+24h], contain at most ONE offset change. The offsets attained in W are
--   therefore exactly off(L-24h) and off(L+24h). The candidates are L - off(L-24h) and
--   L - off(L+24h); each is kept only if converting it back gives L.
--     two distinct survivors -> the local time occurs twice (fall-back repeat): AMBIGUOUS
--     no survivor            -> the local time is skipped (spring-forward gap): NONEXISTENT
--     one survivor           -> the unique instant.
--   Fail-closed guard: if off(L) differs from both neighbours, the zone changed offset
--   twice within 48 h here, the premise does not hold, and the time is refused.
create or replace function public.journal_resolve_local_time(
  p_local timestamp, p_kind text, p_zone text, p_source_offset_seconds integer
)
returns table (instant timestamptz, offset_seconds integer, problem text)
language plpgsql
stable
set search_path = ''
as $$
declare
  v_lu timestamptz;
  v_o_before interval;
  v_o_after interval;
  v_o_at interval;
  v_c1 timestamptz;
  v_c2 timestamptz;
  v_ok1 boolean;
  v_ok2 boolean;
  v_secs integer;
begin
  if p_local is null then
    return query select null::timestamptz, null::integer, null::text; return;
  end if;
  if p_local < timestamp '1970-01-01' or p_local >= timestamp '2100-01-01' then
    return query select null::timestamptz, null::integer, 'time-out-of-range'::text; return;
  end if;
  v_lu := p_local at time zone 'UTC';

  if p_kind = 'utc' then
    if p_zone is distinct from 'UTC' then
      return query select null::timestamptz, null::integer, 'zone-invalid'::text; return;
    end if;
    return query select v_lu, 0, null::text; return;

  elsif p_kind = 'fixed-offset' then
    v_secs := public.journal_parse_offset(p_zone);
    if v_secs is null then
      return query select null::timestamptz, null::integer, 'zone-invalid'::text; return;
    end if;
    return query select v_lu - make_interval(secs => v_secs), v_secs, null::text; return;

  elsif p_kind = 'source-offset' then
    if p_source_offset_seconds is null or abs(p_source_offset_seconds) > 50400 then
      return query select null::timestamptz, null::integer, 'offset-invalid'::text; return;
    end if;
    return query select v_lu - make_interval(secs => p_source_offset_seconds), p_source_offset_seconds, null::text;
    return;

  elsif p_kind = 'iana' then
    if not public.journal_valid_zone(p_zone) then
      return query select null::timestamptz, null::integer, 'zone-invalid'::text; return;
    end if;
    v_o_before := ((v_lu - interval '24 hours') at time zone p_zone) - ((v_lu - interval '24 hours') at time zone 'UTC');
    v_o_after  := ((v_lu + interval '24 hours') at time zone p_zone) - ((v_lu + interval '24 hours') at time zone 'UTC');
    v_o_at     := (v_lu at time zone p_zone) - (v_lu at time zone 'UTC');
    if v_o_at <> v_o_before and v_o_at <> v_o_after then
      return query select null::timestamptz, null::integer, 'zone-rules-unstable'::text; return;
    end if;
    v_c1 := v_lu - v_o_before;
    v_c2 := v_lu - v_o_after;
    v_ok1 := (v_c1 at time zone p_zone) = p_local;
    v_ok2 := (v_c2 at time zone p_zone) = p_local;
    if v_ok1 and v_ok2 and v_c1 <> v_c2 then
      return query select null::timestamptz, null::integer, 'local-time-ambiguous'::text; return;
    elsif not v_ok1 and not v_ok2 then
      return query select null::timestamptz, null::integer, 'local-time-nonexistent'::text; return;
    elsif v_ok1 then
      return query select v_c1, extract(epoch from v_o_before)::integer, null::text; return;
    else
      return query select v_c2, extract(epoch from v_o_after)::integer, null::text; return;
    end if;
  end if;

  return query select null::timestamptz, null::integer, 'zone-kind-invalid'::text;
end;
$$;

-- ---------------------------------------------------------------------------
-- 6. Attribution validity (§2)
-- ---------------------------------------------------------------------------
-- NULL when version p_version may be attributed to a trade of p_user under strategy
-- p_strategy entered at p_entered_at; otherwise a stable reason code.
-- Another user's version and a version that does not exist are the SAME answer
-- ('version-not-found'), whoever asks: SECURITY INVOKER lets RLS hide it from an API role,
-- and the user_id condition hides it from callers RLS does not bind (import_journal_batch
-- runs as the owner). It is the first check, so no later code can tell the two apart.
create or replace function public.journal_attribution_problem(
  p_user uuid, p_version uuid, p_strategy uuid, p_entered_at timestamptz
)
returns text
language plpgsql
stable
set search_path = ''
as $$
declare
  v_version record;
  v_conf record;
begin
  if p_version is null then return null; end if;
  select v.strategy_id, v.definition_md5 into v_version
  from public.strategy_versions v where v.id = p_version and v.user_id = p_user;
  if not found then return 'version-not-found'; end if;
  if p_strategy is null then return 'no-strategy'; end if;
  if v_version.strategy_id <> p_strategy then return 'version-other-strategy'; end if;
  if p_entered_at is null then return 'no-entry-time'; end if;
  select c.confirmed_at, c.definition_md5 into v_conf
  from public.strategy_version_confirmations c
  where c.strategy_version_id = p_version and c.user_id = p_user;
  if not found then return 'version-not-confirmed'; end if;
  if v_conf.definition_md5 is distinct from v_version.definition_md5 then
    return 'confirmation-definition-mismatch';
  end if;
  if v_conf.confirmed_at > p_entered_at then return 'confirmed-after-entry'; end if;
  return null;
end;
$$;

-- ---------------------------------------------------------------------------
-- 7. BEFORE trigger: provenance, derived times, attribution
-- ---------------------------------------------------------------------------
create or replace function public.journal_entries_guard()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_in_rpc boolean := coalesce(current_setting('fortaflow.journal_import', true), '') = 'rpc';
  v_entered record;
  v_exited record;
  v_problem text;
begin
  -- Provenance never changes after insert. provider_account_id may only be cleared (its
  -- FK is ON DELETE SET NULL); the external position id stays as the record of origin.
  if tg_op = 'UPDATE' then
    if new.source is distinct from old.source
       or new.import_batch_id is distinct from old.import_batch_id
       or new.import_row_fingerprint is distinct from old.import_row_fingerprint
       or new.provider_position_external_id is distinct from old.provider_position_external_id
       or (new.provider_account_id is distinct from old.provider_account_id and new.provider_account_id is not null)
    then
      -- user_id is not listed: moving a row off its owner is already refused by 0016's
      -- composite foreign keys (23503), which tests/sql/parent_ownership.sql asserts.
      raise exception 'journal provenance (source, import batch, row fingerprint, provider ids) cannot be changed'
        using errcode = '55000';
    end if;
  elsif (new.import_batch_id is not null or new.import_row_fingerprint is not null) and not v_in_rpc then
    -- The fingerprint is computed by import_journal_batch from the raw cells. A client
    -- cannot write one directly, so it cannot pre-claim or forge a source-row identity.
    raise exception 'import provenance is written only by import_journal_batch'
      using errcode = '42501';
  end if;

  -- Times. entered_at / exited_at / offsets / traded_at are DERIVED from the wall-clock
  -- values and the zone; whatever a client sent for them is replaced.
  if new.entered_local is null and new.exited_local is null then
    if new.entered_at is not null or new.exited_at is not null then
      raise exception 'entered_at and exited_at are derived from entered_local / exited_local and a time zone'
        using errcode = '22023';
    end if;
    new.entered_offset_seconds := null;
    new.exited_offset_seconds := null;
  else
    if new.time_zone_kind is null then
      raise exception 'a trade time needs an explicit time zone' using errcode = '22023';
    end if;
    select * into v_entered from public.journal_resolve_local_time(
      new.entered_local, new.time_zone_kind, new.time_zone,
      case when new.time_zone_kind = 'source-offset' then new.entered_offset_seconds end);
    if v_entered.problem is not null then
      raise exception 'entry time %: %', new.entered_local, v_entered.problem
        using errcode = '22007', hint = v_entered.problem;
    end if;
    select * into v_exited from public.journal_resolve_local_time(
      new.exited_local, new.time_zone_kind, new.time_zone,
      case when new.time_zone_kind = 'source-offset' then new.exited_offset_seconds end);
    if v_exited.problem is not null then
      raise exception 'exit time %: %', new.exited_local, v_exited.problem
        using errcode = '22007', hint = v_exited.problem;
    end if;
    new.entered_at := v_entered.instant;
    new.entered_offset_seconds := v_entered.offset_seconds;
    new.exited_at := v_exited.instant;
    new.exited_offset_seconds := v_exited.offset_seconds;
    -- traded_at keeps its 0001 meaning: when the result was known (exit), else entry.
    new.traded_at := coalesce(v_exited.instant, v_entered.instant);
  end if;

  -- A version needs its strategy. When the strategy link is removed (the trader cleared
  -- it, or the strategy was deleted and 0016's FK set it NULL), the attribution goes with
  -- it; the AFTER trigger records why.
  if new.strategy_version_id is not null and new.strategy_id is null then
    if tg_op = 'UPDATE' and old.strategy_id is not null then
      new.strategy_version_id := null;
    else
      raise exception 'a strategy version can only be attributed together with its strategy'
        using errcode = '55000', hint = 'no-strategy';
    end if;
  end if;

  if new.strategy_version_id is not null and (
       tg_op = 'INSERT'
       or new.strategy_version_id is distinct from old.strategy_version_id
       or new.strategy_id is distinct from old.strategy_id
       or new.entered_at is distinct from old.entered_at
  ) then
    v_problem := public.journal_attribution_problem(new.user_id, new.strategy_version_id, new.strategy_id, new.entered_at);
    if v_problem is not null then
      raise exception 'this trade cannot be attributed to that strategy version: %', v_problem
        using errcode = '55000', hint = v_problem;
    end if;
  end if;

  return new;
end;
$$;

create trigger journal_entries_guard
  before insert or update on public.journal_entries
  for each row execute function public.journal_entries_guard();

-- ---------------------------------------------------------------------------
-- 8. AFTER trigger: the event log (§4)
-- ---------------------------------------------------------------------------
create or replace function public.journal_entries_log()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.journal_entries;
  v_seq integer;
  v_type text;
  v_changes jsonb;
  v_reason text;
  v_actor uuid := auth.uid();
  v_role text := coalesce(nullif(current_setting('request.jwt.claim.role', true), ''),
                          nullif((nullif(current_setting('request.jwt.claims', true), '')::jsonb) ->> 'role', ''),
                          current_user::text);
begin
  v_row := case when tg_op = 'DELETE' then old else new end;

  if tg_op = 'DELETE' then
    -- Account deletion: auth.users is already gone and its cascade removes the log too.
    if not exists (select 1 from auth.users u where u.id = old.user_id) then
      return old;
    end if;
    v_type := 'deleted';
  elsif tg_op = 'INSERT' then
    v_type := 'created';
  else
    select jsonb_object_agg(n.key, jsonb_build_object('old', o.value, 'new', n.value))
      into v_changes
    from jsonb_each(to_jsonb(new)) n
    join jsonb_each(to_jsonb(old)) o on o.key = n.key
    where n.value is distinct from o.value;
    if v_changes is null then
      return new;
    end if;
    if old.strategy_version_id is null and new.strategy_version_id is not null then
      v_type := 'attributed';
    elsif old.strategy_version_id is not null and new.strategy_version_id is null then
      v_type := 'unattributed';
      if not exists (select 1 from public.strategies s where s.id = old.strategy_id) then
        v_reason := 'strategy-deleted';
      elsif not exists (select 1 from public.strategy_versions v where v.id = old.strategy_version_id) then
        v_reason := 'version-deleted';
      elsif new.strategy_id is null then
        v_reason := 'strategy-cleared';
      else
        v_reason := 'cleared';
      end if;
    elsif old.strategy_version_id is distinct from new.strategy_version_id then
      v_type := 'reattributed';
    else
      v_type := 'corrected';
    end if;
  end if;

  -- Per user: this function bypasses RLS, and events outlive their entry. Counting another
  -- account's events for a reused entry id would disclose that the entry had existed.
  select coalesce(max(e.seq), 0) + 1 into v_seq
  from public.journal_entry_events e where e.user_id = v_row.user_id and e.entry_id = v_row.id;

  insert into public.journal_entry_events
    (user_id, entry_id, seq, event_type, actor, actor_role, reason, batch_id, snapshot, changes)
  values (
    v_row.user_id, v_row.id, v_seq, v_type, v_actor, v_role, v_reason, v_row.import_batch_id,
    case when v_type in ('created', 'deleted') then to_jsonb(v_row) end,
    case when v_type in ('created', 'deleted') then null else v_changes end
  );

  return case when tg_op = 'DELETE' then old else new end;
end;
$$;

create trigger journal_entries_log
  after insert or update or delete on public.journal_entries
  for each row execute function public.journal_entries_log();

-- ---------------------------------------------------------------------------
-- 9. Append-only: the event log and the import record
-- ---------------------------------------------------------------------------
create or replace function public.journal_append_only()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    -- Only the auth.users cascade (account deletion) removes these rows.
    if not exists (select 1 from auth.users u where u.id = old.user_id) then
      return old;
    end if;
    raise exception '% is append-only: rows are removed only with the account', tg_table_name
      using errcode = '55000';
  end if;
  -- UPDATE: the import RPC fills a batch's counts once, inside its own transaction.
  if tg_table_name = 'journal_import_batches'
     and coalesce(current_setting('fortaflow.journal_import', true), '') = 'rpc' then
    if (to_jsonb(old) ->> 'imported_count') is null
       and (to_jsonb(new) - array['imported_count', 'already_count', 'skipped_count', 'rejected_count', 'attributed_count'])
         = (to_jsonb(old) - array['imported_count', 'already_count', 'skipped_count', 'rejected_count', 'attributed_count'])
    then
      return new;
    end if;
  end if;
  raise exception '% is append-only: rows cannot be changed', tg_table_name using errcode = '55000';
end;
$$;

create or replace function public.journal_no_truncate()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  raise exception 'TRUNCATE of % is not allowed: rows are removed only with the account', tg_table_name
    using errcode = '55000';
end;
$$;

create trigger journal_entry_events_append_only
  before update or delete on public.journal_entry_events
  for each row execute function public.journal_append_only();
create trigger journal_import_batches_append_only
  before update or delete on public.journal_import_batches
  for each row execute function public.journal_append_only();
create trigger journal_import_rows_append_only
  before update or delete on public.journal_import_rows
  for each row execute function public.journal_append_only();
create trigger journal_entry_events_no_truncate
  before truncate on public.journal_entry_events
  for each statement execute function public.journal_no_truncate();
create trigger journal_import_batches_no_truncate
  before truncate on public.journal_import_batches
  for each statement execute function public.journal_no_truncate();
create trigger journal_import_rows_no_truncate
  before truncate on public.journal_import_rows
  for each statement execute function public.journal_no_truncate();

-- ---------------------------------------------------------------------------
-- 10. CSV source-row identity and the import RPC (§5)
-- ---------------------------------------------------------------------------
-- Canonical hash of one row's cells: SHA-256 (hex) of
--   <cell count> U+001F <cell 1> U+001E <cell 2> U+001E ... <cell n>
-- each cell with leading/trailing space, tab, CR and LF removed. U+001E and U+001F are
-- refused inside cells (import_journal_batch), so the encoding is injective.
-- src/lib/journalAttribution/fingerprint.ts implements the same function; both are tested
-- against the same vectors.
create or replace function public.journal_row_source_hash(p_cells text[])
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(
    coalesce(cardinality(p_cells), 0)::text || chr(31) ||
    coalesce((select string_agg(btrim(coalesce(c, ''), E' \t\r\n'), chr(30) order by i)
              from unnest(p_cells) with ordinality as u(c, i)), ''),
    'UTF8')), 'hex');
$$;

create or replace function public.journal_import_fingerprint(p_source_key text, p_occurrence integer, p_override text)
returns text
language sql
immutable
set search_path = ''
as $$
  select encode(sha256(convert_to(
    'jfp1|' || p_source_key || '|' || p_occurrence::text || coalesce('|override|' || p_override, ''),
    'UTF8')), 'hex');
$$;

-- import_journal_batch(p_batch, p_rows, p_commit) -> jsonb
--
-- IDENTITY
--   Source key, per row:
--     ticket scheme  'ticket|' || account_label || '|' || ticket   (ticket column mapped
--                    and non-empty; account label lower-cased and trimmed)
--     row scheme     'row|' || account_label || '|' || journal_row_source_hash(cells)
--   Occurrence k: the row's rank among rows of the SAME source key in this file, by line.
--     Rows with the same key are byte-identical (row scheme), so k does not depend on row
--     order: a reordered file yields the same multiset of (key, k).
--     A ticket repeated inside one file is the same deal written twice: the first is used,
--     the others are rejected and reported (as the legacy importer does).
--   Fingerprint: journal_import_fingerprint(key, k, NULL). Not tied to the file or the
--     batch, so overlapping exports, renamed copies and re-imports match the rows already
--     imported. Unique per user (journal_entries_import_fingerprint_key).
--
-- DECISIONS (p_rows[i].decision; nothing is decided by default)
--   already-imported + 'import-as-new'  -> imported with fingerprint (key, k, batch id):
--                                          the trader says it is a different trade.
--   possible-duplicate + 'import'|'skip' -> a NEW identity whose values (instrument,
--     direction, entry, exit, P&L, trade time) equal a journal trade not claimed by
--     another row of this file. Typical cause: a re-export with different columns.
--   p_batch.acknowledge_same_file: the same bytes were imported before under another
--     account label.
--   p_batch.acknowledge_covered_period: row-scheme rows with new identities fall inside
--     the period already imported for this account label.
--   With p_commit and any required decision missing, nothing is written and status is
--   'needs-decision'.
--
-- ATOMICITY: one function call is one transaction. Any error writes nothing. A concurrent
--   import of the same rows loses the unique-index race row by row and reports those rows
--   'already-imported'.
--
-- LIMITS: 1..5000 rows, <= 200 cells per row, <= 4000 characters per cell, payload
--   <= 16 MB.
create or replace function public.import_journal_batch(p_batch jsonb, p_rows jsonb, p_commit boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_batch_id uuid := gen_random_uuid();
  v_account text;
  v_kind text;
  v_zone text;
  v_ticket_idx integer;
  v_strategy uuid;
  v_version uuid;
  v_strategy_name text := '';
  v_n integer;
  v_same_file jsonb;
  v_covered jsonb;
  v_needs boolean := false;
  v_result jsonb;
begin
  if v_uid is null then
    raise exception 'sign in to import trades' using errcode = '42501';
  end if;

  -- Batch metadata ------------------------------------------------------------
  if jsonb_typeof(p_batch) is distinct from 'object' or jsonb_typeof(p_rows) is distinct from 'array' then
    raise exception 'import payload malformed' using errcode = '22023';
  end if;
  if pg_column_size(p_rows) > 16777216 then
    raise exception 'import payload too large' using errcode = '54000';
  end if;
  v_n := jsonb_array_length(p_rows);
  if v_n < 1 or v_n > 5000 then
    raise exception 'an import holds 1 to 5000 rows; this one has %', v_n using errcode = '54000';
  end if;
  v_account := lower(btrim(coalesce(p_batch ->> 'account_label', '')));
  if char_length(v_account) not between 1 and 80 then
    raise exception 'an account label is required' using errcode = '22023';
  end if;
  v_kind := p_batch ->> 'time_zone_kind';
  v_zone := p_batch ->> 'time_zone';
  if v_kind not in ('iana', 'fixed-offset', 'utc')
     or (select problem from public.journal_resolve_local_time(timestamp '2000-01-15 12:00', v_kind, v_zone, null)) is not null
  then
    raise exception 'time zone not recognised: % %', v_kind, v_zone using errcode = '22023';
  end if;
  if coalesce(p_batch ->> 'date_order', '') not in ('dmy', 'mdy', 'year-first') then
    raise exception 'date order must be declared' using errcode = '22023';
  end if;
  if jsonb_typeof(p_batch -> 'mapping') is distinct from 'object' then
    raise exception 'column mapping missing' using errcode = '22023';
  end if;
  v_ticket_idx := nullif(p_batch -> 'mapping' ->> 'ticket', '')::integer;
  v_strategy := nullif(p_batch ->> 'strategy_id', '')::uuid;
  v_version := nullif(p_batch ->> 'strategy_version_id', '')::uuid;
  if v_strategy is not null then
    select s.name into v_strategy_name from public.strategies s where s.id = v_strategy and s.user_id = v_uid;
    if not found then
      raise exception 'strategy not found' using errcode = '42501';
    end if;
  end if;
  if v_version is not null and v_strategy is null then
    raise exception 'a strategy version needs its strategy' using errcode = '22023';
  end if;

  -- Rows ----------------------------------------------------------------------
  create temporary table if not exists pg_temp.jib_rows (
    row_number integer, cells text[], entry jsonb, decision text, skip_reason text, skip_benign boolean,
    key_scheme text, source_key text, occurrence integer, fingerprint text,
    kind text, zone text, entered_local timestamp, exited_local timestamp,
    entered_offset integer, exited_offset integer,
    entered_at timestamptz, exited_at timestamptz, traded_at timestamptz,
    disposition text, reason text, attribution text, entry_id uuid, duplicate_of uuid,
    primary key (row_number)
  ) on commit drop;
  create index if not exists jib_rows_fingerprint on pg_temp.jib_rows (fingerprint);
  truncate pg_temp.jib_rows;

  insert into pg_temp.jib_rows (row_number, cells, entry, decision, skip_reason, skip_benign)
  select (x ->> 'row_number')::integer,
         array(select jsonb_array_elements_text(x -> 'cells')),
         case when jsonb_typeof(x -> 'entry') = 'object' then x -> 'entry' end,
         nullif(x ->> 'decision', ''),
         x -> 'skip' ->> 'reason',
         coalesce((x -> 'skip' ->> 'benign')::boolean, false)
  from jsonb_array_elements(p_rows) x;

  if exists (select 1 from pg_temp.jib_rows where row_number is null or row_number < 1)
     or (select count(distinct row_number) from pg_temp.jib_rows) <> v_n then
    raise exception 'row numbers must be distinct positive integers' using errcode = '22023';
  end if;
  if exists (select 1 from pg_temp.jib_rows where cardinality(cells) > 200 or cardinality(cells) = 0) then
    raise exception 'a row holds 1 to 200 cells' using errcode = '54000';
  end if;
  if exists (select 1 from pg_temp.jib_rows, unnest(cells) c where char_length(c) > 4000 or c ~ '[\x1e\x1f]') then
    raise exception 'a cell is too long or holds a control separator' using errcode = '22023';
  end if;
  if exists (select 1 from pg_temp.jib_rows where decision is not null and decision not in ('import', 'skip', 'import-as-new')) then
    raise exception 'unknown decision' using errcode = '22023';
  end if;
  if exists (select 1 from pg_temp.jib_rows where entry is null and skip_reason is null) then
    raise exception 'each row needs an entry or a skip reason' using errcode = '22023';
  end if;

  -- Identity. Every UPDATE carries a WHERE clause, even one over all rows: PostgREST
  -- connections preload pg-safeupdate (authenticator's session_preload_libraries), which
  -- refuses an UPDATE without one.
  update pg_temp.jib_rows set
    key_scheme = case when v_ticket_idx is not null and btrim(coalesce(cells[v_ticket_idx + 1], '')) <> '' then 'ticket' else 'row' end
  where true;
  update pg_temp.jib_rows set source_key = case key_scheme
      when 'ticket' then 'ticket|' || v_account || '|' || lower(btrim(cells[v_ticket_idx + 1]))
      else 'row|' || v_account || '|' || public.journal_row_source_hash(cells) end
  where true;
  update pg_temp.jib_rows j set occurrence = o.k
  from (select row_number, row_number() over (partition by source_key order by row_number) k from pg_temp.jib_rows) o
  where o.row_number = j.row_number;
  update pg_temp.jib_rows set fingerprint = public.journal_import_fingerprint(source_key, occurrence, null)
  where true;

  -- Rows the client could not read, or that are not trades
  update pg_temp.jib_rows set disposition = case when skip_benign then 'not-a-trade' else 'rejected' end,
                      reason = left(skip_reason, 500)
  where entry is null;
  update pg_temp.jib_rows set disposition = 'rejected', reason = 'duplicate-ticket-in-file'
  where disposition is null and key_scheme = 'ticket' and occurrence > 1;

  -- Times: the row's own offsets if the cells carried them, else the declared zone.
  update pg_temp.jib_rows set
    kind = case when (entry ? 'entered_offset_seconds' and entry ->> 'entered_offset_seconds' is not null)
                  or (entry ? 'exited_offset_seconds' and entry ->> 'exited_offset_seconds' is not null)
                then 'source-offset' else v_kind end,
    entered_local = nullif(entry ->> 'entered_local', '')::timestamp,
    exited_local = nullif(entry ->> 'exited_local', '')::timestamp,
    entered_offset = nullif(entry ->> 'entered_offset_seconds', '')::integer,
    exited_offset = nullif(entry ->> 'exited_offset_seconds', '')::integer
  where disposition is null;
  update pg_temp.jib_rows set zone = case when kind = 'source-offset' then null else v_zone end where disposition is null;
  update pg_temp.jib_rows set disposition = 'rejected', reason = 'mixed-offsets'
  where disposition is null and kind = 'source-offset'
    and ((entered_local is not null and entered_offset is null) or (exited_local is not null and exited_offset is null));
  update pg_temp.jib_rows set disposition = 'rejected', reason = 'no-time'
  where disposition is null and entered_local is null and exited_local is null;

  update pg_temp.jib_rows j set entered_at = t.instant, entered_offset = t.offset_seconds,
                        disposition = case when t.problem is not null then 'rejected' end,
                        reason = case when t.problem is not null then 'entry-' || t.problem end
  from pg_temp.jib_rows j2 cross join lateral public.journal_resolve_local_time(j2.entered_local, j2.kind, j2.zone, j2.entered_offset) t
  where j.row_number = j2.row_number and j.disposition is null and j.entered_local is not null;
  update pg_temp.jib_rows j set exited_at = t.instant, exited_offset = t.offset_seconds,
                        disposition = case when t.problem is not null then 'rejected' end,
                        reason = case when t.problem is not null then 'exit-' || t.problem end
  from pg_temp.jib_rows j2 cross join lateral public.journal_resolve_local_time(j2.exited_local, j2.kind, j2.zone, j2.exited_offset) t
  where j.row_number = j2.row_number and j.disposition is null and j.exited_local is not null;
  update pg_temp.jib_rows set disposition = 'rejected', reason = 'exit-before-entry'
  where disposition is null and entered_at is not null and exited_at is not null and exited_at < entered_at;
  update pg_temp.jib_rows set traded_at = coalesce(exited_at, entered_at) where disposition is null;

  -- Already imported (identity match)
  update pg_temp.jib_rows j set disposition = case when j.decision = 'import-as-new' then 'override' else 'already-imported' end,
                        entry_id = e.id
  from public.journal_entries e
  where j.disposition is null and e.user_id = v_uid and e.import_row_fingerprint = j.fingerprint;
  update pg_temp.jib_rows set fingerprint = public.journal_import_fingerprint(source_key, occurrence, v_batch_id::text),
                      disposition = null, reason = 'import-as-new', entry_id = null
  where disposition = 'override';

  -- Possible duplicate: a NEW identity whose values equal a journal trade that no row of
  -- this file claims by identity. Not asked for rows the trader already declared new.
  update pg_temp.jib_rows j set duplicate_of = (
    select e.id from public.journal_entries e
    where e.user_id = v_uid
      and e.traded_at = j.traded_at
      and upper(e.instrument) = upper(btrim(j.entry ->> 'instrument'))
      and e.direction::text = j.entry ->> 'direction'
      and e.entry_price = (j.entry ->> 'entry_price')::numeric(18, 6)
      and e.exit_price = (j.entry ->> 'exit_price')::numeric(18, 6)
      and e.pnl = (j.entry ->> 'pnl')::numeric(14, 2)
      and (e.import_row_fingerprint is null
           or e.import_row_fingerprint not in (select c.fingerprint from pg_temp.jib_rows c where c.fingerprint is not null))
    order by e.created_at, e.id
    limit 1)
  where j.disposition is null and j.reason is distinct from 'import-as-new';
  update pg_temp.jib_rows set disposition = case decision
                        when 'import' then 'possible-duplicate-imported'
                        when 'skip' then 'possible-duplicate-skipped'
                        else 'possible-duplicate' end
  where disposition is null and duplicate_of is not null;
  if exists (select 1 from pg_temp.jib_rows where disposition = 'possible-duplicate') then
    v_needs := true;
  end if;

  -- Same bytes, other account label
  select coalesce(jsonb_agg(jsonb_build_object('batch_id', b.id, 'created_at', b.created_at,
                    'account_label', b.account_label, 'file_name', b.file_name) order by b.created_at), '[]'::jsonb)
    into v_same_file
  from public.journal_import_batches b
  where b.user_id = v_uid and b.file_sha256 = p_batch ->> 'file_sha256';
  if exists (select 1 from jsonb_array_elements(v_same_file) s where lower(btrim(s ->> 'account_label')) <> v_account)
     and not coalesce((p_batch ->> 'acknowledge_same_file')::boolean, false) then
    v_needs := true;
  end if;

  -- New row-scheme identities inside a period an earlier batch of this account label
  -- already covered (between that batch's first and last trade). A re-export in another
  -- column layout lands here even when no value matches exactly (e.g. re-rounded prices).
  select case when count(*) > 0 then jsonb_build_object('rows', count(*), 'from', min(j.traded_at), 'to', max(j.traded_at)) end
    into v_covered
  from pg_temp.jib_rows j
  where j.disposition is null and j.key_scheme = 'row'
    and exists (
      select 1
      from (select e.import_batch_id, min(e.traded_at) lo, max(e.traded_at) hi
            from public.journal_entries e
            join public.journal_import_batches b on b.id = e.import_batch_id and b.user_id = e.user_id
            where e.user_id = v_uid and lower(btrim(b.account_label)) = v_account
            group by e.import_batch_id) cov
      where j.traded_at between cov.lo and cov.hi);
  if v_covered is not null and not coalesce((p_batch ->> 'acknowledge_covered_period')::boolean, false) then
    v_needs := true;
  end if;

  update pg_temp.jib_rows set disposition = 'imported' where disposition is null;

  -- Attribution: refused rows import unattributed and say why (fail closed).
  -- Ownership is looked up once, not once per row, so its cost does not grow with the file.
  -- The caller gets 'version-not-found' whether the version is another user's or does not
  -- exist. Which one it was goes to the server log only (LOG is never sent to a client at
  -- the API's client_min_messages, and PostgREST does not relay messages).
  if v_version is not null then
    if exists (select 1 from public.strategy_versions v where v.id = v_version and v.user_id = v_uid) then
      update pg_temp.jib_rows set attribution = coalesce(
        public.journal_attribution_problem(v_uid, v_version, v_strategy, entered_at), 'attributed')
      where disposition in ('imported', 'possible-duplicate-imported');
    else
      update pg_temp.jib_rows set attribution = 'version-not-found'
      where disposition in ('imported', 'possible-duplicate-imported');
      raise log 'import_journal_batch: attribution refused: user=% version=% cause=%', v_uid, v_version,
        case when exists (select 1 from public.strategy_versions v where v.id = v_version)
          then 'owned-by-another-user' else 'no-such-version' end;
    end if;
  end if;

  if not p_commit or v_needs then
    select jsonb_build_object(
      'status', case when v_needs then 'needs-decision' else 'preview' end,
      'same_file_batches', v_same_file,
      'covered_period', v_covered,
      'rows', coalesce(jsonb_agg(jsonb_build_object(
        'row_number', row_number, 'key_scheme', key_scheme, 'occurrence', occurrence,
        'fingerprint', fingerprint, 'disposition', disposition, 'reason', reason,
        'entry_id', entry_id, 'duplicate_of', duplicate_of, 'attribution', attribution, 'traded_at', traded_at,
        'entered_at', entered_at, 'exited_at', exited_at) order by row_number), '[]'::jsonb))
      into v_result
    from pg_temp.jib_rows;
    return v_result;
  end if;

  -- Commit ----------------------------------------------------------------------
  perform set_config('fortaflow.journal_import', 'rpc', true);

  insert into public.journal_import_batches (id, user_id, file_sha256, file_name, byte_size, account_label,
    broker_profile, mapping, date_order, time_zone_kind, time_zone, strategy_id, strategy_version_id, row_count)
  values (v_batch_id, v_uid, p_batch ->> 'file_sha256', p_batch ->> 'file_name', (p_batch ->> 'byte_size')::integer,
    btrim(p_batch ->> 'account_label'), nullif(p_batch ->> 'broker_profile', ''), p_batch -> 'mapping',
    p_batch ->> 'date_order', v_kind, v_zone, v_strategy, v_version, v_n);

  with ins as (
    insert into public.journal_entries (
      user_id, strategy_id, strategy_name, strategy_version_id, traded_at, instrument, direction,
      entry_price, exit_price, position_size, r_multiple, pnl, outcome, session, notes, ai_review, source,
      entered_local, exited_local, time_zone_kind, time_zone, entered_offset_seconds, exited_offset_seconds,
      stop_price, import_batch_id, import_row_fingerprint)
    select
      v_uid, v_strategy, coalesce(v_strategy_name, ''),
      case when r.attribution = 'attributed' then v_version end,
      r.traded_at, upper(btrim(r.entry ->> 'instrument')), (r.entry ->> 'direction')::public.direction,
      (r.entry ->> 'entry_price')::numeric, (r.entry ->> 'exit_price')::numeric,
      coalesce((r.entry ->> 'position_size')::numeric, 0), coalesce((r.entry ->> 'r_multiple')::numeric, 0),
      (r.entry ->> 'pnl')::numeric,
      (case when (r.entry ->> 'pnl')::numeric > 0 then 'win' when (r.entry ->> 'pnl')::numeric < 0 then 'loss' else 'breakeven' end)::public.trade_outcome,
      (r.entry ->> 'session')::public.trading_session,
      left(coalesce(r.entry ->> 'notes', ''), 4000), left(coalesce(r.entry ->> 'ai_review', ''), 4000), 'import',
      r.entered_local, r.exited_local, r.kind, r.zone, r.entered_offset, r.exited_offset,
      nullif(r.entry ->> 'stop_price', '')::numeric, v_batch_id, r.fingerprint
    from pg_temp.jib_rows r
    where r.disposition in ('imported', 'possible-duplicate-imported')
    order by r.row_number
    on conflict (user_id, import_row_fingerprint) where import_row_fingerprint is not null do nothing
    returning id, import_row_fingerprint
  )
  update pg_temp.jib_rows j set entry_id = ins.id,
         disposition = case when j.reason = 'import-as-new' then 'override-imported' else j.disposition end
  from ins where ins.import_row_fingerprint = j.fingerprint;

  -- A row with no new entry lost the unique-index race to a concurrent import of the same
  -- source row: it is reported as already imported, pointing at the winner.
  update pg_temp.jib_rows j set disposition = 'already-imported', attribution = null, entry_id = e.id
  from public.journal_entries e
  where j.disposition in ('imported', 'possible-duplicate-imported') and j.entry_id is null
    and e.user_id = v_uid and e.import_row_fingerprint = j.fingerprint;

  insert into public.journal_import_rows (batch_id, user_id, row_number, raw_cells, key_scheme, source_key,
    occurrence, fingerprint, disposition, entry_id, reason, attribution)
  select v_batch_id, v_uid, row_number, cells, key_scheme, source_key, occurrence, fingerprint,
         disposition, entry_id, reason, attribution
  from pg_temp.jib_rows;

  update public.journal_import_batches set
    imported_count = (select count(*) from pg_temp.jib_rows where disposition in ('imported', 'override-imported', 'possible-duplicate-imported')),
    already_count = (select count(*) from pg_temp.jib_rows where disposition = 'already-imported'),
    skipped_count = (select count(*) from pg_temp.jib_rows where disposition in ('possible-duplicate-skipped', 'not-a-trade')),
    rejected_count = (select count(*) from pg_temp.jib_rows where disposition = 'rejected'),
    attributed_count = (select count(*) from pg_temp.jib_rows where attribution = 'attributed'
                          and disposition in ('imported', 'override-imported', 'possible-duplicate-imported'))
  where id = v_batch_id;

  perform set_config('fortaflow.journal_import', '', true);

  select jsonb_build_object(
    'status', 'committed',
    'batch_id', v_batch_id,
    'same_file_batches', v_same_file,
    'covered_period', v_covered,
    'rows', coalesce(jsonb_agg(jsonb_build_object(
      'row_number', row_number, 'key_scheme', key_scheme, 'occurrence', occurrence,
      'fingerprint', fingerprint, 'disposition', disposition, 'reason', reason,
      'entry_id', entry_id, 'duplicate_of', duplicate_of, 'attribution', attribution, 'traded_at', traded_at,
      'entered_at', entered_at, 'exited_at', exited_at) order by row_number), '[]'::jsonb))
    into v_result
  from pg_temp.jib_rows;
  return v_result;
end;
$$;

-- ---------------------------------------------------------------------------
-- 11. Function privileges (0017 convention: nothing in public is callable by default)
-- ---------------------------------------------------------------------------
revoke execute on function public.journal_parse_offset(text) from public, anon, authenticated;
revoke execute on function public.journal_valid_zone(text) from public, anon, authenticated;
revoke execute on function public.journal_resolve_local_time(timestamp, text, text, integer) from public, anon;
revoke execute on function public.journal_attribution_problem(uuid, uuid, uuid, timestamptz) from public, anon;
revoke execute on function public.journal_entries_guard() from public, anon, authenticated;
revoke execute on function public.journal_entries_log() from public, anon, authenticated;
revoke execute on function public.journal_append_only() from public, anon, authenticated;
revoke execute on function public.journal_no_truncate() from public, anon, authenticated;
revoke execute on function public.journal_row_source_hash(text[]) from public, anon, authenticated;
revoke execute on function public.journal_import_fingerprint(text, integer, text) from public, anon, authenticated;
revoke execute on function public.import_journal_batch(jsonb, jsonb, boolean) from public, anon;
-- The guard calls these under the writer's own role, so authenticated keeps EXECUTE.
grant execute on function public.journal_resolve_local_time(timestamp, text, text, integer) to authenticated;
grant execute on function public.journal_attribution_problem(uuid, uuid, uuid, timestamptz) to authenticated;
grant execute on function public.journal_parse_offset(text) to authenticated;
grant execute on function public.journal_valid_zone(text) to authenticated;
grant execute on function public.import_journal_batch(jsonb, jsonb, boolean) to authenticated;
