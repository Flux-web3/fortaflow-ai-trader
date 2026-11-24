#!/usr/bin/env bash
# LOCAL SELF-TEST of scripts/staging/apply-0023.sh. Not hosted evidence.
#
# The real runner against a LOCAL database named for the staging ref (so its URL guard is
# satisfied honestly by a local target) at 0022, with the FAKE CLI (./supabase, which applies
# files with psql) and a FAKE curl (./curl) that sends the staging API URLs to a LOCAL
# acceptance stack: a real PostgREST 12.2 on that same database plus the mock auth. So the
# hosted-probe step really exercises PostgREST: the stale save must come back as HTTP 409.
# Needs: local Postgres superuser (PGHOST/PGPORT), $POSTGREST, a clean checkout equal to
# origin/feat/spr-04-version-lineage, and node for the mock stack.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); repo=$(cd "$here/../../.." && pwd)
export PGHOST=${PGHOST:-/tmp} PGPORT=${PGPORT:-55418} PGUSER=${PGUSER:-postgres}
DB=selftest_zmcuxkxtlnxqyigsxhdk
OUT=${SELFTEST_OUT:-$(mktemp -d)}; mkdir -p "$OUT"
H=$repo/tests/browser/sprint03
export STAGING_DATABASE_URL="postgresql://postgres@127.0.0.1:${PGPORT}/${DB}"
export STAGING_SUPABASE_URL="https://zmcuxkxtlnxqyigsxhdk.supabase.co"
export STAGING_SUPABASE_ANON_KEY="selftest-anon-placeholder" STAGING_SERVICE_ROLE_KEY="selftest-service-placeholder"
export SELFTEST_STACK="http://127.0.0.1:54391"
export PATH="$here:$PATH"
P="psql -X -q -v ON_ERROR_STOP=1"
pass=0; failn=0
res() { # label, exit, expected exit, [file, required text]
  if [ -n "${4:-}" ] && ! grep -qF -- "$5" "$4" 2>/dev/null; then failn=$((failn+1)); echo "FAIL  $1 (exit $2, but '$5' not in $4)"; return; fi
  if [ "$2" = "$3" ]; then pass=$((pass+1)); echo "PASS  $1 (exit $2)"; else failn=$((failn+1)); echo "FAIL  $1 (exit $2, expected $3)"; fi; }
ledger() { psql -X -At -d "$DB" -c "select max(version) from supabase_migrations.schema_migrations"; }

$P -d postgres -c "drop database if exists $DB with (force)" -c "create database $DB" >/dev/null
$P -d postgres -c "do \$\$ begin if not exists (select 1 from pg_roles where rolname='authenticator') then create role authenticator login noinherit password 'local-authenticator'; end if; end \$\$;" >/dev/null
$P -d $DB -f "$H/supabase_shim.sql" >/dev/null
$P -d postgres -c "grant anon, authenticated, service_role to authenticator" >/dev/null 2>&1
$P -d $DB -c "create schema if not exists supabase_migrations; create table supabase_migrations.schema_migrations(version text primary key, name text, statements text[]);" >/dev/null
for f in "$repo"/supabase/migrations/00*.sql; do
  b=$(basename "$f" .sql); [ "${b:0:4}" = 0023 ] && continue
  $P -d $DB -f "$f" >/dev/null 2>&1 || { echo "build failed at $f"; exit 1; }
  $P -d $DB -c "insert into supabase_migrations.schema_migrations values ('${b:0:4}','${b:5}')" >/dev/null
done
$P -d $DB -c "grant usage on schema public to authenticator" >/dev/null
echo "start ledger: $(ledger)"

# A local PostgREST on THIS database at 54321 (the stack's fixed upstream) and a stack on 54391.
sed "s#/e2e\"#/$DB\"#" "$H/postgrest.conf" >"$OUT/pgrst.conf"
pkill -f "postgrest .*postgrest.conf" 2>/dev/null; pkill -f "postgrest $OUT/pgrst.conf" 2>/dev/null; sleep 1
"${POSTGREST:?set POSTGREST to a PostgREST 12.2 binary}" "$OUT/pgrst.conf" >"$OUT/pgrst.log" 2>&1 &
PGRST_PID=$!
STACK_DB=$DB STACK_PORT=54391 node --experimental-strip-types "$H/stack.mjs" >"$OUT/stack.log" 2>&1 &
STACK_PID=$!
trap 'kill $PGRST_PID $STACK_PID 2>/dev/null' EXIT
(cd "$repo" && node "$H/make-anon-key.mjs" >/dev/null) && SELFTEST_ANON=$(cat "$H/anon.key"); export SELFTEST_ANON
for _ in $(seq 1 30); do /usr/bin/curl -s -o /dev/null "$SELFTEST_STACK/rest/v1/" -H "apikey: $SELFTEST_ANON" && break; sleep 1; done

R="$repo/scripts/staging/apply-0023.sh"
SHA=$(git -C "$repo" rev-parse HEAD)
PV=https://fortaflow-ai-trader-git-feat-spr-04-flux-build.vercel.app
cd "$repo" || exit 1
SUPABASE_YES=1 QA_OUT_DIR=$OUT/c1 "$R" --expect "$SHA" --preview-url $PV </dev/null >/dev/null 2>"$OUT/c1.err"; res "1 refuses SUPABASE_YES" $? 2 "$OUT/c1.err" "SUPABASE_YES"
QA_OUT_DIR=$OUT/c2 "$R" --expect "$SHA" --preview-url $PV --yes </dev/null >/dev/null 2>"$OUT/c2.err"; res "2 refuses --yes" $? 2 "$OUT/c2.err" "--yes is never accepted"
QA_OUT_DIR=$OUT/c3 "$R" --expect 0000000000000000000000000000000000000000 --preview-url $PV </dev/null >/dev/null 2>"$OUT/c3.err"; res "3 refuses a different expected SHA" $? 2 "$OUT/c3.err" "not the expected"
STAGING_DATABASE_URL="postgresql://postgres@db.mviixxdgkwjbkqnsozkr.supabase.co/postgres" QA_OUT_DIR=$OUT/c4 "$R" --expect "$SHA" --preview-url $PV </dev/null >/dev/null 2>"$OUT/c4.err"; res "4 refuses a production URL" $? 2 "$OUT/c4.err" "names PRODUCTION"
QA_OUT_DIR=$OUT/c5 "$R" --expect "$SHA" --preview-url https://fortaflow-ai-trader.vercel.app </dev/null >/dev/null 2>"$OUT/c5.err"; res "5 refuses a production alias Preview" $? 2 "$OUT/c5.err" "PRODUCTION alias"
FAKE_PREVIEW=prod QA_OUT_DIR=$OUT/c6 "$R" --expect "$SHA" --preview-url $PV </dev/null >/dev/null 2>"$OUT/c6.err"; res "6 refuses a Preview built against production" $? 2 "$OUT/c6.err" "names PRODUCTION"
FAKE_PREVIEW=nostaging QA_OUT_DIR=$OUT/c7 "$R" --expect "$SHA" --preview-url $PV </dev/null >/dev/null 2>"$OUT/c7.err"; res "7 refuses a Preview not built against staging" $? 2 "$OUT/c7.err" "not built against Staging"
printf '%s\n' "deadbeef" | QA_OUT_DIR=$OUT/c8 "$R" --expect "$SHA" --preview-url $PV >/dev/null 2>"$OUT/c8.err"; res "8 refuses when the owner's Preview commit differs" $? 2 "$OUT/c8.err" "is not $SHA"
[ "$(ledger)" = "0022" ] && res "  ledger unchanged by every refusal (0022)" 0 0 || res "  ledger after refusals is $(ledger)" 1 0
psql -X -q -d $DB -c "delete from supabase_migrations.schema_migrations where version='0022'"
printf '%s\n' "$SHA" | QA_OUT_DIR=$OUT/c9 "$R" --expect "$SHA" --preview-url $PV >/dev/null 2>"$OUT/c9.err"; res "9 refuses a ledger that is not at 0022" $? 2 "$OUT/c9.err" "needs exactly 0022"
psql -X -q -d $DB -c "insert into supabase_migrations.schema_migrations values ('0022','strategy_version_confirmations')"
printf '%s\nn\n' "$SHA" | QA_OUT_DIR=$OUT/c10 "$R" --expect "$SHA" --preview-url $PV >/dev/null 2>&1; res "10 a declined CLI confirmation stops the run" $? 1 "$OUT/c10/summary.txt" "did not succeed (declined or error)"
[ "$(ledger)" = "0022" ] && res "  ledger still 0022 after the decline (parity rehearsal left nothing)" 0 0 || res "  ledger after decline is $(ledger)" 1 0
printf '%s\ny\n' "$SHA" | QA_OUT_DIR=$OUT/c11 "$R" --expect "$SHA" --preview-url $PV >"$OUT/c11.log" 2>&1; res "11 full run: parity, apply, 10/10, suites, hosted probe, cleanup" $? 0 "$OUT/c11/summary.txt" "DONE: staging at 0023"
for m in "check parity-0023:" "check check-0023: psql -f supabase/checks/0023_strategy_version_lineage_check.sql exit=0 PASS (10/10 ok)" "PASS  a stale save answers HTTP 409 PT409 promptly" "PASS  identical retry replays" "PASS  a reused request id with a different request is refused (22023)" "PASS  exactly 1.0 (root) and 1.1 (child), canonical labels" "PASS  probe user and its rows are gone" "ROLLBACK (staging only" "Production (mviixxdgkwjbkqnsozkr) was not targeted"; do
  grep -qF -- "$m" "$OUT/c11/summary.txt" && res "  summary: $m" 0 0 || res "  summary lacks: $m" 1 0
done
[ "$(ledger)" = "0023" ] && res "  ledger 0023" 0 0 || res "  ledger is $(ledger)" 1 0
echo; echo "SELFTEST-0023: $pass passed, $failn failed. Evidence: $OUT (c11/summary.txt is the full-run summary)"
[ "$failn" -eq 0 ]
