-- ---------------------------------------------------------------------------
-- 0005 — persist what onboarding asks for.
--
-- Run after 0004. Idempotent: every statement guards itself, so re-running it
-- on a project that already has these columns changes nothing.
--
-- Onboarding has always asked three questions — which markets, which style,
-- what risk per trade — and then dropped every answer on the floor. The values
-- lived in a `useState` on the page and were never sent anywhere; the only thing
-- that survived the last step was `onboarded = true`. Three columns fix that.
--
-- 1. profiles.markets
--    Multi-select, and now open-ended: picking "Others" reveals a field for
--    markets the six presets do not cover. That is the reason this is text[] and
--    not an enum — an enum would have to be migrated every time a user trades
--    something nobody anticipated, which is exactly the case the option exists
--    for. Free text is stored verbatim, trimmed and de-duplicated by the client.
--
-- 2. profiles.styles
--    Was single-select, is now multi-select, because the honest answer for most
--    people is more than one — the same trader scalps the open and swings the
--    weekly. "Hedging" is in the preset list for the same reason: it is a way of
--    holding risk rather than a holding period, so it is not mutually exclusive
--    with any of the other four and could never have been picked alongside them
--    while this was a radio group.
--
-- 3. profiles.risk_pct
--    The four presets (0.5 / 1 / 1.5 / 2) do not cover someone who risks 0.25%
--    or 3%, so "Other" now takes a typed number. Stored as a percentage, not a
--    fraction: 1.5 means 1.5%, matching journal_entries.risk_pct so the two can
--    be compared without a conversion nobody would remember.
--
--    The default of 1 is the most common answer and keeps the column non-null
--    for every account that signed up before this migration; it is not a claim
--    about anyone's real sizing.
-- ---------------------------------------------------------------------------

alter table public.profiles
  add column if not exists markets text[] not null default '{}';

alter table public.profiles
  add column if not exists styles text[] not null default '{}';

alter table public.profiles
  add column if not exists risk_pct numeric(6, 3) not null default 1;

-- A risk percentage outside (0, 100] is not a number this app can size a
-- position from, and the onboarding field is free text — so the database, not
-- the form, has the final say. Guarded because Postgres has no
-- `add constraint if not exists`.
do $$
begin
  if not exists (
    select 1 from pg_constraint
     where conrelid = 'public.profiles'::regclass
       and conname  = 'profiles_risk_pct_range'
  ) then
    alter table public.profiles
      add constraint profiles_risk_pct_range check (risk_pct > 0 and risk_pct <= 100);
  end if;
end $$;
