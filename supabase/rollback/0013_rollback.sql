-- ---------------------------------------------------------------------------
-- Rollback for 0013_starting_equity_unset.sql
--
-- NOT in supabase/migrations/ on purpose: `supabase db push` applies every .sql
-- in that directory in sorted order, so a rollback living there would undo its
-- own migration on the next deploy.
--
-- LOSSY, and knowingly so. 0013 records "the trader never set a balance" as
-- NULL, and the pre-0013 column cannot represent that — the only value it can
-- hold is the 10000 placeholder that 0013 exists to remove. So restoring the
-- NOT NULL means re-inventing that placeholder for every account that has not
-- set one. Any account that HAS set a real balance keeps it.
--
-- Run this only to unblock a deploy, and expect new accounts to start claiming a
-- $10,000 balance again the moment it lands.
-- ---------------------------------------------------------------------------

-- Must precede the NOT NULL: the constraint is rejected outright while any row
-- still holds a NULL.
update public.profiles
   set starting_equity = 10000
 where starting_equity is null;

alter table public.profiles
  drop constraint if exists profiles_starting_equity_positive;

alter table public.profiles
  alter column starting_equity set default 10000;

alter table public.profiles
  alter column starting_equity set not null;

comment on column public.profiles.starting_equity is null;
