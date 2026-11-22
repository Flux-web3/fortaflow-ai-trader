#!/usr/bin/env bash
# Sprint 03 LOCAL browser acceptance. Not Staging, not Supabase: see README.md.
# Prerequisites (README): a local Postgres reachable as PGHOST/PGPORT/PGUSER (superuser),
# a PostgREST 12.2.x binary as $POSTGREST, Playwright + Chromium resolvable via NODE_PATH,
# and the Vite dev server started with the env printed below.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd); repo=$(cd "$here/../../.." && pwd)
export PGHOST=${PGHOST:-/tmp} PGPORT=${PGPORT:-55418} PGUSER=${PGUSER:-postgres} STACK_DB=${STACK_DB:-e2e}
P="psql -X -q -v ON_ERROR_STOP=1"
$P -d postgres -c "drop database if exists $STACK_DB" -c "create database $STACK_DB" >/dev/null
$P -d postgres -c "do \$\$ begin if not exists (select 1 from pg_roles where rolname='authenticator') then create role authenticator login noinherit password 'local-authenticator'; end if; end \$\$;" >/dev/null
$P -d "$STACK_DB" -f "$here/supabase_shim.sql" >/dev/null
$P -d postgres -c "grant anon, authenticated, service_role to authenticator" >/dev/null
for f in "$repo"/supabase/migrations/00*.sql; do $P -d "$STACK_DB" -f "$f" >/dev/null 2>&1 || { echo "migration failed: $f"; exit 1; }; done
$P -d "$STACK_DB" -f "$here/seed.sql" >/dev/null
node "$here/make-anon-key.mjs"
echo "Start, in other terminals:"
echo "  ${POSTGREST:-postgrest} $here/postgrest.conf"
echo "  node --experimental-strip-types $here/stack.mjs"
echo "  VITE_SUPABASE_URL=http://127.0.0.1:54390 VITE_SUPABASE_ANON_KEY=\$(cat $here/anon.key) npx vite dev --host 127.0.0.1 --port 5179 --strictPort"
read -r -p "Press Enter when all three are up… " _
status=0
journeys="A B C D E F G H"
# Journey I needs migration 0023 (SPR-04); run it only where the checkout has it.
ls "$repo"/supabase/migrations/0023_*.sql >/dev/null 2>&1 && journeys="$journeys I"
for j in $journeys; do node "$here/journey$j.cjs" || status=1; done
exit $status
