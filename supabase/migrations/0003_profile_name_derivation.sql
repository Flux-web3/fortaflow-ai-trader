-- FortaFlow — readable display names, follow-up to 0002_profile_hardening.sql
--
-- Run this the same way: SQL Editor -> New query -> paste -> Run.
-- Safe to run more than once.
--
-- Problem this fixes, observed on a real signup:
--
--   email    claude.verify.ada.lovelace@example.com
--   name     "claude.verify.ada.lovelace"   <- raw email prefix
--   initials "C"                            <- one letter
--
-- The signup form only collects email and password, so raw_user_meta_data has
-- no full_name and the trigger fell back to split_part(email, '@', 1) verbatim.
-- Nothing in the app can edit a name afterwards (profiles.name is only ever
-- read — AppShell renders initials into the avatar), so whatever this trigger
-- writes is permanent.
--
-- The initials bug is separate from the ugly name and would survive fixing it:
-- substr(split_part(nm,' ',2),1,1) is '' for any single-word name, so initials
-- came out one character. The avatar is a fixed-size circle whose placeholder
-- default is 'AM', i.e. it is designed for two.
--
-- Rules below:
--   * A real full_name from metadata is used as-is. Only email-derived names
--     get reformatted — we should not restyle something a user actually typed.
--   * Email-derived: . _ - + become spaces, then initcap.
--   * Initials: first letter of the first two words; for a single-word name,
--     its first two letters. Always exactly two characters where possible.

create or replace function handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
declare
  meta_name text;
  display_name text;
  first_word text;
  second_word text;
  computed_initials text;
begin
  -- Only trust a name the user actually gave us.
  meta_name := trim(coalesce(
    nullif(new.raw_user_meta_data ->> 'full_name', ''),
    nullif(new.raw_user_meta_data ->> 'name', '')
  ));

  if meta_name is not null and meta_name <> '' then
    display_name := regexp_replace(meta_name, '\s+', ' ', 'g');
  else
    -- Derived from the email, so reformatting is ours to do.
    display_name := split_part(new.email, '@', 1);
    display_name := regexp_replace(display_name, '[._+-]+', ' ', 'g');
    display_name := btrim(regexp_replace(display_name, '\s+', ' ', 'g'));
    display_name := initcap(display_name);
  end if;

  -- An email like "@example.com" would leave this empty; never store a blank name.
  if display_name is null or display_name = '' then
    display_name := 'Trader';
  end if;

  first_word  := split_part(display_name, ' ', 1);
  second_word := split_part(display_name, ' ', 2);

  if second_word = '' then
    computed_initials := upper(substr(first_word, 1, 2));
  else
    computed_initials := upper(substr(first_word, 1, 1) || substr(second_word, 1, 1));
  end if;

  begin
    insert into public.profiles (id, email, name, initials, onboarded)
    values (new.id, new.email, display_name, computed_initials, false)
    on conflict (id) do nothing;
  exception
    when others then
      -- Kept from 0002: a profile problem must not abort the signup, which
      -- would surface as the misleading "Database error saving new user".
      raise warning 'handle_new_user: could not create profile for %: %', new.id, sqlerrm;
  end;

  return new;
end $$;

-- Deliberately no backfill of existing rows. There is no UI to set a name, so
-- today every stored name is trigger-derived and would be safe to rewrite — but
-- that stops being true the moment a name field is added, and a migration that
-- silently overwrites user-entered data is a bad thing to leave lying around.
