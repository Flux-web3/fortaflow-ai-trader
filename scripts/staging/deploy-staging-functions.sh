#!/usr/bin/env bash
# =============================================================================
# Owner-operated: deploy the reviewed Edge Functions to STAGING ONLY and verify them.
# Supersedes scripts/staging/deploy-edge-functions.sh (PR #17), which deploys
# origin/main's six functions only, cannot deploy strategy-interpret (PR #18), and
# checks CORS on integrations alone.
#
#   QA_ENV_FILE=~/.config/fortaflow/staging-qa.env \
#     scripts/staging/deploy-staging-functions.sh --expect <full sha of this checkout> [--plan]
#
# --plan    preflight, assemble and fingerprint the deploy tree, print what would be
#           done; no hosted call at all. Run it first.
#
# Env file (chmod 600, outside the repo). Names only here; values never printed:
#   STAGING_SUPABASE_ANON_KEY     staging publishable/anon key (gateway checks)
#   STAGING_ALLOWED_ORIGIN        exact Preview origin(s), comma-separated, https://*.vercel.app
#                                 (non-secret; becomes ALLOWED_ORIGINS and
#                                 INTEGRATIONS_ALLOWED_ORIGINS)
#   STAGING_MARKET_DATA_OWNER_USER_ID  UUID of the dedicated Staging owner Auth user;
#                                      required for owner-only market-data access
#   STAGING_ANTHROPIC_API_KEY     optional, a STAGING-ONLY key (never Production's)
#   STAGING_ANTHROPIC_MODEL       required if the key is given: the model id to use;
#                                 verified against the Anthropic models API first
#
# SOURCE PROVENANCE (nothing else is deployed):
#   six functions + _shared/ + config.toml   this checkout, which must be clean, equal to
#                                            origin/$RUNNER_BRANCH and equal to --expect
#   strategy-interpret                       PR #18 at $INTERPRET_SHA, files pinned by sha256
#   Assembled with `git archive` into a temporary workdir: byte-identical to the commits.
#
# ORDER: secrets -> market-data, coach, chart-vision, broker (browser-facing, _shared CORS)
#        -> integrations (own allowlist) -> connector (verify_jwt = false, device token)
#        -> strategy-interpret.  connector keeps verify_jwt = false from config.toml; every
#        other function keeps the gateway JWT check. --no-verify-jwt is never passed.
#
# VERIFY (real HTTP against staging): inventory = exactly the seven, ACTIVE, verify_jwt
#   as designed; gateway 401 without a JWT on the six JWT functions; connector refuses a
#   missing device token in its handler; for every browser-facing function the approved
#   origin is echoed and a foreign origin gets no allow-origin header; strategy-interpret
#   answers configured:false when no model key is set.
#
# Never: production, --yes/SUPABASE_YES, `supabase config push`, printing a secret,
# copying a production secret, --no-verify-jwt.
# Evidence: $OUT/summary.txt. Exit: 0 passed; 1 a step failed; 2 refused before deploying.
# =============================================================================
set -uo pipefail

STAGING_REF="zmcuxkxtlnxqyigsxhdk"
PRODUCTION_REF="mviixxdgkwjbkqnsozkr"
RUNNER_BRANCH="${RUNNER_BRANCH:-ccr-3406d4c6-7ca5we-market-data-owner-gate}"
INTERPRET_SHA="b20452c802403ee96742beff8274ab9a6f531b51"
INTERPRET_FP_INDEX="5c7818a62d534d61e83ec082a1b59fa329d726951ccdc8336aee90e50b505102"
INTERPRET_FP_SHARED="ac4fd82cebc4919f4f0cd51dd505a95f6184fe22427f7eead546c0f60c760812"
BASE="https://${STAGING_REF}.supabase.co/functions/v1"
BROWSER_FUNCS=(market-data coach chart-vision broker)
ORDER=(market-data coach chart-vision broker integrations connector strategy-interpret)
JWT_FUNCS=(market-data coach chart-vision broker integrations strategy-interpret)

EXPECT=""; PLAN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --expect) EXPECT="${2:-}"; shift 2 ;;
    --plan) PLAN=1; shift ;;
    *) echo "unknown argument $1" >&2; exit 2 ;;
  esac
done

OUT="${QA_OUT_DIR:-$HOME/fortaflow-qa/edge-deploy-$(date -u +%Y%m%dT%H%M%SZ)}"
mkdir -p "$OUT" && chmod 700 "$OUT" || { echo "cannot create $OUT" >&2; exit 2; }
: >"$OUT/summary.txt"
say() { printf '%s\n' "$*" | tee -a "$OUT/summary.txt"; }
refuse() { say "REFUSED: $*"; exit 2; }
fails=0
check() { if [ "$2" = pass ]; then say "PASS  $1"; else say "FAIL  $1 (${3:-})"; fails=$((fails + 1)); fi; }
have() { command -v "$1" >/dev/null 2>&1; }
sha() { if have sha256sum; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

[ -z "${SUPABASE_YES+x}" ] || refuse "SUPABASE_YES is set; unset it."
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
cd "$(git rev-parse --show-toplevel 2>/dev/null)" || refuse "not inside the repository."
[ -z "$(git status --porcelain)" ] || refuse "working tree is not clean."
HEAD_SHA=$(git rev-parse HEAD)
[[ "$EXPECT" =~ ^[0-9a-f]{40}$ ]] || refuse "--expect must be the full 40-character SHA of this checkout."
[ "$HEAD_SHA" = "$EXPECT" ] || refuse "HEAD is $HEAD_SHA, not the expected $EXPECT."
git fetch -q origin "$RUNNER_BRANCH" 2>/dev/null || refuse "could not fetch origin/$RUNNER_BRANCH."
[ "$HEAD_SHA" = "$(git rev-parse FETCH_HEAD)" ] || refuse "HEAD is not origin/$RUNNER_BRANCH."
git cat-file -e "$INTERPRET_SHA^{commit}" 2>/dev/null || git fetch -q origin "$INTERPRET_SHA" 2>/dev/null \
  || refuse "PR #18 commit $INTERPRET_SHA is not available."
for tool in git supabase curl openssl tar; do have "$tool" || refuse "$tool is not installed."; done
CLI=$(supabase --version 2>/dev/null | tail -1)
case "$CLI" in 3.*) ;; *) refuse "Supabase CLI is '$CLI'; 3.x is required (--remote=<ref>)." ;; esac
grep -A1 '^\[functions.connector\]' supabase/config.toml | grep -q 'verify_jwt = false' \
  || refuse "[functions.connector] verify_jwt = false is missing."
disabled=$(grep -B1 'verify_jwt = false' supabase/config.toml | grep -oE '^\[functions\.[a-z-]+\]' | tr '\n' ' ')
[ "$disabled" = "[functions.connector] " ] || refuse "verify_jwt = false is set for more than connector: $disabled"
grep -rqiE "[\"']access-control-allow-origin[\"'][[:space:]]*:[[:space:]]*[\"']\*" supabase/functions \
  && refuse "a function still answers Access-Control-Allow-Origin: *."
[ -n "${STAGING_SUPABASE_ANON_KEY:-}" ] || refuse "STAGING_SUPABASE_ANON_KEY is not set."
case "$STAGING_SUPABASE_ANON_KEY" in *"$PRODUCTION_REF"*) refuse "that key belongs to PRODUCTION." ;; esac
[ -n "${STAGING_ALLOWED_ORIGIN:-}" ] || refuse "STAGING_ALLOWED_ORIGIN is not set."
[[ "${STAGING_MARKET_DATA_OWNER_USER_ID:-}" =~ ^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[1-8][0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$ ]] \
  || refuse "STAGING_MARKET_DATA_OWNER_USER_ID must be the UUID of the Staging owner Auth user."
IFS=',' read -r -a ORIGINS <<<"$STAGING_ALLOWED_ORIGIN"
for o in "${ORIGINS[@]}"; do
  o="${o// /}"
  [[ "$o" =~ ^https://[a-z0-9-]+\.vercel\.app$ ]] || refuse "STAGING_ALLOWED_ORIGIN entry '$o' is not an exact https *.vercel.app origin."
  case "$o" in
    https://fortaflow-ai-trader.vercel.app | https://fortaflow-ai-trader-flux-build.vercel.app | https://fortaflow-ai-trader-git-main-flux-build.vercel.app)
      refuse "'$o' is a PRODUCTION alias." ;;
  esac
done
ORIGIN1="${ORIGINS[0]// /}"
if [ -n "${STAGING_ANTHROPIC_API_KEY:-}" ]; then
  [ -n "${STAGING_ANTHROPIC_MODEL:-}" ] || refuse "STAGING_ANTHROPIC_MODEL is required with a key (no untested default)."
fi

say "FortaFlow staging Edge Function deploy"
say "timestamp_utc: $(date -u +%FT%TZ)"
say "functions_source: $HEAD_SHA ($RUNNER_BRANCH)"
say "strategy_interpret_source: $INTERPRET_SHA (PR #18)"
say "supabase_cli: $CLI"
say "target: STAGING $STAGING_REF; production $PRODUCTION_REF is refused if named"
say "allowed_origins: $STAGING_ALLOWED_ORIGIN"

# ------------------------------------------------------------------ 1. assemble
WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
git archive "$HEAD_SHA" supabase/config.toml supabase/functions | tar -x -C "$WORK" || refuse "could not assemble the functions tree."
rm -rf "$WORK/supabase/functions/strategy-interpret"
git archive "$INTERPRET_SHA" supabase/functions/strategy-interpret | tar -x -C "$WORK" || refuse "could not assemble strategy-interpret."
[ "$(sha "$WORK/supabase/functions/strategy-interpret/index.ts")" = "$INTERPRET_FP_INDEX" ] || refuse "strategy-interpret/index.ts is not the reviewed file."
[ "$(sha "$WORK/supabase/functions/strategy-interpret/shared.ts")" = "$INTERPRET_FP_SHARED" ] || refuse "strategy-interpret/shared.ts is not the reviewed file."
for f in "${ORDER[@]}"; do [ -f "$WORK/supabase/functions/$f/index.ts" ] || refuse "$f/index.ts missing from the deploy tree."; done
[ -f "$WORK/supabase/functions/_shared/cors.ts" ] || refuse "_shared/cors.ts missing (needed by ${BROWSER_FUNCS[*]})."
( cd "$WORK" && find supabase/functions -type f | sort | while read -r p; do printf '%s  %s\n' "$(sha "$p")" "$p"; done ) >"$OUT/manifest.sha256"
say "deploy tree: $(wc -l <"$OUT/manifest.sha256" | tr -d ' ') files, manifest $OUT/manifest.sha256"
if [ "$PLAN" = 1 ]; then
  say "PLAN ONLY: would set ALLOWED_ORIGINS, INTEGRATIONS_ALLOWED_ORIGINS, MARKET_DATA_OWNER_USER_ID, INTEGRATIONS_ENCRYPTION_KEY (only if absent)$([ -n "${STAGING_ANTHROPIC_API_KEY:-}" ] && echo ", ANTHROPIC_API_KEY, ANTHROPIC_MODEL")"
  say "PLAN ONLY: would deploy, in order: ${ORDER[*]} (--remote=$STAGING_REF --use-api)"
  exit 0
fi

# ------------------------------------------------------------------ 2. secrets (staging only)
SEC=$(mktemp); chmod 600 "$SEC"; trap 'rm -rf "$WORK" "$SEC"' EXIT
names=$(supabase secrets list --remote="$STAGING_REF" -o json 2>/dev/null | grep -oE '"name" *: *"[A-Z0-9_]+"' | grep -oE '[A-Z0-9_]+"$' | tr -d '"')
# Every hosted project has SUPABASE_URL. If it cannot be read, the existing names are
# unknown, and generating INTEGRATIONS_ENCRYPTION_KEY could ROTATE a live key and break
# every stored credential: refuse instead.
grep -qx SUPABASE_URL <<<"$names" || refuse "could not read the staging secret names (SUPABASE_URL not seen); nothing changed."
{
  echo "ALLOWED_ORIGINS=$STAGING_ALLOWED_ORIGIN"
  echo "INTEGRATIONS_ALLOWED_ORIGINS=$STAGING_ALLOWED_ORIGIN"
  echo "MARKET_DATA_OWNER_USER_ID=$STAGING_MARKET_DATA_OWNER_USER_ID"
  grep -qx INTEGRATIONS_ENCRYPTION_KEY <<<"$names" || echo "INTEGRATIONS_ENCRYPTION_KEY=$(openssl rand -base64 32)"
} >"$SEC"
if [ -n "${STAGING_ANTHROPIC_API_KEY:-}" ]; then
  mc=$(curl -s -o /dev/null -w '%{http_code}' "https://api.anthropic.com/v1/models/$STAGING_ANTHROPIC_MODEL" \
    -H "x-api-key: $STAGING_ANTHROPIC_API_KEY" -H "anthropic-version: 2023-06-01")
  [ "$mc" = "200" ] || refuse "the Anthropic API does not accept model '$STAGING_ANTHROPIC_MODEL' with this key (HTTP $mc); nothing deployed."
  say "model check: '$STAGING_ANTHROPIC_MODEL' accepted by the Anthropic API (HTTP 200)"
  { echo "ANTHROPIC_API_KEY=$STAGING_ANTHROPIC_API_KEY"; echo "ANTHROPIC_MODEL=$STAGING_ANTHROPIC_MODEL"; } >>"$SEC"
fi
supabase secrets set --remote="$STAGING_REF" --env-file "$SEC" >/dev/null 2>"$OUT/secrets.err" || refuse "secrets set failed (see $OUT/secrets.err)."
say "secrets set (names only): $(cut -d= -f1 "$SEC" | tr '\n' ' ')"
grep -qx INTEGRATIONS_ENCRYPTION_KEY <<<"$names" && say "INTEGRATIONS_ENCRYPTION_KEY already present: left unchanged (never rotated here)"

# ------------------------------------------------------------------ 3. deploy, in order
for f in "${ORDER[@]}"; do
  supabase functions deploy "$f" --remote="$STAGING_REF" --use-api --workdir "$WORK" >"$OUT/deploy-$f.txt" 2>&1
  rc=$?; say "command: supabase functions deploy $f --remote=$STAGING_REF --use-api exit=$rc"
  [ "$rc" = 0 ] || { say "FAILED: deploy $f (see $OUT/deploy-$f.txt); stopping"; exit 1; }
done

# ------------------------------------------------------------------ 4. verify
supabase functions list --remote="$STAGING_REF" -o json >"$OUT/functions.json" 2>/dev/null
for f in "${ORDER[@]}"; do
  row=$(tr -d '\n ' <"$OUT/functions.json" | grep -oE "\{[^{}]*\"slug\":\"$f\"[^{}]*\}" | head -1)
  want=true; [ "$f" = connector ] && want=false
  if grep -q '"status":"ACTIVE"' <<<"$row" && grep -q "\"verify_jwt\":$want" <<<"$row"; then
    check "inventory: $f ACTIVE, verify_jwt=$want, version $(grep -oE '"version":[0-9]+' <<<"$row" | cut -d: -f2)" pass
  else check "inventory: $f ACTIVE, verify_jwt=$want" fail "${row:-not listed}"; fi
done
extra=$(tr -d '\n ' <"$OUT/functions.json" | grep -oE '"slug":"[a-z-]+"' | cut -d'"' -f4 | grep -vxE "$(IFS='|'; echo "${ORDER[*]}")" | tr '\n' ' ')
[ -z "$extra" ] && check "inventory: no function beyond the seven" pass || check "inventory: no function beyond the seven" fail "$extra"

code() { curl -s -m 30 -o /dev/null -w '%{http_code}' "$@"; }
for f in "${JWT_FUNCS[@]}"; do
  c=$(code -X POST "$BASE/$f" -H 'content-type: application/json' -d '{}')
  [ "$c" = 401 ] && check "gateway refuses $f without a JWT" pass || check "gateway refuses $f without a JWT" fail "HTTP $c"
done
# The action must reach authenticateDevice; an empty body would fail earlier as badRequest.
c=$(code -X POST "$BASE/connector" -H 'content-type: application/json' -d '{"action":"heartbeat"}')
[ "$c" = 401 ] && check "connector refuses a missing device token in its handler" pass \
  || check "connector refuses a missing device token in its handler" fail "HTTP $c (expected 401)"
acao() { curl -s -m 30 -o /dev/null -D - -X OPTIONS "$BASE/$1" -H "Origin: $2" -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: authorization, content-type' | tr -d '\r' | grep -i '^access-control-allow-origin:' | cut -d' ' -f2; }
for f in "${BROWSER_FUNCS[@]}" integrations strategy-interpret; do
  a=$(acao "$f" "$ORIGIN1"); [ "$a" = "$ORIGIN1" ] && check "CORS $f: approved origin echoed exactly" pass || check "CORS $f: approved origin echoed exactly" fail "got '${a:-none}'"
  x=$(acao "$f" "https://foreign.example"); [ -z "$x" ] && check "CORS $f: foreign origin gets no allow-origin" pass || check "CORS $f: foreign origin gets no allow-origin" fail "got '$x'"
done
body=$(curl -s -m 30 -X POST "$BASE/strategy-interpret" -H "Authorization: Bearer $STAGING_SUPABASE_ANON_KEY" \
  -H "apikey: $STAGING_SUPABASE_ANON_KEY" -H "Origin: $ORIGIN1" -H 'content-type: application/json' -d '{"description":"probe"}')
if [ -z "${STAGING_ANTHROPIC_API_KEY:-}" ]; then
  grep -q '"configured":false' <<<"$body" && check "strategy-interpret without a model key answers configured:false" pass \
    || check "strategy-interpret without a model key answers configured:false" fail "$(head -c 120 <<<"$body")"
else
  say "NOT RUN here: a live model reading (needs a signed-in user; do it through the Preview)"
fi
say "NOT RUN here (dashboard/owner): function logs free of keys, tokens, model output and strategy text; malformed model output (strategy-interpret narrowing is unit-tested)"
say "functions inventory: $OUT/functions.json"
say "Production ($PRODUCTION_REF) was not targeted by any command in this run."
[ "$fails" -eq 0 ] && { say "DONE: all checks passed"; exit 0; } || { say "$fails check(s) failed"; exit 1; }
