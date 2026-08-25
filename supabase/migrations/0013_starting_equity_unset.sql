-- ---------------------------------------------------------------------------
-- 0013 — stop minting a fake balance for every new account.
--
-- Run after 0012. Idempotent: re-running it on a project that already has the
-- nullable column changes nothing, and the backfill below cannot match twice.
--
-- profiles.starting_equity was `not null default 10000` (migration 0004). 0004's
-- own comment is honest about the intent — "10000 is the default because it is
-- the most common demo balance ... not because it is anyone's real account" —
-- but the dashboard derives account equity as `starting_equity + sum(pnl)`, so
-- a trader who signed up, skipped the broker connection and journalled nothing
-- was shown "Account equity $10,000" on the Command Center. A placeholder that
-- is only ever rendered as a real balance is not a placeholder.
--
-- The column becomes nullable with no default, so "never set" is representable.
-- NULL means the trader has not told us their balance. It does not mean zero,
-- and readers must not substitute a default for it.
--
-- FORWARD-COMPATIBLE IN BOTH DIRECTIONS, which matters because app code and
-- schema do not deploy atomically here: widening a NOT NULL column to nullable
-- is safe for code that predates this migration, because such code only ever
-- reads the column and already guards against a non-positive value.
-- ---------------------------------------------------------------------------

-- Order matters: the default goes before the not-null, so there is no window in
-- which a row can still be inserted carrying the old default.
alter table public.profiles
  alter column starting_equity drop default;

alter table public.profiles
  alter column starting_equity drop not null;

/*
 * Back out the placeholder for accounts that provably never set it.
 *
 * Scoped deliberately narrowly, to rows that BOTH still hold the exact old
 * default AND have never journalled a trade. Anyone genuinely trading a 10,000
 * account has journal entries and keeps their value untouched. The rows this
 * matches are the ones where 10000 came from the default rather than from a
 * person — exactly the population being shown an invented balance today.
 *
 * The one false positive is a trader who deliberately typed 10000 and has not
 * yet journalled. They lose a prefilled Settings field and are asked once more
 * for a number they already chose. That is much the cheaper error, against
 * showing every other new account a balance it does not have.
 */
update public.profiles
   set starting_equity = null
 where starting_equity = 10000
   and not exists (
     select 1
       from public.journal_entries as j
      where j.user_id = public.profiles.id
   );

-- Keep the positive guarantee for the case where a value IS present. NULL passes
-- a CHECK in Postgres, so "unset" and "valid whenever set" coexist in one
-- constraint and no reader has to special-case a zero.
alter table public.profiles
  drop constraint if exists profiles_starting_equity_positive;

alter table public.profiles
  add constraint profiles_starting_equity_positive
  check (starting_equity is null or starting_equity > 0);

comment on column public.profiles.starting_equity is
  'The balance every percentage is measured against. NULL means the trader has never set one: render equity and drawdown as unavailable rather than substituting a default, or the dashboard invents a balance.';
