-- 0000: pin the default privileges that every later migration assumes.
--
-- Migrations 0001-0019 create public tables, sequences and functions without explicit
-- GRANTs: they relied on Supabase's platform default privileges, which gave anon,
-- authenticated and service_role full table access and EXECUTE on new functions. Later
-- migrations then narrow those grants (0017, 0018, 0021, 0022) and self-check the result.
--
-- Newer Supabase Postgres images (seen with 17.6.1.159 in the local CLI stack on
-- 13 Dec 2026) no longer set those defaults, so a fresh database fails 0021's self-check
-- ("anon strategy_versions SELECT (expected t)"). Production (mviixxdgkwjbkqnsozkr) was
-- created with the old defaults; this file states them explicitly so that a fresh
-- Staging, local stack or CI runner builds the same schema as Production.
--
-- On a database that already has these defaults (Production, existing Staging) every
-- statement is a no-op. It changes default privileges only: no existing object is
-- touched, so no narrowing done by a later migration is undone.
alter default privileges for role postgres in schema public
  grant all on tables to anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  grant all on sequences to anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  grant execute on functions to anon, authenticated, service_role;
