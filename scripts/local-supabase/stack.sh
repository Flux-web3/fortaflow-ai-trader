#!/usr/bin/env bash
# Local Supabase lifecycle for development, DB/RLS tests and the real-auth E2E.
#
#   scripts/local-supabase/stack.sh start     # start (Postgres, GoTrue, PostgREST, Kong), migrate, seed
#   scripts/local-supabase/stack.sh reset     # drop + re-apply every migration, then re-seed
#   scripts/local-supabase/stack.sh seed      # (re)seed users A and B
#   scripts/local-supabase/stack.sh reset-at V  # rebuild at migration V (e.g. 0026), then seed
#   scripts/local-supabase/stack.sh test      # Auth/RLS test (real stack) + the repo SQL suites
#   scripts/local-supabase/stack.sh env       # print LOCAL_SUPABASE_* exports (contains local keys)
#   scripts/local-supabase/stack.sh stop      # stop and discard the stack (no backup)
#
# Local only. Every URL is checked to be loopback by env.mjs / the test. No Staging or
# Production credential is read, and none may be added here.
#
# SUPABASE_CLI overrides the CLI binary (defaults to the project's devDependency).
# SUPABASE_INTERNAL_IMAGE_REGISTRY=docker.io works around a public.ecr.aws pull limit.
set -euo pipefail
cd "$(dirname "$0")/../.."

CLI="${SUPABASE_CLI:-node_modules/.bin/supabase}"
export SUPABASE_CLI="$CLI"
# Only the services the app and tests use. Storage is one of them: account deletion must be
# proved against real files (SPR-09).
EXCLUDE="studio,imgproxy,realtime,edge-runtime,logflare,vector,supavisor,mailpit,postgres-meta"

# Second factors, for the deletion tests. Not in config.toml: that file could be pushed to a project.
export SUPABASE_AUTH_MFA_TOTP_ENROLL_ENABLED=true SUPABASE_AUTH_MFA_TOTP_VERIFY_ENABLED=true

load_env() {
  local out
  out="$("$CLI" status -o env 2>/dev/null)"
  LOCAL_SUPABASE_URL="$(sed -n 's/^API_URL="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' <<<"$out")"
  LOCAL_SUPABASE_ANON_KEY="$(sed -n 's/^ANON_KEY="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' <<<"$out")"
  LOCAL_SUPABASE_SERVICE_ROLE_KEY="$(sed -n 's/^SERVICE_ROLE_KEY="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' <<<"$out")"
  LOCAL_SUPABASE_JWT_SECRET="$(sed -n 's/^JWT_SECRET="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' <<<"$out")"
  LOCAL_SUPABASE_DB_URL="$(sed -n 's/^DB_URL="\{0,1\}\([^"]*\)"\{0,1\}$/\1/p' <<<"$out")"
  case "$LOCAL_SUPABASE_URL" in
    http://127.0.0.1:*|http://localhost:*) ;;
    *) echo "refusing: API URL is not loopback" >&2; exit 2 ;;
  esac
  export LOCAL_SUPABASE_URL LOCAL_SUPABASE_ANON_KEY LOCAL_SUPABASE_SERVICE_ROLE_KEY \
    LOCAL_SUPABASE_JWT_SECRET LOCAL_SUPABASE_DB_URL
}

db_container() { docker ps --format '{{.Names}}' | grep '^supabase_db_' | head -1; }

# Seeds only once PostgREST serves the migrated schema (see api-schema.mjs: a reset can
# leave it with a cache from part-way through the migrations).
seed_users() {
  # The gate as production will have it once account deletion is on, so every suite runs through it.
  docker exec -i -e PGPASSWORD=postgres "$(db_container)" sh -c \
    'if [ "$(psql -h 127.0.0.1 -U postgres -XAtc "select to_regclass('"'public.database_gate'"') is not null")" = t ]; then psql -h 127.0.0.1 -U postgres -Xq -v ON_ERROR_STOP=1; fi' \
    < scripts/ops/gate-arm.sql
  node scripts/local-supabase/api-schema.mjs "$(db_container)"
  node scripts/local-supabase/seed.mjs
}

# Rollback-parity suites prove a rollback restores the catalog to its pre-migration state,
# so each needs a database AT the migration before its own. At the latest migration they
# are reported as NOT RUN (never as a pass); `stack.sh parity` rebuilds the database at
# the right version for each and runs it for real.
parity_target() {
  case "$1" in
    evidence_rollback_parity.sql) echo 0020 ;;
    confirmation_rollback_parity.sql) echo 0021 ;;
    lineage_rollback_parity.sql) echo 0022 ;;
    spec_rollback_parity.sql) echo 0023 ;;
    vie_alerts_rollback_parity.sql) echo 0024 ;;
    # 0027 depends on neither 0025 nor 0026: proved at main's order (0026) and at
    # production's (0024). Space-separated targets are each run.
    journal_attribution_rollback_parity.sql) echo "0026 0024" ;;
    # SPR-09 (0028-0030) depends on none of 0025-0027.
    spr09_rollback_parity.sql) echo "0027 0026 0024" ;;
    # 0031 depends on none of 0025-0030: proved at main's order (0027) and production's (0024).
    connection_disconnect_rollback_parity.sql) echo "0030 0027 0024" ;;
    # 0032 needs 0029 only: proved after everything (0031) and on production's 0024 + 0029.
    deletion_coverage_rollback_parity.sql) echo "0031 0024" ;;
    # 0033 needs 0032: proved at 0032, and on production's 0024 + 0031 + 0029 + 0032.
    deletion_history_rollback_parity.sql) echo "0032 0024" ;;
    # 0034 needs 0033: proved at 0033, and on production's 0024 + 0031 + 0029 + 0032 + 0033.
    restore_gate_rollback_parity.sql) echo "0033 0024" ;;
    *) echo "" ;;
  esac
}

copy_repo() {
  local c="$1"
  docker exec "$c" rm -rf /tmp/repo
  docker exec "$c" mkdir -p /tmp/repo/tests /tmp/repo/supabase /tmp/repo/scripts
  docker cp scripts/ops "$c":/tmp/repo/scripts/ >/dev/null
  docker cp tests/sql "$c":/tmp/repo/tests/ >/dev/null
  docker cp supabase/migrations "$c":/tmp/repo/supabase/ >/dev/null
  docker cp supabase/rollback "$c":/tmp/repo/supabase/ >/dev/null
}

# One suite, from the repository root (suites \i migrations and rollbacks by that path).
run_suite() {
  local c="$1" n="$2"
  docker exec -e PGOPTIONS="-c storage.allow_delete_query=true" -w /tmp/repo "$c" \
    psql -U postgres -v ON_ERROR_STOP=1 -q -f "tests/sql/$n" >/dev/null 2>/tmp/sql-$$.err
}

# The first line that says why a suite failed: its own FAIL message when there is one
# (a suite may print an expected, tested refusal before it), else the first ERROR.
suite_error() {
  { grep -m1 'FAIL' /tmp/sql-$$.err || grep -m1 ERROR /tmp/sql-$$.err; } | cut -c1-200
}

sql_suites() {
  local c; c="$(db_container)"
  copy_repo "$c"
  local fail=0
  for f in tests/sql/*.sql; do
    local n; n="$(basename "$f")"
    if [ "$n" = "parent_ownership_migration.sql" ]; then
      echo "SQL $n: NOT RUN (needs a database at migration 0015; this one is at the latest)"; continue
    fi
    if [ -n "$(parity_target "$n")" ]; then
      echo "SQL $n: NOT RUN (needs a database at migration $(parity_target "$n"); run: stack.sh parity)"; continue
    fi
    # storage.allow_delete_query: newer storage schemas block direct DELETE from
    # storage.objects; the suites clean up inside a rolled-back transaction.
    if run_suite "$c" "$n"; then
      echo "SQL $n: PASS"
    elif [ "$n" = "advisor_hardening.sql" ] && \
      grep -q 'ADV FAIL: a table created by authenticated came out with RLS off' /tmp/sql-$$.err; then
      # Known, documented environment difference (docs/vie/local-supabase.md): on
      # supabase/postgres 17.12 supautils lists `authenticated` as a reserved role and
      # skips user event triggers for its DDL, so the in-test ensure_rls copy never
      # fires. API roles hold no CREATE on public, so nothing is exposed. Any OTHER
      # failure in this suite still fails the gate.
      echo "SQL $n: KNOWN-ENV-DIFF (3D: event trigger skipped for reserved role authenticated)"
    elif [ "$n" = "ensure_rls.sql" ] && \
      grep -q 'ensure_rls.sql:286: ERROR:  permission denied for schema public' /tmp/sql-$$.err; then
      # Known, documented environment difference (docs/vie/local-supabase.md): the local
      # `postgres` role is not a superuser, and §3 reassigns rls_auto_enable() to a probe
      # role without CREATE on public, which only a superuser may do. §1-§2 ran and passed;
      # §3 onwards did not run here. The same failure occurs at 0023 (before 0024).
      echo "SQL $n: KNOWN-ENV-DIFF (§3 not run: local postgres is not a superuser; §1-§2 passed)"
    else
      echo "SQL $n: FAIL — $(suite_error)"; fail=1
    fi
  done
  rm -f /tmp/sql-$$.err
  return $fail
}

# Each rollback-parity suite against a database rebuilt at the migration before its own,
# then the database is reset to the latest migration and re-seeded.
parity_suites() {
  local fail=0 f n v c
  for f in tests/sql/*_rollback_parity.sql; do
    n="$(basename "$f")"
    [ -n "$(parity_target "$n")" ] || { echo "PARITY $n: no target version known"; fail=1; continue; }
    for v in $(parity_target "$n"); do
      "$CLI" db reset --local --version "$v" >/dev/null 2>&1 || { echo "PARITY $n: could not reset to $v"; fail=1; continue; }
      c="$(db_container)"; copy_repo "$c"
      if run_suite "$c" "$n"; then echo "PARITY $n (at $v): PASS"
      else echo "PARITY $n (at $v): FAIL — $(suite_error)"; fail=1; fi
    done
  done
  rm -f /tmp/sql-$$.err
  "$CLI" db reset --local >/dev/null 2>&1 && seed_users
  return $fail
}

case "${1:-}" in
  start)
    "$CLI" start -x "$EXCLUDE"
    seed_users ;;
  reset)
    "$CLI" db reset --local
    seed_users ;;
  seed)
    seed_users ;;
  reset-at)
    # Rebuild the local database at an EARLIER migration and seed it, e.g. 0026 for the
    # SPR-08 flag-off E2E (a database without 0027, as production is). Local only.
    [ -n "${2:-}" ] || { echo "usage: stack.sh reset-at <migration version>"; exit 1; }
    "$CLI" db reset --local --version "$2"
    seed_users ;;
  test)
    load_env
    node scripts/local-supabase/seed.mjs --check
    REQUIRE_LOCAL_SUPABASE=1 bun test tests/db
    sql_suites ;;
  sql)
    sql_suites ;;
  parity)
    parity_suites ;;
  env)
    load_env
    echo "export LOCAL_SUPABASE_URL='$LOCAL_SUPABASE_URL'"
    echo "export LOCAL_SUPABASE_ANON_KEY='$LOCAL_SUPABASE_ANON_KEY'"
    echo "export LOCAL_SUPABASE_SERVICE_ROLE_KEY='$LOCAL_SUPABASE_SERVICE_ROLE_KEY'"
    echo "export LOCAL_SUPABASE_JWT_SECRET='$LOCAL_SUPABASE_JWT_SECRET'" ;;
  stop)
    "$CLI" stop --no-backup ;;
  *)
    sed -n '2,14p' "$0"; exit 1 ;;
esac
