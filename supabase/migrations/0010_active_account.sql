-- ---------------------------------------------------------------------------
-- 0010 — which connected account the trader is currently looking at.
--
-- Run after 0008 (which creates provider_accounts). Idempotent: every statement
-- guards itself, so re-running it changes nothing.
--
-- THE GAP
-- 0008 gave this app the ability to connect a broker or an exchange and sync its
-- accounts, and one grant routinely produces several of them: a single exchange
-- API key covers spot, margin, futures and earn, and one MetaTrader investor
-- password covers a live account plus however many demos sit beside it. So
-- provider_accounts is a list, and every row on it is equally real.
--
-- Nothing said which one the trader means. The dashboard read a placeholder
-- starting equity out of profiles and the synced per-account balances were
-- displayed only on the connections screen, where they are inventory rather than
-- context. There was no answer to "whose equity is this", because the question
-- had never been asked.
--
-- WHY THE SERVER AND NOT localStorage
-- This is a preference, so localStorage is the obvious cheap answer, and it is
-- the wrong one: the choice decides which numbers the dashboard is *about*. A
-- trader who picks their live account on a laptop and then opens the phone
-- would be shown a demo account's equity with no indication that anything had
-- changed. Which account you are reasoning about has to follow you, the same way
-- risk_pct does — see 0005 for the same argument about onboarding's answers.
--
-- WHY NULLABLE
-- FortaFlow is usable with no broker attached at all: strategies, backtests and
-- the journal never needed one, and onboarding lets the connect step be skipped
-- on purpose. NULL is therefore a legitimate steady state — "no account
-- selected" — and not a missing value waiting to be filled in. It is also what
-- the column falls back to when the selected account goes away.
-- ---------------------------------------------------------------------------

-- `on delete set null` and not `cascade`: disconnecting a broker must not delete
-- the profile. When the selected account disappears — a disconnect, a key
-- revoked, a subaccount closed at the venue — the pointer clears and the client
-- falls back to the first live account it can still see.
alter table public.profiles
  add column if not exists active_account_id uuid
    references public.provider_accounts (id) on delete set null;

-- The FK's set-null action has to find every profile pointing at a deleted
-- account, and disconnecting one connection deletes all of its accounts at once
-- (0008 cascades from provider_connections). Without this that is a sequential
-- scan of profiles per deleted row.
create index if not exists profiles_active_account_id_idx
  on public.profiles (active_account_id)
  where active_account_id is not null;

-- ---------------------------------------------------------------------------
-- Ownership, which the foreign key does not check.
--
-- A foreign key answers "does this row exist", never "is it yours". The client
-- writes this column directly — 0001's "update own profile" policy is `for
-- update` on the whole row — so a crafted request could point a profile at
-- another user's provider_accounts.id and the FK would accept it. RLS does not
-- help: it decides which rows a *query* may see, and referential integrity
-- checks are not run as the caller.
--
-- The check cannot be a CHECK constraint, because that would need a subquery
-- against another table and Postgres does not allow one. So: a trigger.
--
-- SECURITY INVOKER, deliberately. The body's `user_id = new.id` predicate is the
-- actual test, and running as the caller means RLS on provider_accounts is a
-- second, independent reason the row would not be found. A DEFINER function
-- would silently drop that second layer to gain nothing.
--
-- search_path is pinned empty and every name qualified, so a caller cannot
-- shadow the table this body resolves.
-- ---------------------------------------------------------------------------

create or replace function public.profiles_validate_active_account()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $$
begin
  -- Clearing the selection is always allowed, and this is also the path the FK's
  -- own set-null action takes when an account is deleted. Returning early keeps
  -- a disconnect from failing on a row it is in the middle of tidying up.
  if new.active_account_id is null then
    return new;
  end if;

  -- Unchanged value on an UPDATE that is about something else entirely — a name,
  -- a risk percentage, the onboarded flag. Re-validating would turn any such
  -- write into a failure if the account had since been removed by a concurrent
  -- disconnect, which is not this trigger's business to police.
  if tg_op = 'UPDATE' and old.active_account_id is not distinct from new.active_account_id then
    return new;
  end if;

  if not exists (
    select 1
    from public.provider_accounts
    where id = new.active_account_id
      and user_id = new.id
  ) then
    -- Phrased as not-found rather than not-yours for the same reason
    -- save_strategy_version does in 0009: from the caller's position the two are
    -- indistinguishable, and this wording confirms nothing about another tenant.
    raise exception 'No connected account with id % belongs to this profile', new.active_account_id
      using errcode = 'foreign_key_violation';
  end if;

  return new;
end $$;

drop trigger if exists profiles_validate_active_account on public.profiles;
create trigger profiles_validate_active_account
  before insert or update of active_account_id on public.profiles
  for each row execute function public.profiles_validate_active_account();
