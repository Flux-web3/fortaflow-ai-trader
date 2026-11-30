#!/usr/bin/env bash
# =============================================================================
# Owner-operated: apply migration 0023 (strategy version lineage, FFB-006) to STAGING
# ONLY, together with the SPR-04 application, and verify it.
#
#   QA_ENV_FILE=~/.config/fortaflow/staging-qa.env scripts/staging/apply-0023.sh \
#     --expect <full SHA of this checkout> --preview-url https://<preview>.vercel.app
#
# 0023 turns the old three-argument save into a refusal and blocks direct version
# inserts, so it must ship WITH this branch's app (docs/sprint-04-version-lineage.md §5).
# The runner therefore refuses unless a Preview of exactly this commit, built against
# Staging, is confirmed first; then it applies 0023 and immediately probes the hosted
# PostgREST path.
#
# Env file (chmod 600, outside the repo; names only, values never printed):
#   STAGING_DATABASE_URL      postgres URL of the staging project (names zmcuxkxtlnxqyigsxhdk)
#   STAGING_SUPABASE_URL      https://zmcuxkxtlnxqyigsxhdk.supabase.co
#   STAGING_SUPABASE_ANON_KEY staging anon key
#   STAGING_SERVICE_ROLE_KEY  staging service-role key (only to create and delete the one
#                             throwaway probe user; never production's)
#
# Steps; any failure stops the run:
#   0  preflight: clean checkout of feat/spr-04-version-lineage equal to origin and to
#      --expect; CLI 3.x; staging target only; 0023 fingerprint is the reviewed one.
#   1  ledger must be exactly 0001-0022 (0020 -> 0021 -> 0022 already applied).
#   2  Preview: exact https *.vercel.app (no production alias); its bundle names the
#      staging project and not production; the owner types the commit Vercel shows for
#      it, which must equal --expect.
#   3  rollback-parity rehearsal for 0023 on staging, inside one rolled-back transaction.
#   4  dry-run lists exactly 0023; push with the CLI's own interactive confirmation.
#   5  ledger reads 0023; 0023 check 10/10; lineage suite; 0020/0021/0022 still hold.
#   6  hosted PostgREST probe as a throwaway user: create, save, a STALE save must answer
#      HTTP 409 (PT409) promptly, an identical retry replays, a reused request id is
#      refused; then the user is deleted (cascade) and its absence verified.
#   7  Security Advisor; summary.txt with the rollback instructions.
# Never: production, --yes/SUPABASE_YES, config push, a secret printed, direct
# storage.objects writes.
# Exit: 0 passed; 1 a step failed; 2 refused before changing anything at that step.
# =============================================================================
set -uo pipefail

STAGING_REF="zmcuxkxtlnxqyigsxhdk"
PRODUCTION_REF="mviixxdgkwjbkqnsozkr"
BRANCH="${RUNNER_BRANCH:-feat/spr-04-version-lineage}"
F0023="supabase/migrations/0023_strategy_version_lineage.sql"
# md5 sha256 bytes, as reviewed (docs/sprint-04-version-lineage.md §6).
FP_0023="578e734cbab9cd813cca09072cc67017 8c7308c851963bda8d70eab5436e79ad776dd6e151ef02d232b7abec46c6c162 28453"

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

EXPECT=""; PREVIEW=""
for a in "$@"; do case "$a" in --yes|-y|--yes=*) refuse "--yes is never accepted." ;; esac; done
while [ $# -gt 0 ]; do
  case "$1" in
    --expect) EXPECT="${2:-}"; shift 2 ;;
    --preview-url) PREVIEW="${2:-}"; shift 2 ;;
    *) refuse "unknown argument $1" ;;
  esac
done
[ -z "${SUPABASE_YES+x}" ] || refuse "SUPABASE_YES is set; it would skip the CLI's hosted confirmation. Unset it."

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
HEAD_SHA=$(git rev-parse HEAD)
[[ "$EXPECT" =~ ^[0-9a-f]{40}$ ]] || refuse "--expect must be the full 40-character SHA."
[ "$HEAD_SHA" = "$EXPECT" ] || refuse "HEAD is $HEAD_SHA, not the expected $EXPECT."
git fetch -q origin "$BRANCH" 2>/dev/null || refuse "could not fetch origin/$BRANCH."
[ "$HEAD_SHA" = "$(git rev-parse "origin/$BRANCH")" ] || refuse "local HEAD is not origin/$BRANCH."
for tool in git psql supabase curl; do have "$tool" || refuse "$tool is not installed."; done
CLI=$(supabase --version 2>/dev/null | tail -1)
case "$CLI" in 3.*) ;; *) refuse "Supabase CLI is '$CLI'; 3.x is required (--remote=<ref>)." ;; esac
for v in STAGING_DATABASE_URL STAGING_SUPABASE_URL STAGING_SUPABASE_ANON_KEY STAGING_SERVICE_ROLE_KEY; do
  [ -n "${!v:-}" ] || refuse "$v is not set."
  case "${!v}" in *"$PRODUCTION_REF"*) refuse "$v names PRODUCTION." ;; esac
done
case "$STAGING_DATABASE_URL" in *"$STAGING_REF"*) ;; *) refuse "STAGING_DATABASE_URL does not name $STAGING_REF." ;; esac
[ "$STAGING_SUPABASE_URL" = "https://$STAGING_REF.supabase.co" ] || refuse "STAGING_SUPABASE_URL is not https://$STAGING_REF.supabase.co."
[ "$(fingerprint "$F0023")" = "$FP_0023" ] || refuse "$F0023 fingerprint is not the reviewed one."

OUT="${QA_OUT_DIR:-$HOME/fortaflow-qa/migration-0023-$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$OUT" && chmod 700 "$OUT" || refuse "cannot create $OUT."
: >"$OUT/summary.txt"
say "FortaFlow staging migration 0023 (with the SPR-04 application)"
say "timestamp_utc: $(date -u +%FT%TZ)"
say "tested_commit: $HEAD_SHA ($BRANCH)"
say "supabase_cli: $CLI"
say "target: staging project $STAGING_REF, database host $(printf '%s' "$STAGING_DATABASE_URL" | sed -E 's#^[a-z]+://([^@]*@)?([^/:?]+).*#\2#')"
say "fingerprint 0023: $(fingerprint "$F0023") $F0023"

PSQL=(psql "$STAGING_DATABASE_URL" -X -v ON_ERROR_STOP=1)
RO=(env PGOPTIONS='-c default_transaction_read_only=on')
ledger_latest() { "${RO[@]}" "${PSQL[@]}" -At -c "select max(version) from supabase_migrations.schema_migrations"; }
ledger_dump() {
  "${RO[@]}" "${PSQL[@]}" -At -c "select string_agg(version || coalesce(' ' || name, ''), ', ' order by version) from supabase_migrations.schema_migrations" >"$OUT/ledger-$1.txt" 2>&1 \
    || fail "cannot read the ledger ($1)."
  say "ledger $1: $(cat "$OUT/ledger-$1.txt")"
}
push_exactly() {
  local expected=$1 tag=$2 listed rc
  supabase db push --dry-run --skip-vault --remote="$STAGING_REF" >"$OUT/dryrun-$tag.txt" 2>&1
  rc=$?
  say "command: supabase db push --dry-run --skip-vault --remote=$STAGING_REF exit=$rc"
  [ "$rc" -eq 0 ] || { cat "$OUT/dryrun-$tag.txt"; fail "dry-run for $tag failed."; }
  cat "$OUT/dryrun-$tag.txt"
  listed=$(grep -oE '[0-9]{4}_[a-z0-9_]+\.sql' "$OUT/dryrun-$tag.txt" | sort -u | tr '\n' ' ')
  [ "$listed" = "$expected " ] || refuse "dry-run lists '${listed:-nothing}', expected exactly $expected."
  say "dry-run lists exactly $expected. Pushing to STAGING $STAGING_REF; the CLI asks you to confirm."
  supabase db push --skip-vault --remote="$STAGING_REF" 2>&1 | tee "$OUT/push-$tag.txt"
  rc=${PIPESTATUS[0]}
  say "command: supabase db push --skip-vault --remote=$STAGING_REF exit=$rc"
  [ "$rc" -eq 0 ] || fail "supabase db push for $tag did not succeed (declined or error)."
}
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
check_count() {
  local file=$1 want=$2 tag=$3 rc n
  "${RO[@]}" "${PSQL[@]}" -At -f "$file" >"$OUT/$tag.txt" 2>&1
  rc=$?
  n=$(grep -cE '^ok\||\|ok$' "$OUT/$tag.txt")
  if [ "$rc" -eq 0 ] && [ "$n" = "$want" ] && ! grep -q 'NOT OK' "$OUT/$tag.txt"; then
    say "check $tag: psql -f $file exit=$rc PASS ($n/$want ok)"
  else
    cat "$OUT/$tag.txt"; fail "check $tag: psql -f $file exit=$rc ($n/$want ok)"
  fi
}

# ------------------------------------------------------------------ 1. ledger
latest=$(ledger_latest) || refuse "cannot read the staging migration ledger."
ledger_dump before
[ "$latest" = "0022" ] || refuse "staging ledger is at '$latest'; 0023 needs exactly 0022 (run apply-0020-0022.sh first)."
for v in 0020 0021 0022; do grep -q "$v " "$OUT/ledger-before.txt" || refuse "ledger lacks $v."; done

# ------------------------------------------------------------------ 2. preview
[[ "$PREVIEW" =~ ^https://[a-z0-9-]+\.vercel\.app/?$ ]] || refuse "--preview-url must be an exact https://<name>.vercel.app URL."
case "${PREVIEW%/}" in
  https://fortaflow-ai-trader.vercel.app | https://fortaflow-ai-trader-flux-build.vercel.app | https://fortaflow-ai-trader-git-main-flux-build.vercel.app)
    refuse "$PREVIEW is a PRODUCTION alias." ;;
esac
pcode=$(curl -s -m 30 -o "$OUT/preview.html" -w '%{http_code}' "${PREVIEW%/}/")
say "preview: GET ${PREVIEW%/}/ -> HTTP $pcode"
if [ "$pcode" = 200 ]; then
  : >"$OUT/preview-bundle.txt"
  for src in $(grep -oE '(src|href)="/assets/[^"]+\.js"' "$OUT/preview.html" | cut -d'"' -f2 | sort -u); do
    curl -s -m 30 "${PREVIEW%/}$src" >>"$OUT/preview-bundle.txt"
  done
  grep -q "$STAGING_REF" "$OUT/preview-bundle.txt" || refuse "the Preview bundle does not name the staging project; it is not built against Staging."
  grep -q "$PRODUCTION_REF" "$OUT/preview-bundle.txt" && refuse "the Preview bundle names PRODUCTION."
  say "preview bundle names staging ($STAGING_REF) and not production"
else
  say "preview is protected or unreachable (HTTP $pcode): its environment cannot be read here."
  read -r -p "Confirm in Vercel that this Preview's Supabase env targets $STAGING_REF. Type 'staging' to continue: " ans
  [ "$ans" = "staging" ] || refuse "Preview environment not confirmed."
  say "preview environment: ATTESTED by the owner (not machine-verified; HTTP $pcode)"
fi
read -r -p "Type the full commit SHA Vercel shows for ${PREVIEW%/}: " shown
[ "$shown" = "$HEAD_SHA" ] || refuse "the Preview's commit ('$shown') is not $HEAD_SHA."
say "preview commit confirmed by the owner: $shown"

# ------------------------------------------------------------------ 3. rollback parity rehearsal
say "step 3: 0023 rollback parity on staging (one transaction, rolled back)"
run_and_expect tests/sql/lineage_rollback_parity.sql 'Lineage rollback parity passed' parity-0023
[ "$(ledger_latest)" = "0022" ] || fail "the parity rehearsal changed the ledger."

# ------------------------------------------------------------------ 4. apply
say "step 4: apply 0023 from $HEAD_SHA (the app at ${PREVIEW%/} is this same commit)"
push_exactly "0023_strategy_version_lineage.sql" 0023
latest=$(ledger_latest); [ "$latest" = "0023" ] || fail "ledger reads $latest after pushing 0023."
ledger_dump after-0023

# ------------------------------------------------------------------ 5. verify
check_count supabase/checks/0023_strategy_version_lineage_check.sql 10 check-0023
run_and_expect tests/sql/version_lineage.sql 'Version lineage tests passed' version-lineage-0023
check_count supabase/checks/0022_strategy_version_confirmations_check.sql 9 check-0022-at-0023
run_and_expect tests/sql/version_confirmation.sql 'Version confirmation tests passed' version-confirmation-at-0023
check_count supabase/checks/0021_immutable_strategy_evidence_check.sql 7 check-0021-at-0023
run_and_expect tests/sql/evidence_immutability.sql 'Evidence immutability tests passed' evidence-at-0023
run_and_expect tests/sql/parent_ownership.sql 'Parent-ownership tests passed' parent-ownership-at-0023
check_count supabase/checks/0020_ensure_rls_fail_closed_check.sql 14 check-0020-at-0023

# ------------------------------------------------------------------ 6. hosted PostgREST probe
say "step 6: hosted PostgREST probe (throwaway user, deleted afterwards)"
API="$STAGING_SUPABASE_URL"
EMAIL="lineage-probe-$(date -u +%Y%m%d%H%M%S)-$RANDOM@probe.invalid"
PASS="$(openssl rand -hex 24 2>/dev/null || date +%s%N | sha256sum | cut -c1-48)"
admin() { curl -s -m 30 -H "apikey: $STAGING_SERVICE_ROLE_KEY" -H "Authorization: Bearer $STAGING_SERVICE_ROLE_KEY" -H 'content-type: application/json' "$@"; }
created=$(admin -X POST "$API/auth/v1/admin/users" -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\",\"email_confirm\":true}")
UID_=$(printf '%s' "$created" | grep -oE '"id" *: *"[0-9a-f-]{36}"' | head -1 | grep -oE '[0-9a-f-]{36}')
[ -n "$UID_" ] || fail "could not create the probe user."
cleanup_user() { admin -X DELETE "$API/auth/v1/admin/users/$UID_" >/dev/null; }
trap cleanup_user EXIT
TOKEN=$(curl -s -m 30 -X POST "$API/auth/v1/token?grant_type=password" -H "apikey: $STAGING_SUPABASE_ANON_KEY" \
  -H 'content-type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}" | grep -oE '"access_token" *: *"[^"]+"' | cut -d'"' -f4)
[ -n "$TOKEN" ] || fail "could not sign the probe user in."
rpc() { curl -s -m 15 -o "$OUT/rpc-$1.json" -w '%{http_code} %{time_total}' -X POST "$API/rest/v1/rpc/$2" \
  -H "apikey: $STAGING_SUPABASE_ANON_KEY" -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' -d "$3"; }
rid() { local h; h=$(openssl rand -hex 16); printf '%s-%s-4%s-a%s-%s' "${h:0:8}" "${h:8:4}" "${h:13:3}" "${h:17:3}" "${h:20:12}"; }
R1=$(rid); R2=$(rid); R3=$(rid)
# PostgREST serves from a schema cache. Ask it to reload (documented: NOTIFY pgrst) and wait,
# bounded, until the new RPC is visible; hosted projects usually reload on DDL by themselves.
"${PSQL[@]}" -q -c "notify pgrst, 'reload schema'" >/dev/null 2>&1 || say "note: could not NOTIFY pgrst (relying on the project's own reload)"
for _ in $(seq 1 30); do
  read -r c t < <(rpc create create_strategy "{\"p_strategy\":{\"name\":\"probe\",\"timeframe\":\"H1\"},\"p_change_summary\":\"probe\",\"p_authoring\":null,\"p_request_id\":\"$R1\"}")
  grep -q PGRST202 "$OUT/rpc-create.json" || break
  sleep 2
done
SID=$(grep -oE '"strategy" *: *\{[^}]*"id" *: *"[0-9a-f-]{36}"' "$OUT/rpc-create.json" | grep -oE '[0-9a-f-]{36}' | tail -1)
V10=$(grep -oE '"version_id" *: *"[0-9a-f-]{36}"' "$OUT/rpc-create.json" | grep -oE '[0-9a-f-]{36}')
[ "$c" = 200 ] && [ -n "$SID" ] && [ -n "$V10" ] && say "PASS  create_strategy as a real user (HTTP $c, ${t}s)" || fail "create_strategy HTTP $c"
SAVE="{\"p_strategy_id\":\"$SID\",\"p_patch\":{\"name\":\"probe 1.1\"},\"p_change_summary\":\"s\",\"p_expected_version_id\":\"$V10\",\"p_request_id\":\"$R2\",\"p_authoring\":null}"
read -r c t < <(rpc save1 save_strategy_version "$SAVE")
[ "$c" = 200 ] && say "PASS  save 1.0 -> 1.1 (HTTP $c, ${t}s)" || fail "first save HTTP $c"
read -r c t < <(rpc stale save_strategy_version "{\"p_strategy_id\":\"$SID\",\"p_patch\":{\"name\":\"stale\"},\"p_change_summary\":\"s\",\"p_expected_version_id\":\"$V10\",\"p_request_id\":\"$R3\",\"p_authoring\":null}")
if [ "$c" = 409 ] && grep -q '"PT409"' "$OUT/rpc-stale.json" && awk "BEGIN{exit !($t < 5)}"; then
  say "PASS  a stale save answers HTTP 409 PT409 promptly (${t}s)"
else fail "stale save: HTTP $c in ${t}s ($(head -c 160 "$OUT/rpc-stale.json")) — expected an immediate 409"; fi
read -r c t < <(rpc replay save_strategy_version "$SAVE")
[ "$c" = 200 ] && grep -q '"replayed" *: *true' "$OUT/rpc-replay.json" && say "PASS  identical retry replays (HTTP $c)" || fail "identical retry: HTTP $c"
read -r c t < <(rpc reuse save_strategy_version "${SAVE/probe 1.1/different}")
[ "$c" = 400 ] && grep -q '"22023"' "$OUT/rpc-reuse.json" && say "PASS  a reused request id with a different request is refused (22023)" || fail "request-id reuse: HTTP $c"
vers=$(curl -s -m 15 "$API/rest/v1/strategy_versions?select=version,lineage&strategy_id=eq.$SID&order=version" \
  -H "apikey: $STAGING_SUPABASE_ANON_KEY" -H "Authorization: Bearer $TOKEN" | tr -d ' \n\r')
[ "$vers" = '[{"version":"1.0","lineage":"root"},{"version":"1.1","lineage":"child"}]' ] && say "PASS  exactly 1.0 (root) and 1.1 (child), canonical labels" || fail "versions: $vers"
cleanup_user; trap - EXIT
left=$("${RO[@]}" "${PSQL[@]}" -At -c "select (select count(*) from auth.users where id = '$UID_') + (select count(*) from public.strategies where user_id = '$UID_')")
[ "$left" = 0 ] && say "PASS  probe user and its rows are gone" || fail "probe leftovers: $left"
say "NOT RUN by this runner: the browser flows (journey I) through ${PREVIEW%/}; run them signed in as a staging test user."

# ------------------------------------------------------------------ 7. advisor + close
supabase db advisors --remote="$STAGING_REF" --type security --level info --fail-on none >"$OUT/advisor-security.txt" 2>&1
rc=$?
say "command: supabase db advisors --remote=$STAGING_REF --type security --level info exit=$rc (advisor-security.txt)"
ledger_dump final
say "ROLLBACK (staging only, with the app rolled back to PR #18 in the same window):"
say "  psql \"\$STAGING_DATABASE_URL\" -X -v ON_ERROR_STOP=1 --single-transaction -f supabase/rollback/0023_rollback.sql"
say "  then confirm: ledger max 0022 and supabase/checks/0023_strategy_version_lineage_check.sql reads 0/10."
say "DONE: staging at $(ledger_latest); commit $HEAD_SHA; preview ${PREVIEW%/}; $(date -u +%FT%TZ)"
say "Production ($PRODUCTION_REF) was not targeted by any command in this run."
exit 0
