#!/usr/bin/env bash
# LOCAL SELF-TEST of scripts/staging/apply-0020-0022.sh. Not hosted evidence.
#
# Runs the real runner against a LOCAL Postgres database whose name contains the staging ref
# (so the runner's URL guard is satisfied honestly by a local target), with a FAKE Supabase
# CLI (./supabase) that applies files with psql. Proves the runner's ordering, fingerprints,
# dry-run exactness, confirmation handling, ledger read-back, check gating, stop-on-failure
# and resumability. Requires: local Postgres superuser at PGHOST/PGPORT, a clean checkout
# equal to origin (the runner's own preflight), and the shim in tests/browser/sprint03.
#
# One documented deviation: on a local superuser database 0020's fail-closed fact cannot be
# proven, so 0020_hosted_acceptance.sql reports skip=1. The strict runner must STOP there
# (case 6). Case 7 runs a COPY of the runner with only that marker relaxed to skip<=1 so the
# 0021/0022 steps can be exercised; the committed runner always requires skip=0.
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); repo=$(cd "$here/../../.." && pwd)
export PGHOST=${PGHOST:-/tmp} PGPORT=${PGPORT:-55418} PGUSER=${PGUSER:-postgres}
DB=selftest_zmcuxkxtlnxqyigsxhdk
OUT=${SELFTEST_OUT:-$(mktemp -d)}
export STAGING_DATABASE_URL="postgresql://postgres@127.0.0.1:${PGPORT}/${DB}"
export PATH="$here:$PATH"
P="psql -X -q -v ON_ERROR_STOP=1"
pass=0; failn=0
# res <label> <exit> <expected exit> [summary file, required message]
res() {
  if [ -n "${4:-}" ] && ! grep -qF -- "$5" "$4" 2>/dev/null; then failn=$((failn+1)); echo "FAIL  $1 (exit $2, but '$5' not in $4)"; return; fi
  if [ "$2" = "$3" ]; then pass=$((pass+1)); echo "PASS  $1 (exit $2)"; else failn=$((failn+1)); echo "FAIL  $1 (exit $2, expected $3)"; fi; }
ledger() { psql -X -At -d "$DB" -c "select max(version) from supabase_migrations.schema_migrations"; }
build() {
  $P -d postgres -c "drop database if exists $DB" -c "create database $DB" >/dev/null
  $P -d $DB -f "$repo/tests/browser/sprint03/supabase_shim.sql" >/dev/null
  for f in "$repo"/supabase/migrations/00{01..19}_*.sql; do $P -d $DB -f "$f" >/dev/null 2>&1 || { echo "build failed at $f"; exit 1; }; done
  $P -d $DB -c "create schema if not exists supabase_migrations; create table supabase_migrations.schema_migrations(version text primary key, name text, statements text[]);" >/dev/null
  for f in "$repo"/supabase/migrations/00{01..19}_*.sql; do b=$(basename "$f" .sql); $P -d $DB -c "insert into supabase_migrations.schema_migrations values ('${b:0:4}','${b:5}')" >/dev/null; done
}
R="$repo/scripts/staging/apply-0020-0022.sh"
cd "$repo"
build
echo "start ledger: $(ledger)"
SUPABASE_YES=1 QA_OUT_DIR=$OUT/c1 "$R" </dev/null >/dev/null 2>"$OUT/c1.err"; res "1 refuses when SUPABASE_YES is exported" $? 2 "$OUT/c1.err" "SUPABASE_YES"
QA_OUT_DIR=$OUT/c2 "$R" --yes </dev/null >/dev/null 2>"$OUT/c2.err"; res "2 refuses --yes" $? 2 "$OUT/c2.err" "--yes is never accepted"
STAGING_DATABASE_URL="postgresql://postgres@db.mviixxdgkwjbkqnsozkr.supabase.co/postgres" QA_OUT_DIR=$OUT/c3 "$R" </dev/null >/dev/null 2>"$OUT/c3.err"; res "3 refuses a production URL" $? 2 "$OUT/c3.err" "names PRODUCTION"
STAGING_DATABASE_URL="postgresql://postgres@127.0.0.1:${PGPORT}/postgres" QA_OUT_DIR=$OUT/c4 "$R" </dev/null >/dev/null 2>"$OUT/c4.err"; res "4 refuses a URL that does not name staging" $? 2 "$OUT/c4.err" "does not name"
mkdir -p "$OUT/v2bin"; printf '#!/bin/sh\necho 2.115.0\n' >"$OUT/v2bin/supabase"; chmod +x "$OUT/v2bin/supabase"
PATH="$OUT/v2bin:$PATH" QA_OUT_DIR=$OUT/c5 "$R" </dev/null >/dev/null 2>"$OUT/c5.err"; res "5 refuses Supabase CLI 2.x" $? 2 "$OUT/c5.err" "3.x is required"
[ "$(ledger)" = "0019" ] && res "  ledger unchanged by refusals (0019)" 0 0 || res "  ledger unchanged by refusals" 1 0
printf 'n\n' | QA_OUT_DIR=$OUT/c6a "$R" >/dev/null 2>&1; res "6a declined confirmation stops the run" $? 1 "$OUT/c6a/summary.txt" "did not succeed (declined or error)"
[ "$(ledger)" = "0019" ] && res "  ledger still 0019 after decline" 0 0 || res "  ledger after decline" 1 0
printf 'y\ny\ny\n' | QA_OUT_DIR=$OUT/c6 "$R" >"$OUT/c6.log" 2>&1; res "6 strict runner stops at 0020 acceptance (local skip=1)" $? 1 "$OUT/c6/summary.txt" "FAILED: check acceptance-0020"
[ "$(ledger)" = "0020" ] && res "  0020 applied, 0021 NOT applied after the failed gate" 0 0 || res "  ledger after strict stop is $(ledger)" 1 0
sed "s/'QA_0020_ACCEPTANCE pass=\[0-9\]+ fail=0 skip=0'/'QA_0020_ACCEPTANCE pass=[0-9]+ fail=0 skip=[01]'/" "$R" >"$OUT/runner-selftest-copy.sh"; chmod +x "$OUT/runner-selftest-copy.sh"
grep -q "skip=\[01\]" "$OUT/runner-selftest-copy.sh" && echo "  (copy relaxes only the 0020 skip marker; diff below)" && diff "$R" "$OUT/runner-selftest-copy.sh" | sed 's/^/    /'
printf 'y\ny\n' | QA_OUT_DIR=$OUT/c7 "$OUT/runner-selftest-copy.sh" >"$OUT/c7.log" 2>&1; res "7 relaxed copy applies 0021 then 0022 with every check" $? 0
[ "$(ledger)" = "0022" ] && res "  ledger 0022" 0 0 || res "  ledger is $(ledger)" 1 0
QA_OUT_DIR=$OUT/c8 "$OUT/runner-selftest-copy.sh" </dev/null >"$OUT/c8.log" 2>&1; res "8 re-run at 0022 only verifies (no push, no prompt)" $? 0
grep -q "push" "$OUT/c8/summary.txt" && grep -q "command: supabase db push --skip" "$OUT/c8/summary.txt" && res "  re-run pushed something" 1 0 || res "  re-run pushed nothing" 0 0
echo; echo "SELFTEST: $pass passed, $failn failed. Evidence: $OUT (c7/summary.txt is the full-chain summary)"
[ "$failn" -eq 0 ]
