-- FortaFlow — profile robustness follow-up to 0001_initial_schema.sql
--
-- Run this the same way: SQL Editor -> New query -> paste -> Run.
-- Safe to run more than once.
--
-- Two changes, both about signup not being able to fail in confusing ways.

-- ---------------------------------------------------------------------------
-- 1. Let a user create their own profile row.
--
-- 0001 relies entirely on the on_auth_user_created trigger to create profiles.
-- That works, but it leaves no way to recover: if a row is ever missing, the
-- app cannot insert it, because RLS only granted select and update.
-- This policy is a fallback, scoped so a user can only ever create their own.
-- ---------------------------------------------------------------------------

drop policy if exists "insert own profile" on profiles;

create policy "insert own profile" on profiles
  for insert with check ((select auth.uid()) = id);

-- ---------------------------------------------------------------------------
-- 2. Stop a profile problem from blocking account creation.
--
-- A trigger that raises aborts the whole INSERT into auth.users, and Supabase
-- reports it as "Database error saving new user" — which says nothing about
-- profiles and sends you hunting in the wrong place. Catching the exception
-- means the account is still created; the app falls back to deriving a display
-- name from the email, and the missing row can be inserted later thanks to the
-- policy above.
--
-- RAISE WARNING goes to the Postgres logs (Logs -> Postgres in the dashboard),
-- so a silent fallback is still diagnosable.
-- ---------------------------------------------------------------------------

create or replace function handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  raw_name text;
begin
  raw_name := trim(coalesce(
    nullif(new.raw_user_meta_data ->> 'full_name', ''),
    nullif(new.raw_user_meta_data ->> 'name', ''),
    split_part(new.email, '@', 1)
  ));

  begin
    insert into public.profiles (id, email, name, initials, onboarded)
    values (
      new.id,
      new.email,
      raw_name,
      upper(
        substr(split_part(raw_name, ' ', 1), 1, 1) ||
        substr(split_part(raw_name, ' ', 2), 1, 1)
      ),
      false
    )
    on conflict (id) do nothing;
  exception
    when others then
      raise warning 'handle_new_user: could not create profile for %: %', new.id, sqlerrm;
  end;

  return new;
end $$;
