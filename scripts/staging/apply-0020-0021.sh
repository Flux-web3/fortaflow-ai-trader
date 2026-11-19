#!/usr/bin/env bash
# =============================================================================
# Owner-operated: apply migrations 0020 then 0021 to STAGING ONLY, verifying each.
#
#   QA_ENV_FILE=~/.config/fortaflow/staging-qa.env scripts/staging/apply-0020-0021.sh
#
# Order is mandatory and enforced:
#   0. preflight: this branch, clean, equal to origin; Supabase CLI 3.x; psql; the
#      database URL names staging and not production; both migration files have the
#      reviewed MD5s.
#   1. staging at 0019 -> push 0020 from a temporary checkout of PR #15's exact commit
#      (it contains 0001-0020 only), after a dry-run that must list exactly 0020.
#   2. verify 0020: ledger, supabase/checks/0020_ensure_rls_fail_closed_check.sql,
#      supabase/checks/0020_hosted_acceptance.sql (read-back, canary RLS, fail-closed
#      proof; rolls back). Stops unless all pass.
#   3. staging at 0020 -> rollback-parity test for 0021 (applies 0021 and its rollback
#      inside one transaction, then rolls back), then push 0021 from this checkout after
#      a dry-run that must list exactly 0021.
#   4. verify 0021: ledger, the read-only check, tests/sql/evidence_immutability.sql
#      and tests/sql/parent_ownership.sql (each rolls back). No suite that writes
#      storage.objects is run against the hosted project.
# Resumable: started at 0020 it goes to step 3; at 0021 it only verifies.
#
# Every `supabase db push` keeps the CLI's own interactive confirmation. This script
# never passes --yes, never touches production, never runs a rollback file outside a
# rolled-back test transaction, and never prints a secret.
#
# Exit: 0 all steps passed; 1 a step failed (stops there); 2 refused before changing
# anything at that step.
# =============================================================================
set -uo pipefail

STAGING_REF="zmcuxkxtlnxqyigsxhdk"
PRODUCTION_REF="mviixxdgkwjbkqnsozkr"
BRANCH="ccr-3406d4c6-7ca5we-ffb090"
PR15_SHA="b7e9dbd3f00cf69d7833eb767f6c1a578c29282f"
F0020="supabase/migrations/0020_ensure_rls_fail_closed.sql"
F0021="supabase/migrations/0021_immutable_strategy_evidence.sql"
MD5_0020="056bc24671de21bfc3209f81f1025a80"
MD5_0021="1eea094cfb6279c74aedb2d994c98690"

refuse() { echo "REFUSING: $*" >&2; exit 2; }
fail() { echo "FAILED: $*" >&2; [ -n "${OUT:-}" ] && echo "FAILED: $*" >>"$OUT/summary.txt"; exit 1; }
say() { printf '\n== %s\n' "$*"; [ -n "${OUT:-}" ] && printf '%s\n' "$*" >>"$OUT/summary.txt"; }
have() { command -v "$1" >/dev/null 2>&1; }
md5of() { if have md5sum; then md5sum "$1" | cut -d' ' -f1; else md5 -q "$1"; fi; }

# ------------------------------------------------------------------ secrets
if [ -n "${QA_ENV_FILE:-}" ]; then
  [ -f "$QA_ENV_FILE" ] || refuse "QA_ENV_FILE does not exist."
  case "$(cd "$(dirname "$QA_ENV_FILE")" && pwd)/" in
    "$(git rev-parse --show-toplevel 2>/dev/null)/"*) refuse "QA_ENV_FILE is inside the repository." ;;
  esac
  perms=$(stat -c '%a' "$QA_ENV_FILE" 2>/dev/null || stat -f '%Lp' "$QA_ENV_FILE")
  [ "$perms" = "600" ] || [ "$perms" = "400" ] || refuse "QA_ENV_FILE must be chmod 600 (is $perms)."
  set -a
  # shellcheck disable=SC1090
  . "$QA_ENV_FILE"
  set +a
fi

# ------------------------------------------------------------------ 0. preflight
cd "$(git rev-parse --show-toplevel 2>/dev/null)" || refuse "not inside the repository checkout."
[ "$(git rev-parse --abbrev-ref HEAD)" = "$BRANCH" ] || refuse "checkout is not on $BRANCH."
[ -z "$(git status --porcelain)" ] || refuse "working tree is not clean."
git fetch -q origin "$BRANCH" "$PR15_SHA" 2>/dev/null || git fetch -q origin || refuse "could not fetch origin."
HEAD_SHA=$(git rev-parse HEAD)
[ "$HEAD_SHA" = "$(git rev-parse "origin/$BRANCH")" ] || refuse "local HEAD is not origin/$BRANCH."
for tool in git psql supabase; do have "$tool" || refuse "$tool is not installed."; done
sv=$(supabase --version 2>/dev/null | tail -1)
case "$sv" in 3.*) ;; *) refuse "Supabase CLI is '$sv'; 3.x is required (--remote=<ref>)." ;; esac
[ -n "${STAGING_DATABASE_URL:-}" ] || refuse "STAGING_DATABASE_URL is not set."
case "$STAGING_DATABASE_URL" in *"$PRODUCTION_REF"*) refuse "STAGING_DATABASE_URL names PRODUCTION." ;; esac
case "$STAGING_DATABASE_URL" in *"$STAGING_REF"*) ;; *) refuse "STAGING_DATABASE_URL does not name $STAGING_REF." ;; esac
[ "$(md5of "$F0020")" = "$MD5_0020" ] || refuse "$F0020 MD5 is not the reviewed $MD5_0020."
[ "$(md5of "$F0021")" = "$MD5_0021" ] || refuse "$F0021 MD5 is not the reviewed $MD5_0021."

OUT="${QA_OUT_DIR:-$HOME/fortaflow-qa/migrations-$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$OUT" && chmod 700 "$OUT"
say "checkout $BRANCH @ $HEAD_SHA; CLI $sv; target $STAGING_REF; evidence in $OUT"

PSQL=(psql "$STAGING_DATABASE_URL" -X -v ON_ERROR_STOP=1)
ledger_latest() {
  PGOPTIONS='-c default_transaction_read_only=on' "${PSQL[@]}" -At \
    -c "select max(version) from supabase_migrations.schema_migrations"
}

# Runs one dry-run in directory $1 and requires it to list exactly migration $2, then
# pushes with the CLI's own confirmation prompt.
push_exactly() {
  local dir=$1 expected=$2 tag=$3 listed
  (cd "$dir" && supabase db push --dry-run --remote="$STAGING_REF") >"$OUT/dryrun-$tag.txt" 2>&1 \
    || { cat "$OUT/dryrun-$tag.txt"; fail "dry-run for $tag failed."; }
  cat "$OUT/dryrun-$tag.txt"
  listed=$(grep -oE '[0-9]{4}_[a-z0-9_]+\.sql' "$OUT/dryrun-$tag.txt" | sort -u | tr '\n' ' ')
  [ "$listed" = "$expected " ] || refuse "dry-run lists '${listed:-nothing}', expected exactly $expected."
  say "dry-run lists exactly $expected. Pushing to STAGING $STAGING_REF; the CLI asks you to confirm."
  (cd "$dir" && supabase db push --remote="$STAGING_REF") 2>&1 | tee "$OUT/push-$tag.txt"
  [ "${PIPESTATUS[0]}" -eq 0 ] || fail "supabase db push for $tag did not succeed (declined or error)."
}

# Runs a SQL file and requires a marker line in its output.
run_and_expect() {
  local file=$1 marker=$2 tag=$3
  "${PSQL[@]}" -f "$file" >"$OUT/$tag.txt" 2>&1
  if grep -qE "$marker" "$OUT/$tag.txt"; then say "PASS $tag"; else tail -25 "$OUT/$tag.txt"; fail "$tag (see $OUT/$tag.txt)"; fi
}

latest=$(ledger_latest) || refuse "cannot read the staging migration ledger."
say "staging ledger latest: $latest"
case "$latest" in 0019|0020|0021) ;; *) refuse "staging ledger is at $latest; expected 0019, 0020 or 0021." ;; esac

# ------------------------------------------------------------------ 1-2. 0020
if [ "$latest" = "0019" ]; then
  say "1. apply 0020 from PR #15 at $PR15_SHA"
  TMP=$(mktemp -d)
  git worktree add -q --detach "$TMP/pr15" "$PR15_SHA" || fail "could not check out $PR15_SHA."
  [ "$(md5of "$TMP/pr15/$F0020")" = "$MD5_0020" ] || { git worktree remove --force "$TMP/pr15"; refuse "PR #15 checkout has a different 0020."; }
  push_exactly "$TMP/pr15" "0020_ensure_rls_fail_closed.sql" 0020
  git worktree remove --force "$TMP/pr15"
  latest=$(ledger_latest)
  [ "$latest" = "0020" ] || fail "ledger reads $latest after pushing 0020."
fi
if [ "$latest" = "0020" ] || [ "$latest" = "0021" ]; then
  say "2. verify 0020"
  "${PSQL[@]}" -f supabase/checks/0020_ensure_rls_fail_closed_check.sql >"$OUT/check-0020.txt" 2>&1 \
    || fail "0020 check script errored (see $OUT/check-0020.txt)."
  n_ok=$(grep -cE '\| ok$' "$OUT/check-0020.txt")
  [ "$n_ok" = "14" ] || fail "0020 check has $n_ok of 14 facts ok (see $OUT/check-0020.txt)."
  say "PASS check-0020 (14/14 facts ok)"
  run_and_expect supabase/checks/0020_hosted_acceptance.sql 'QA_0020_ACCEPTANCE pass=[0-9]+ fail=0 skip=0' acceptance-0020
fi

# ------------------------------------------------------------------ 3. 0021
if [ "$latest" = "0020" ]; then
  say "3. 0021: rollback parity first (rolled back), then apply"
  run_and_expect tests/sql/evidence_rollback_parity.sql 'Rollback parity passed' parity-0021
  push_exactly "$PWD" "0021_immutable_strategy_evidence.sql" 0021
  latest=$(ledger_latest)
  [ "$latest" = "0021" ] || fail "ledger reads $latest after pushing 0021."
fi

# ------------------------------------------------------------------ 4. verify 0021
say "4. verify 0021"
"${PSQL[@]}" -At -f supabase/checks/0021_immutable_strategy_evidence_check.sql >"$OUT/check-0021.txt" 2>&1 \
  || fail "0021 check script errored (see $OUT/check-0021.txt)."
cat "$OUT/check-0021.txt"
[ "$(grep -c '^ok|' "$OUT/check-0021.txt")" = "7" ] && ! grep -q '^NOT OK' "$OUT/check-0021.txt" \
  || fail "0021 check is not 7/7 ok."
say "PASS check-0021 (7/7 ok)"
run_and_expect tests/sql/evidence_immutability.sql 'Evidence immutability tests passed' evidence-0021
run_and_expect tests/sql/parent_ownership.sql 'Parent-ownership tests passed' parent-ownership
# Not run here: tests/sql/rls_core.sql on this branch still writes storage.objects
# directly, which must never happen on a hosted project. Hosted core-RLS acceptance is
# PR #12's two-tenant probe (no Storage DML) via scripts/qa/run-staging-acceptance.sh.

say "DONE: staging at $(ledger_latest); commit $HEAD_SHA; $(date -u +%FT%TZ)"
say "Next: read the Security Advisor for $STAGING_REF and send $OUT/summary.txt for review."
exit 0
