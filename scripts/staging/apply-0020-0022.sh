#!/usr/bin/env bash
# =============================================================================
# Owner-operated: apply migrations 0020, 0021 and 0022 to STAGING ONLY, in that order,
# verifying each before the next. Supersedes apply-0020-0021.sh for the full chain.
#
#   QA_ENV_FILE=~/.config/fortaflow/staging-qa.env scripts/staging/apply-0020-0022.sh
#
# Run from a clean checkout of feat/sprint-03-strategy-confirmation-preferences that equals
# origin. Each migration is pushed from the exact reviewed commit that introduced it, so a
# dry-run can only ever list that one file:
#   0020  PR #15  b7e9dbd3f00cf69d7833eb767f6c1a578c29282f  (contains 0001-0020)
#   0021  PR #16  715863c4ff1631aed605a632ad45e514bbb4e610  (contains 0001-0021)
#   0022  this checkout (PR #18)                             (contains 0001-0022)
#
# For each step: the file's MD5, SHA-256 and size must equal the reviewed values in both
# this checkout and the pinned commit; `supabase db push --dry-run --remote=<staging>` must
# list exactly that file; the real push keeps the CLI's own interactive confirmation; the
# ledger is read back and must name that version; the step's checks must pass. A failed
# step stops the run before the next migration.
#
# Supabase CLI 3.x semantics this relies on (verified against 3.2.0 `--help`):
#   - `db push` targets the LOCAL database unless --remote[=<ref|url>] is given. Every
#     hosted call here passes --remote=<staging ref>; nothing runs without it.
#   - Hosted changes are confirmed interactively unless --yes is passed or SUPABASE_YES is
#     exported. This script never passes --yes and REFUSES to start if SUPABASE_YES is set.
#   - `db push` also updates vault secrets from config.toml unless --skip-vault; this script
#     passes --skip-vault so a push changes migrations only.
#
# Never: --yes, `supabase config push`, a rollback file outside a rolled-back test
# transaction, any statement against production, printing a secret, or SQL that writes
# storage.objects.
#
# Evidence: $OUT/summary.txt (+ one file per command). Exit: 0 all passed; 1 a step failed
# (stopped there); 2 refused before changing anything at that step.
# =============================================================================
set -uo pipefail

STAGING_REF="zmcuxkxtlnxqyigsxhdk"
PRODUCTION_REF="mviixxdgkwjbkqnsozkr"
BRANCH="${RUNNER_BRANCH:-feat/sprint-03-strategy-confirmation-preferences}"
PR15_SHA="b7e9dbd3f00cf69d7833eb767f6c1a578c29282f"
PR16_SHA="715863c4ff1631aed605a632ad45e514bbb4e610"

F0020="supabase/migrations/0020_ensure_rls_fail_closed.sql"
F0021="supabase/migrations/0021_immutable_strategy_evidence.sql"
F0022="supabase/migrations/0022_strategy_version_confirmations.sql"
# md5 sha256 bytes, as reviewed.
FP_0020="056bc24671de21bfc3209f81f1025a80 dbc8fcfc05d0d392d8c18b3252bc460a15f7ea2a5af8486b649184155c4649ba 17794"
FP_0021="1eea094cfb6279c74aedb2d994c98690 9519414bf9d417bd180624c1f87814f61ddaa999f8a33d1a495dc886ddc81a78 21729"
FP_0022="d2dfbf81f89c14e41b162605d8f917ff 028c23d230c849d29d78fb40a861b74bbe801b6729260b0cd82e87c53702ba47 19742"

refuse() { echo "REFUSING: $*" >&2; [ -n "${OUT:-}" ] && echo "REFUSED: $*" >>"$OUT/summary.txt"; exit 2; }
fail() { echo "FAILED: $*" >&2; [ -n "${OUT:-}" ] && echo "FAILED: $*" >>"$OUT/summary.txt"; exit 1; }
say() { printf '\n== %s\n' "$*"; [ -n "${OUT:-}" ] && printf '%s\n' "$*" >>"$OUT/summary.txt"; }
have() { command -v "$1" >/dev/null 2>&1; }
fingerprint() {
  local f=$1 m s b
  if have md5sum; then m=$(md5sum "$f" | cut -d' ' -f1); else m=$(md5 -q "$f"); fi
  if have sha256sum; then s=$(sha256sum "$f" | cut -d' ' -f1); else s=$(shasum -a 256 "$f" | cut -d' ' -f1); fi
  b=$(wc -c <"$f" | tr -d ' ')
  echo "$m $s $b"
}

# ------------------------------------------------------------------ confirmation guard
[ -z "${SUPABASE_YES+x}" ] || refuse "SUPABASE_YES is set in the environment; it would skip the CLI's hosted confirmation. Unset it."
for a in "$@"; do case "$a" in --yes|-y|--yes=*) refuse "--yes is never accepted." ;; esac; done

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
  [ -z "${SUPABASE_YES+x}" ] || refuse "QA_ENV_FILE sets SUPABASE_YES; remove it."
fi

# ------------------------------------------------------------------ 0. preflight
cd "$(git rev-parse --show-toplevel 2>/dev/null)" || refuse "not inside the repository checkout."
[ "$(git rev-parse --abbrev-ref HEAD)" = "$BRANCH" ] || refuse "checkout is not on $BRANCH."
[ -z "$(git status --porcelain)" ] || refuse "working tree is not clean."
git fetch -q origin "$BRANCH" 2>/dev/null || refuse "could not fetch origin/$BRANCH."
HEAD_SHA=$(git rev-parse HEAD)
[ "$HEAD_SHA" = "$(git rev-parse "origin/$BRANCH")" ] || refuse "local HEAD is not origin/$BRANCH."
for sha in "$PR15_SHA" "$PR16_SHA"; do
  git cat-file -e "$sha^{commit}" 2>/dev/null || git fetch -q origin "$sha" 2>/dev/null || refuse "commit $sha is not available."
  git merge-base --is-ancestor "$sha" HEAD || refuse "$sha is not an ancestor of this checkout."
done
for tool in git psql supabase; do have "$tool" || refuse "$tool is not installed."; done
CLI_VERSION=$(supabase --version 2>/dev/null | tail -1)
case "$CLI_VERSION" in 3.*) ;; *) refuse "Supabase CLI is '$CLI_VERSION'; 3.x is required (--remote=<ref>)." ;; esac
[ -n "${STAGING_DATABASE_URL:-}" ] || refuse "STAGING_DATABASE_URL is not set."
case "$STAGING_DATABASE_URL" in *"$PRODUCTION_REF"*) refuse "STAGING_DATABASE_URL names PRODUCTION." ;; esac
case "$STAGING_DATABASE_URL" in *"$STAGING_REF"*) ;; *) refuse "STAGING_DATABASE_URL does not name $STAGING_REF." ;; esac
for n in 0020 0021 0022; do
  fvar="F$n"; pvar="FP_$n"
  [ "$(fingerprint "${!fvar}")" = "${!pvar}" ] || refuse "${!fvar} fingerprint is not the reviewed one."
done
# The host only, never the password.
DB_HOST=$(printf '%s' "$STAGING_DATABASE_URL" | sed -E 's#^[a-z]+://([^@]*@)?([^/:?]+).*#\2#')

OUT="${QA_OUT_DIR:-$HOME/fortaflow-qa/migrations-0022-$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$OUT" && chmod 700 "$OUT" || refuse "cannot create $OUT."
: >"$OUT/summary.txt"
say "FortaFlow staging migration run (0020 -> 0021 -> 0022)"
say "timestamp_utc: $(date -u +%FT%TZ)"
say "tested_commit: $HEAD_SHA ($BRANCH)"
say "supabase_cli: $CLI_VERSION"
say "target: staging project $STAGING_REF, database host $DB_HOST"
say "production: $PRODUCTION_REF is never targeted by this script (refused if named)"
for n in 0020 0021 0022; do fvar="F$n"; say "fingerprint $n: $(fingerprint "${!fvar}") ${!fvar}"; done

PSQL=(psql "$STAGING_DATABASE_URL" -X -v ON_ERROR_STOP=1)
RO=(env PGOPTIONS='-c default_transaction_read_only=on')
ledger_latest() { "${RO[@]}" "${PSQL[@]}" -At -c "select max(version) from supabase_migrations.schema_migrations"; }
ledger_dump() {
  "${RO[@]}" "${PSQL[@]}" -At -c "select string_agg(version || coalesce(' ' || name, ''), ', ' order by version) from supabase_migrations.schema_migrations" >"$OUT/ledger-$1.txt" 2>&1 \
    || fail "cannot read the ledger ($1)."
  say "ledger $1: $(cat "$OUT/ledger-$1.txt")"
}
# Read-only catalog snapshot: triggers on the evidence tables and the SECURITY/search_path
# of every function 0020-0022 own.
catalog() {
  "${RO[@]}" "${PSQL[@]}" -At >"$OUT/catalog-$1.txt" 2>&1 <<'SQL' || fail "catalog read failed ($1)."
select 'trigger|' || c.relname || '|' || t.tgname || '|' || t.tgtype || '|' || t.tgenabled::text || '|' || p.proname
from pg_trigger t join pg_class c on c.oid = t.tgrelid join pg_proc p on p.oid = t.tgfoid
where not t.tgisinternal and c.relnamespace = 'public'::regnamespace
  and c.relname in ('strategy_versions','backtests','backtest_trades','strategy_version_confirmations')
union all
select 'function|' || p.proname || '|secdef=' || p.prosecdef || '|' || coalesce(array_to_string(p.proconfig, ';'), '-')
from pg_proc p
where p.pronamespace = 'public'::regnamespace
  and p.proname in ('rls_auto_enable','strategy_versions_immutable','evidence_cascade_only_delete',
                    'backtests_lifecycle','backtest_trades_immutable','evidence_no_truncate',
                    'confirm_strategy_version','backtests_require_confirmation',
                    'confirmation_immutable','confirmation_cascade_only','confirmation_no_truncate')
union all
select 'event_trigger|' || evtname || '|' || evtenabled::text from pg_event_trigger where evtname = 'ensure_rls'
order by 1;
SQL
  say "catalog $1: $(grep -c '' "$OUT/catalog-$1.txt") rows (catalog-$1.txt)"
}

# Dry-run in $1 must list exactly $2; then push with the CLI's own confirmation prompt.
push_exactly() {
  local dir=$1 expected=$2 tag=$3 listed rc
  (cd "$dir" && supabase db push --dry-run --skip-vault --remote="$STAGING_REF") >"$OUT/dryrun-$tag.txt" 2>&1
  rc=$?
  say "command: supabase db push --dry-run --skip-vault --remote=$STAGING_REF (in $(git -C "$dir" rev-parse HEAD)) exit=$rc"
  [ "$rc" -eq 0 ] || { cat "$OUT/dryrun-$tag.txt"; fail "dry-run for $tag failed."; }
  cat "$OUT/dryrun-$tag.txt"
  listed=$(grep -oE '[0-9]{4}_[a-z0-9_]+\.sql' "$OUT/dryrun-$tag.txt" | sort -u | tr '\n' ' ')
  [ "$listed" = "$expected " ] || refuse "dry-run lists '${listed:-nothing}', expected exactly $expected."
  say "dry-run lists exactly $expected. Pushing to STAGING $STAGING_REF; the CLI asks you to confirm."
  (cd "$dir" && supabase db push --skip-vault --remote="$STAGING_REF") 2>&1 | tee "$OUT/push-$tag.txt"
  rc=${PIPESTATUS[0]}
  say "command: supabase db push --skip-vault --remote=$STAGING_REF exit=$rc"
  [ "$rc" -eq 0 ] || fail "supabase db push for $tag did not succeed (declined or error)."
}

# Runs a SQL file (all of which roll back) and requires a marker line.
run_and_expect() {
  local file=$1 marker=$2 tag=$3 rc
  "${PSQL[@]}" -f "$file" >"$OUT/$tag.txt" 2>&1
  rc=$?
  if [ "$rc" -eq 0 ] && grep -qE "$marker" "$OUT/$tag.txt"; then
    say "check $tag: psql -f $file exit=$rc PASS ($(grep -oE "$marker" "$OUT/$tag.txt" | tail -1))"
  else
    tail -25 "$OUT/$tag.txt"; fail "check $tag: psql -f $file exit=$rc (see $OUT/$tag.txt)"
  fi
}
# Runs a read-only check file and requires exactly $2 'ok' rows and no 'NOT OK'.
check_count() {
  local file=$1 want=$2 tag=$3 rc n
  "${RO[@]}" "${PSQL[@]}" -At -f "$file" >"$OUT/$tag.txt" 2>&1
  rc=$?
  # Unaligned output: the 0020 check prints 'label|expected|actual|ok', the 0021/0022 checks
  # print 'ok|label'.
  n=$(grep -cE '^ok\||\|ok$' "$OUT/$tag.txt")
  if [ "$rc" -eq 0 ] && [ "$n" = "$want" ] && ! grep -q 'NOT OK' "$OUT/$tag.txt"; then
    say "check $tag: psql -f $file exit=$rc PASS ($n/$want ok)"
  else
    cat "$OUT/$tag.txt"; fail "check $tag: psql -f $file exit=$rc ($n/$want ok)"
  fi
}

latest=$(ledger_latest) || refuse "cannot read the staging migration ledger."
ledger_dump before
catalog before
case "$latest" in 0019|0020|0021|0022) ;; *) refuse "staging ledger is at $latest; expected 0019-0022." ;; esac

TMP=$(mktemp -d)
cleanup() { for w in "$TMP"/pr15 "$TMP"/pr16; do [ -d "$w" ] && git worktree remove --force "$w"; done; rm -rf "$TMP"; }
trap cleanup EXIT
pinned() { # $1 tag, $2 sha, $3 file var -> worktree path, verified fingerprint
  git worktree add -q --detach "$TMP/$1" "$2" || fail "could not check out $2."
  [ "$(fingerprint "$TMP/$1/${!3}")" = "$(eval echo "\$FP_${3#F}")" ] || refuse "$2 has a different ${!3}."
}

# ------------------------------------------------------------------ 0020
if [ "$latest" = "0019" ]; then
  say "step 1: apply 0020 from PR #15 @ $PR15_SHA"
  pinned pr15 "$PR15_SHA" F0020
  push_exactly "$TMP/pr15" "0020_ensure_rls_fail_closed.sql" 0020
  latest=$(ledger_latest); [ "$latest" = "0020" ] || fail "ledger reads $latest after pushing 0020."
  ledger_dump after-0020; catalog after-0020
fi
say "step 2: verify 0020"
check_count supabase/checks/0020_ensure_rls_fail_closed_check.sql 14 check-0020
run_and_expect supabase/checks/0020_hosted_acceptance.sql 'QA_0020_ACCEPTANCE pass=[0-9]+ fail=0 skip=0' acceptance-0020

# ------------------------------------------------------------------ 0021
if [ "$latest" = "0020" ]; then
  say "step 3: 0021 rollback parity (rolled back), then apply 0021 from PR #16 @ $PR16_SHA"
  run_and_expect tests/sql/evidence_rollback_parity.sql 'Rollback parity passed' parity-0021
  pinned pr16 "$PR16_SHA" F0021
  push_exactly "$TMP/pr16" "0021_immutable_strategy_evidence.sql" 0021
  latest=$(ledger_latest); [ "$latest" = "0021" ] || fail "ledger reads $latest after pushing 0021."
  ledger_dump after-0021; catalog after-0021
fi
say "step 4: verify 0021 (evidence, permissions, triggers, functions)"
check_count supabase/checks/0021_immutable_strategy_evidence_check.sql 7 check-0021
run_and_expect tests/sql/evidence_immutability.sql 'Evidence immutability tests passed' evidence-0021
run_and_expect tests/sql/parent_ownership.sql 'Parent-ownership tests passed' parent-ownership-0021

# ------------------------------------------------------------------ 0022
if [ "$latest" = "0021" ]; then
  say "step 5: 0022 rollback parity (rolled back), then apply 0022 from this checkout @ $HEAD_SHA"
  run_and_expect tests/sql/confirmation_rollback_parity.sql 'Confirmation rollback parity passed' parity-0022
  push_exactly "$PWD" "0022_strategy_version_confirmations.sql" 0022
  latest=$(ledger_latest); [ "$latest" = "0022" ] || fail "ledger reads $latest after pushing 0022."
  ledger_dump after-0022; catalog after-0022
fi
say "step 6: verify 0022 (and that 0020/0021 still hold at 0022)"
check_count supabase/checks/0022_strategy_version_confirmations_check.sql 9 check-0022
run_and_expect tests/sql/version_confirmation.sql 'Version confirmation tests passed' version-confirmation-0022
check_count supabase/checks/0021_immutable_strategy_evidence_check.sql 7 check-0021-at-0022
run_and_expect tests/sql/evidence_immutability.sql 'Evidence immutability tests passed' evidence-at-0022
run_and_expect tests/sql/parent_ownership.sql 'Parent-ownership tests passed' parent-ownership-at-0022
check_count supabase/checks/0020_ensure_rls_fail_closed_check.sql 14 check-0020-at-0022

# ------------------------------------------------------------------ advisor + close
supabase db advisors --remote="$STAGING_REF" --type security --level info --fail-on none >"$OUT/advisor-security.txt" 2>&1
rc=$?
say "command: supabase db advisors --remote=$STAGING_REF --type security --level info exit=$rc (advisor-security.txt)"
[ "$rc" -eq 0 ] || say "WARNING: Security Advisor could not be read by the CLI; read it in the dashboard and attach it."
ledger_dump final; catalog final
say "DONE: staging at $(ledger_latest); commit $HEAD_SHA; $(date -u +%FT%TZ)"
say "Production ($PRODUCTION_REF) was not targeted by any command in this run."
exit 0
