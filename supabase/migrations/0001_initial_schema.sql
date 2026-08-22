-- FortaFlow — initial database schema
-- Generated from src/lib/types/index.ts
--
-- HOW TO RUN THIS
--   1. Supabase dashboard -> SQL Editor -> New query
--   2. Paste this entire file
--   3. Click Run
--   It is safe to run once. Running it twice will error on "already exists" — that is
--   expected. To start over, run ../rollback/0001_rollback.sql first.
--
-- DESIGN NOTES
--   * 10 tables, not 25. Roughly half your TypeScript interfaces are *derived* —
--     DashboardSnapshot, AnalyticsSnapshot, StrategyDNAProfile, AdherenceTrendPoint,
--     ViolationSummary, RBucket, BacktestMetrics. Those are query results computed from
--     the tables below, not things you store. Storing them would mean keeping two copies
--     of the same truth in sync, which is how dashboards start disagreeing with reality.
--   * Nested arrays that are always read together with their parent are jsonb
--     (risk rules, conditions, equity curves). Things you filter, sort or aggregate
--     across get real tables and real columns (trades, journal entries, violations).
--   * Every table carries user_id and has Row Level Security enabled. Without RLS,
--     Supabase's API would let any logged-in user read everyone else's trades.

-- ---------------------------------------------------------------------------
-- 1. Enums — these mirror the TypeScript union types exactly, so Supabase's
--    type generator reproduces the same unions you already have.
-- ---------------------------------------------------------------------------

create type direction            as enum ('long', 'short');
create type strategy_status      as enum ('active', 'draft', 'archived', 'testing');
create type trading_session      as enum ('Asia', 'London', 'New York', 'Sydney');
create type timeframe            as enum ('M1', 'M5', 'M15', 'M30', 'H1', 'H4', 'D1', 'W1');
create type backtest_status      as enum ('queued', 'running', 'complete', 'failed');
create type alert_status         as enum ('active', 'triggered', 'paused', 'expired');
create type alert_channel        as enum ('push', 'email', 'in-app');
create type trade_outcome        as enum ('win', 'loss', 'breakeven');
create type adherence_category   as enum ('entry', 'risk', 'exit', 'session', 'condition');
create type robustness_band      as enum ('Robust', 'Moderately Robust', 'Fragile', 'Experimental', 'Overfit Risk');

-- Declared for completeness but not used by any column: per-scenario pass/warning/fail
-- lives inside stress_tests.results (jsonb). Keeping the type means that if you ever
-- promote scenario results to their own table, the vocabulary is already defined.
create type scenario_status      as enum ('pass', 'warning', 'fail');

-- ---------------------------------------------------------------------------
-- 2. profiles — your AuthUser, keyed to Supabase's built-in auth.users table.
--    You never insert into this directly; the trigger at the bottom does it
--    the moment someone signs up.
-- ---------------------------------------------------------------------------

create table profiles (
  id         uuid primary key references auth.users (id) on delete cascade,
  email      text not null,
  name       text not null default '',
  initials   text not null default '',
  onboarded  boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- ---------------------------------------------------------------------------
-- 3. strategies
--    entry_conditions / exit_conditions / actions / risk / stats are jsonb:
--    they are always loaded with the strategy and never queried across.
-- ---------------------------------------------------------------------------

create table strategies (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users (id) on delete cascade,
  name             text not null,
  description      text not null default '',
  market           text not null default '',
  instruments      text[] not null default '{}',
  timeframe        timeframe not null,
  sessions         trading_session[] not null default '{}',
  status           strategy_status not null default 'draft',
  tags             text[] not null default '{}',
  entry_conditions jsonb not null default '[]'::jsonb,  -- StrategyCondition[]
  exit_conditions  jsonb not null default '[]'::jsonb,  -- StrategyCondition[]
  actions          jsonb not null default '[]'::jsonb,  -- StrategyAction[]
  risk             jsonb not null default '{}'::jsonb,  -- RiskRules
  version          text not null default 'v1.0',
  stats            jsonb not null default '{}'::jsonb,  -- rolled-up live stats
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

-- Strategy.backtestIds and Strategy.alertIds are deliberately absent. They are
-- answered by querying backtests/alerts on strategy_id. Storing id arrays here
-- would be a second copy of the foreign keys, free to drift out of sync.

-- ---------------------------------------------------------------------------
-- 4. strategy_versions — append-only history. Your UI already promises
--    "Definitions are versioned, never overwritten".
-- ---------------------------------------------------------------------------

create table strategy_versions (
  id                  uuid primary key default gen_random_uuid(),
  strategy_id         uuid not null references strategies (id) on delete cascade,
  user_id             uuid not null references auth.users (id) on delete cascade,
  version             text not null,
  change_summary      text not null default '',
  win_rate_snapshot   numeric(6, 2),
  net_return_snapshot numeric(10, 2),
  created_at          timestamptz not null default now(),
  unique (strategy_id, version)
);

-- ---------------------------------------------------------------------------
-- 5. backtests
-- ---------------------------------------------------------------------------

create table backtests (
  id                  uuid primary key default gen_random_uuid(),
  user_id             uuid not null references auth.users (id) on delete cascade,
  strategy_id         uuid not null references strategies (id) on delete cascade,
  strategy_version    text not null default 'v1.0',
  instrument          text not null,
  timeframe           timeframe not null,
  period_start        date not null,
  period_end          date not null,
  initial_capital     numeric(14, 2) not null default 10000,
  risk_per_trade_pct  numeric(6, 3) not null default 1,
  status              backtest_status not null default 'queued',
  run_at              timestamptz not null default now(),
  metrics             jsonb not null default '{}'::jsonb,  -- BacktestMetrics
  equity_curve        jsonb not null default '[]'::jsonb,  -- EquityPoint[]
  r_distribution      jsonb not null default '[]'::jsonb,  -- RBucket[]
  session_breakdown   jsonb not null default '[]'::jsonb,
  ai_summary          text not null default '',
  created_at          timestamptz not null default now(),
  check (period_end >= period_start)
);

-- ---------------------------------------------------------------------------
-- 6. backtest_trades — a real table, not jsonb, because the DNA profile
--    aggregates these by hour, weekday, month, session and regime. You cannot
--    GROUP BY inside a jsonb blob without unnesting it on every query.
--    Note: `entry`/`exit` in TypeScript become entry_price/exit_price here —
--    clearer, and avoids arguing with SQL about the word "exit".
-- ---------------------------------------------------------------------------

create table backtest_trades (
  id          uuid primary key default gen_random_uuid(),
  backtest_id uuid not null references backtests (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  traded_at   timestamptz not null,
  instrument  text not null,
  direction   direction not null,
  entry_price numeric(18, 6) not null,
  exit_price  numeric(18, 6) not null,
  r_multiple  numeric(8, 3) not null,
  pnl         numeric(14, 2) not null,
  session     trading_session not null
);

-- ---------------------------------------------------------------------------
-- 7. alerts
--    strategy_id is nullable and uses ON DELETE SET NULL: deleting a strategy
--    should not silently delete the alerts you are still watching.
-- ---------------------------------------------------------------------------

create table alerts (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users (id) on delete cascade,
  strategy_id       uuid references strategies (id) on delete set null,
  name              text not null,
  instrument        text not null,
  timeframe         timeframe not null,
  status            alert_status not null default 'active',
  natural_language  text not null default '',
  conditions        jsonb not null default '[]'::jsonb,  -- AlertConditionState[]
  channels          alert_channel[] not null default '{in-app}',
  created_at        timestamptz not null default now(),
  last_checked_at   timestamptz,
  triggered_at      timestamptz
);

-- ---------------------------------------------------------------------------
-- 8. journal_entries — the real trades you logged.
-- ---------------------------------------------------------------------------

create table journal_entries (
  id                uuid primary key default gen_random_uuid(),
  user_id           uuid not null references auth.users (id) on delete cascade,
  strategy_id       uuid references strategies (id) on delete set null,
  traded_at         timestamptz not null,
  instrument        text not null,
  direction         direction not null,
  entry_price       numeric(18, 6) not null,
  exit_price        numeric(18, 6) not null,
  position_size     numeric(18, 6) not null default 0,
  risk_pct          numeric(6, 3) not null default 0,
  r_multiple        numeric(8, 3) not null default 0,
  pnl               numeric(14, 2) not null default 0,
  outcome           trade_outcome not null,
  session           trading_session not null,
  adherence_score   integer not null default 0,
  rules_followed    jsonb not null default '[]'::jsonb,  -- { rule, followed }[]
  notes             text not null default '',
  market_conditions text not null default '',
  ai_review         text not null default '',
  screenshot_path   text,   -- path in Supabase Storage, not a URL
  created_at        timestamptz not null default now(),
  check (adherence_score between 0 and 100)
);

-- ---------------------------------------------------------------------------
-- 9. trade_adherence — one row per journal entry, so entry_id IS the key.
-- ---------------------------------------------------------------------------

create table trade_adherence (
  entry_id        uuid primary key references journal_entries (id) on delete cascade,
  user_id         uuid not null references auth.users (id) on delete cascade,
  overall_score   integer not null default 0,
  entry_score     integer not null default 0,
  risk_score      integer not null default 0,
  exit_score      integer not null default 0,
  session_score   integer not null default 0,
  condition_score integer not null default 0,
  ai_explanation  text not null default '',
  created_at      timestamptz not null default now(),
  check (overall_score   between 0 and 100),
  check (entry_score     between 0 and 100),
  check (risk_score      between 0 and 100),
  check (exit_score      between 0 and 100),
  check (session_score   between 0 and 100),
  check (condition_score between 0 and 100)
);

-- ---------------------------------------------------------------------------
-- 10. adherence_violations — a real table because your Analytics page ranks
--     and sums these across every trade (ViolationSummary is a GROUP BY of it).
-- ---------------------------------------------------------------------------

create table adherence_violations (
  id          uuid primary key default gen_random_uuid(),
  entry_id    uuid not null references journal_entries (id) on delete cascade,
  user_id     uuid not null references auth.users (id) on delete cascade,
  category    adherence_category not null,
  type        text not null,
  rule        text not null default '',
  explanation text not null default '',
  r_cost      numeric(8, 3) not null default 0
);

-- ---------------------------------------------------------------------------
-- 11. stress_tests
-- ---------------------------------------------------------------------------

create table stress_tests (
  id               uuid primary key default gen_random_uuid(),
  user_id          uuid not null references auth.users (id) on delete cascade,
  backtest_id      uuid not null references backtests (id) on delete cascade,
  strategy_version text not null default 'v1.0',
  run_at           timestamptz not null default now(),
  baseline         jsonb not null default '{}'::jsonb,  -- unstressed metrics
  results          jsonb not null default '[]'::jsonb,  -- StressTestScenarioResult[]
  robustness_score integer not null default 0,
  band             robustness_band not null default 'Experimental',
  summary          text not null default '',
  disclaimer       text not null default '',
  check (robustness_score between 0 and 100)
);

-- ---------------------------------------------------------------------------
-- 12. Indexes. Every RLS policy filters on user_id, so every table needs it
--     indexed or each query degrades into a full table scan.
-- ---------------------------------------------------------------------------

create index on strategies           (user_id, updated_at desc);
create index on strategy_versions    (strategy_id, created_at desc);
create index on backtests            (user_id, run_at desc);
create index on backtests            (strategy_id);
create index on backtest_trades      (backtest_id, traded_at);
create index on backtest_trades      (user_id);
create index on alerts               (user_id, created_at desc);
create index on alerts               (strategy_id);
create index on journal_entries      (user_id, traded_at desc);
create index on journal_entries      (strategy_id);
create index on trade_adherence      (user_id);
create index on adherence_violations (user_id, category);
create index on adherence_violations (entry_id);
create index on stress_tests         (backtest_id, run_at desc);
create index on stress_tests         (user_id);

-- ---------------------------------------------------------------------------
-- 13. Row Level Security. THIS IS THE PART YOU MUST NOT SKIP.
--
--     Supabase exposes every table over a public HTTP API using the same
--     publishable key that ships in your browser bundle. RLS is the only thing
--     standing between "my trades" and "everyone's trades". With it off, any
--     visitor can read your entire database.
--
--     `(select auth.uid())` rather than bare `auth.uid()` is deliberate:
--     the subquery form is evaluated once per statement instead of once per row.
-- ---------------------------------------------------------------------------

alter table profiles             enable row level security;
alter table strategies           enable row level security;
alter table strategy_versions    enable row level security;
alter table backtests            enable row level security;
alter table backtest_trades      enable row level security;
alter table alerts               enable row level security;
alter table journal_entries      enable row level security;
alter table trade_adherence      enable row level security;
alter table adherence_violations enable row level security;
alter table stress_tests         enable row level security;

-- profiles: you may read and edit only your own, and may not change its id.
create policy "read own profile" on profiles
  for select using ((select auth.uid()) = id);
create policy "update own profile" on profiles
  for update using ((select auth.uid()) = id) with check ((select auth.uid()) = id);

-- Everything else: full ownership of your own rows, no visibility into anyone else's.
--
--   FOR ALL   covers select, insert, update and delete in one policy.
--   USING     decides which existing rows you may see, change or delete.
--   WITH CHECK decides what you are allowed to write.
--
-- Both clauses are needed. With only USING, a user could UPDATE their own row and
-- set user_id to someone else's — handing their data away. With only WITH CHECK,
-- they could read everything.
--
-- If you later want finer control (say, "no deleting journal entries"), drop the
-- FOR ALL policy on that table and write separate FOR SELECT / FOR INSERT /
-- FOR UPDATE policies, simply leaving out FOR DELETE.

create policy "own rows" on strategies
  for all using ((select auth.uid()) = user_id)
          with check ((select auth.uid()) = user_id);

create policy "own rows" on strategy_versions
  for all using ((select auth.uid()) = user_id)
          with check ((select auth.uid()) = user_id);

create policy "own rows" on backtests
  for all using ((select auth.uid()) = user_id)
          with check ((select auth.uid()) = user_id);

create policy "own rows" on backtest_trades
  for all using ((select auth.uid()) = user_id)
          with check ((select auth.uid()) = user_id);

create policy "own rows" on alerts
  for all using ((select auth.uid()) = user_id)
          with check ((select auth.uid()) = user_id);

create policy "own rows" on journal_entries
  for all using ((select auth.uid()) = user_id)
          with check ((select auth.uid()) = user_id);

create policy "own rows" on trade_adherence
  for all using ((select auth.uid()) = user_id)
          with check ((select auth.uid()) = user_id);

create policy "own rows" on adherence_violations
  for all using ((select auth.uid()) = user_id)
          with check ((select auth.uid()) = user_id);

create policy "own rows" on stress_tests
  for all using ((select auth.uid()) = user_id)
          with check ((select auth.uid()) = user_id);

-- ---------------------------------------------------------------------------
-- 14. Triggers
-- ---------------------------------------------------------------------------

-- Keep updated_at honest without the client having to remember.
create or replace function touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end $$;

create trigger strategies_touch before update on strategies
  for each row execute function touch_updated_at();
create trigger profiles_touch before update on profiles
  for each row execute function touch_updated_at();

-- Create a profile row automatically on signup. Without this, a brand new user
-- signs in successfully and then every profile query returns nothing.
-- SECURITY DEFINER is required: the trigger runs before the new user has a
-- session, so it cannot pass its own RLS policy.
create or replace function handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  raw_name text;
begin
  -- Prefer whatever name the signup form passed through; fall back to the part
  -- of the email before the @.
  raw_name := trim(coalesce(
    nullif(new.raw_user_meta_data ->> 'full_name', ''),
    nullif(new.raw_user_meta_data ->> 'name', ''),
    split_part(new.email, '@', 1)
  ));

  insert into public.profiles (id, email, name, initials, onboarded)
  values (
    new.id,
    new.email,
    raw_name,
    -- "John Doe" -> "JD", "John" -> "J". The avatar in the sidebar shows these.
    upper(
      substr(split_part(raw_name, ' ', 1), 1, 1) ||
      substr(split_part(raw_name, ' ', 2), 1, 1)
    ),
    false
  )
  on conflict (id) do nothing;

  return new;
end $$;

create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function handle_new_user();
