#!/usr/bin/env bash
# =============================================================================
# FortaFlow Phase 0 hosted STAGING acceptance — owner-operated runner.
#
# Runs, in order, from an authenticated workstation:
#   0. preflight: exact checkout and SHA, tool versions, Vercel login/team, env vars,
#      staging-only targets (refuses anything that names production);
#   1. fixture baseline (read-only SQL);
#   2. the two-tenant DATABASE probe (tests/sql/staging_two_tenant_probe.sql);
#   3. the Storage HTTP ownership suite (tests/integration/storage-ownership.test.ts);
#   4. the two-tenant BROWSER harness against the verified Preview;
#   5. fixture reconciliation (read-only SQL) and a summary.
#
# Secrets are read from the environment (or QA_ENV_FILE, a chmod-600 file OUTSIDE the
# repository) and are never printed. Nothing here writes to production, changes Auth,
# SMTP, Vercel protection or any setting. Every write it causes is to synthetic,
# run-tagged staging fixtures that the steps themselves remove.
#
# Usage:
#   QA_ENV_FILE=~/.config/fortaflow/staging-qa.env scripts/qa/run-staging-acceptance.sh
#   scripts/qa/run-staging-acceptance.sh --only probe|storage|browser
#
# Exit: 0 every executed step passed; 1 a step failed; 2 refused before running.
# =============================================================================
set -uo pipefail

STAGING_REF="zmcuxkxtlnxqyigsxhdk"
PRODUCTION_REF="mviixxdgkwjbkqnsozkr"
QA_BRANCH="ccr-3406d4c6-7ca5we-qa-harness"
ONLY=""
[ "${1:-}" = "--only" ] && ONLY="${2:-}"

refuse() { echo "REFUSING TO RUN: $*" >&2; exit 2; }
say() { printf '\n== %s\n' "$*"; }
have() { command -v "$1" >/dev/null 2>&1; }

# ----------------------------------------------------------------- secrets file
if [ -n "${QA_ENV_FILE:-}" ]; then
  [ -f "$QA_ENV_FILE" ] || refuse "QA_ENV_FILE does not exist."
  case "$(cd "$(dirname "$QA_ENV_FILE")" && pwd)/" in
    "$(git rev-parse --show-toplevel 2>/dev/null)/"*) refuse "QA_ENV_FILE is inside the repository; keep it outside." ;;
  esac
  perms=$(stat -c '%a' "$QA_ENV_FILE" 2>/dev/null || stat -f '%Lp' "$QA_ENV_FILE")
  [ "$perms" = "600" ] || [ "$perms" = "400" ] || refuse "QA_ENV_FILE must be chmod 600 (is $perms)."
  set -a; # shellcheck disable=SC1090
  . "$QA_ENV_FILE"; set +a
fi

# ----------------------------------------------------------------- 0. preflight
say "0. preflight"
cd "$(git rev-parse --show-toplevel 2>/dev/null)" || refuse "not inside the repository checkout."
branch=$(git rev-parse --abbrev-ref HEAD)
head=$(git rev-parse HEAD)
[ "$branch" = "$QA_BRANCH" ] || refuse "checkout is on $branch, expected $QA_BRANCH."
[ -z "$(git status --porcelain)" ] || refuse "working tree is not clean; commit or remove local changes first."
git fetch -q origin "$QA_BRANCH" || refuse "could not fetch origin/$QA_BRANCH."
[ "$head" = "$(git rev-parse "origin/$QA_BRANCH")" ] || refuse "local HEAD $head is not origin/$QA_BRANCH."
export QA_EXPECTED_BRANCH="$QA_BRANCH" QA_EXPECTED_SHA="$head"
echo "checkout: $QA_BRANCH @ $head (clean, equal to origin)"

for tool in git bun node psql vercel; do have "$tool" || refuse "$tool is not installed."; done
echo "bun $(bun --version) · node $(node --version) · $(psql --version | head -1)"
if have supabase; then
  sv=$(supabase --version 2>/dev/null | tail -1)
  case "$sv" in 3.*) echo "supabase CLI $sv" ;; *) refuse "supabase CLI is $sv; this runbook was checked against 3.2.0 (3.x required)." ;; esac
fi
vercel whoami >/dev/null 2>&1 || refuse "the Vercel CLI is not logged in (run: vercel login)."
vercel api /v9/projects/prj_xD3yBw5mq2MKV9rID0iHI0apGkof --scope flux-build --raw >/dev/null 2>&1 \
  || refuse "the Vercel CLI cannot read project fortaflow-ai-trader on team flux-build."
echo "vercel: logged in, project fortaflow-ai-trader readable on team flux-build"

need() { [ -n "${!1:-}" ] || refuse "$1 is not set (names only are checked; values are never printed)."; }
need STAGING_DATABASE_URL; need STAGING_SUPABASE_URL; need STAGING_SUPABASE_ANON_KEY; need STAGING_SERVICE_ROLE_KEY
[ "$STAGING_SUPABASE_URL" = "https://$STAGING_REF.supabase.co" ] || refuse "STAGING_SUPABASE_URL is not https://$STAGING_REF.supabase.co."
case "$STAGING_DATABASE_URL" in *"$PRODUCTION_REF"*) refuse "STAGING_DATABASE_URL names the PRODUCTION project." ;; esac
case "$STAGING_DATABASE_URL" in *"$STAGING_REF"*) ;; *) refuse "STAGING_DATABASE_URL does not name the staging project ($STAGING_REF)." ;; esac
for v in STAGING_SUPABASE_ANON_KEY STAGING_SERVICE_ROLE_KEY; do
  case "${!v}" in *"$PRODUCTION_REF"*) refuse "$v belongs to the PRODUCTION project." ;; esac
done
if [ -z "$ONLY" ] || [ "$ONLY" = "browser" ]; then
  need PREVIEW_URL
  [ -n "${QA_STORAGE_STATE:-}" ] || [ -n "${VERCEL_BYPASS_COOKIE:-}" ] \
    || refuse "set QA_STORAGE_STATE (a Playwright storage-state file from a signed-in Vercel session)."
fi
dbname=$(psql "$STAGING_DATABASE_URL" -XAtc "select current_setting('cluster_name', true) || '|' || current_database()" 2>/dev/null) \
  || refuse "cannot connect to STAGING_DATABASE_URL."
ledger=$(psql "$STAGING_DATABASE_URL" -XAtc "select string_agg(version, ',' order by version) from supabase_migrations.schema_migrations")
echo "staging database reachable ($dbname); ledger: ${ledger##*,} is the latest of $(echo "$ledger" | tr ',' '\n' | wc -l | tr -d ' ')"

OUT="${QA_OUT_DIR:-$HOME/fortaflow-qa/$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$OUT" && chmod 700 "$OUT"
export QA_OUT_DIR="$OUT/browser"
echo "evidence directory: $OUT (chmod 700; contains no secrets by design, but keep it private)"

COUNTS_SQL="select json_build_object(
  'auth_users', (select count(*) from auth.users),
  'qa_users', (select count(*) from auth.users where email like 'qa+%@example.test' or email like 'qa-probe-%@example.invalid'),
  'profiles', (select count(*) from public.profiles),
  'strategies', (select count(*) from public.strategies),
  'qa_strategies', (select count(*) from public.strategies where name like '%qa-%'),
  'broker_connections', (select count(*) from public.broker_connections),
  'broker_credentials', (select count(*) from public.broker_credentials),
  'provider_credentials', (select count(*) from public.provider_credentials),
  'storage_objects', (select count(*) from storage.objects),
  'qa_storage_objects', (select count(*) from storage.objects where name like '%qa-%'),
  'ledger_latest', (select max(version) from supabase_migrations.schema_migrations))"

fail=0
results=()
record() { results+=("$1: $2"); [ "$2" = PASS ] || fail=1; }

# ----------------------------------------------------------------- 1. baseline
say "1. fixture baseline (read-only)"
PGOPTIONS='-c default_transaction_read_only=on' psql "$STAGING_DATABASE_URL" -XAtc "$COUNTS_SQL" | tee "$OUT/counts-before.json"

# ----------------------------------------------------------------- 2. probe
if [ -z "$ONLY" ] || [ "$ONLY" = "probe" ]; then
  say "2. two-tenant database probe (rolls itself back)"
  psql "$STAGING_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f tests/sql/staging_two_tenant_probe.sql >"$OUT/probe.txt" 2>&1
  line=$(grep -o 'QA_PROBE_RESULT.*' "$OUT/probe.txt" | head -1)
  echo "${line:-<no QA_PROBE_RESULT line; see $OUT/probe.txt>}"
  # The probe ALWAYS ends with a deliberate exception (that is its rollback). Success is
  # "the result line is present and says fail=0", not psql's exit code.
  if [ -n "$line" ] && echo "$line" | grep -q ' fail=0 '; then record probe PASS; else record probe FAIL; fi
fi

# ----------------------------------------------------------------- 3. storage
if [ -z "$ONLY" ] || [ "$ONLY" = "storage" ]; then
  say "3. Storage HTTP ownership suite"
  bun test tests/integration/storage-ownership.test.ts >"$OUT/storage.txt" 2>&1
  rc=$?
  grep -E '^\s*[0-9]+ (pass|fail|skip)|\(fail\)|Cleanup incomplete' "$OUT/storage.txt"
  if [ $rc -eq 0 ] && grep -qE '^\s*9 pass' "$OUT/storage.txt" && ! grep -qE '^\s*[1-9][0-9]* skip' "$OUT/storage.txt"; then
    record storage PASS
  else
    record storage FAIL
  fi
fi

# ----------------------------------------------------------------- 4. browser
if [ -z "$ONLY" ] || [ "$ONLY" = "browser" ]; then
  say "4. two-tenant browser harness (verifies the Preview first)"
  node scripts/qa/two-tenant-browser-qa.mjs >"$OUT/browser.txt" 2>&1
  rc=$?
  tail -5 "$OUT/browser.txt"
  case $rc in 0) record browser PASS ;; 2) record browser REFUSED ;; *) record browser FAIL ;; esac
fi

# ----------------------------------------------------------------- 5. reconcile
say "5. fixture reconciliation (read-only)"
PGOPTIONS='-c default_transaction_read_only=on' psql "$STAGING_DATABASE_URL" -XAtc "$COUNTS_SQL" | tee "$OUT/counts-after.json"
if node -e '
  const [b, a] = process.argv.slice(1).map((f) => JSON.parse(require("fs").readFileSync(f, "utf8")));
  const diff = Object.keys(b).filter((k) => b[k] !== a[k]);
  if (diff.length) { console.log("CHANGED: " + diff.map((k) => `${k} ${b[k]} -> ${a[k]}`).join(", ")); process.exit(1); }
  if (a.qa_users || a.qa_strategies || a.qa_storage_objects) { console.log("QA fixtures remain"); process.exit(1); }
  console.log("before == after; no QA fixtures remain");
' "$OUT/counts-before.json" "$OUT/counts-after.json"; then record reconcile PASS; else record reconcile FAIL; fi

say "summary (evidence in $OUT)"
printf '%s\n' "${results[@]}" | tee "$OUT/summary.txt"
echo "commit $head · staging $STAGING_REF · $(date -u +%FT%TZ)" | tee -a "$OUT/summary.txt"
exit $fail
