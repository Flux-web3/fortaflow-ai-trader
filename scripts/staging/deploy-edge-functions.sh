#!/usr/bin/env bash
# =============================================================================
# Owner-operated: deploy the reviewed Edge Functions to STAGING and verify them.
#
#   QA_ENV_FILE=~/.config/fortaflow/staging-qa.env scripts/staging/deploy-edge-functions.sh
#
# Needs (names only; values stay in the chmod-600 env file or the CLI login):
#   STAGING_SUPABASE_ANON_KEY   staging publishable key (for the gateway checks)
#   STAGING_ALLOWED_ORIGIN      the stable Preview origin, e.g. https://<alias>.vercel.app
#                               (non-secret; becomes INTEGRATIONS_ALLOWED_ORIGINS)
#
# What it does, in order, and nothing else:
#   0. preflight: clean checkout; supabase/functions is byte-identical to origin/main
#      (the reviewed source); [functions.connector] verify_jwt = false is present;
#      Supabase CLI 3.x; the target is staging, never production.
#   1. staging-only secrets, set ONLY if absent (values generated locally, never
#      printed, never copied from production):
#        INTEGRATIONS_ENCRYPTION_KEY   a new random 32-byte key
#        INTEGRATIONS_ALLOWED_ORIGINS  = STAGING_ALLOWED_ORIGIN
#      Optional provider keys (ANTHROPIC_API_KEY, METAAPI_TOKEN, CTRADER_*) are NOT set:
#      without them coach/chart-vision/broker run in their designed degraded mode.
#   2. deploy all six functions with the project's config (connector keeps
#      verify_jwt = false; every other function keeps the gateway JWT check).
#   3. verify: six functions listed; gateway refuses unauthenticated calls to the five
#      JWT functions (401); connector answers without a JWT but refuses a missing device
#      token in its own handler (not 2xx); integrations CORS echoes the allowed origin
#      and not a foreign one; coach answers an anon-key call without a 5xx.
# It never touches production, never prints a secret, and does not deploy anything
# other than origin/main's supabase/functions.
# Exit: 0 all passed; 1 a verification failed; 2 refused before deploying.
# =============================================================================
set -uo pipefail

STAGING_REF="zmcuxkxtlnxqyigsxhdk"
PRODUCTION_REF="mviixxdgkwjbkqnsozkr"
BASE="https://${STAGING_REF}.supabase.co/functions/v1"
FUNCTIONS=(market-data connector coach broker chart-vision integrations)

refuse() { echo "REFUSING: $*" >&2; exit 2; }
fails=0
check() { if [ "$2" = "pass" ]; then echo "PASS  $1"; else echo "FAIL  $1 ($3)"; fails=$((fails + 1)); fi; }
have() { command -v "$1" >/dev/null 2>&1; }

if [ -n "${QA_ENV_FILE:-}" ]; then
  [ -f "$QA_ENV_FILE" ] || refuse "QA_ENV_FILE does not exist."
  perms=$(stat -c '%a' "$QA_ENV_FILE" 2>/dev/null || stat -f '%Lp' "$QA_ENV_FILE")
  [ "$perms" = "600" ] || [ "$perms" = "400" ] || refuse "QA_ENV_FILE must be chmod 600."
  set -a
  # shellcheck disable=SC1090
  . "$QA_ENV_FILE"
  set +a
fi

# ------------------------------------------------------------------ 0. preflight
cd "$(git rev-parse --show-toplevel 2>/dev/null)" || refuse "not inside the repository."
[ -z "$(git status --porcelain)" ] || refuse "working tree is not clean."
git fetch -q origin main || refuse "could not fetch origin/main."
git diff --quiet origin/main -- supabase/functions \
  || refuse "supabase/functions differs from origin/main; deploy only the reviewed source."
grep -A1 '^\[functions.connector\]' supabase/config.toml | grep -q 'verify_jwt = false' \
  || refuse "[functions.connector] verify_jwt = false is missing from supabase/config.toml."
for tool in supabase curl openssl; do have "$tool" || refuse "$tool is not installed."; done
sv=$(supabase --version 2>/dev/null | tail -1)
case "$sv" in 3.*) ;; *) refuse "Supabase CLI is '$sv'; 3.x is required." ;; esac
[ -n "${STAGING_SUPABASE_ANON_KEY:-}" ] || refuse "STAGING_SUPABASE_ANON_KEY is not set."
case "$STAGING_SUPABASE_ANON_KEY" in *"$PRODUCTION_REF"*) refuse "that key belongs to PRODUCTION." ;; esac
[ -n "${STAGING_ALLOWED_ORIGIN:-}" ] || refuse "STAGING_ALLOWED_ORIGIN is not set."
case "$STAGING_ALLOWED_ORIGIN" in https://*.vercel.app) ;; *) refuse "STAGING_ALLOWED_ORIGIN must be an https Vercel Preview origin." ;; esac
case "$STAGING_ALLOWED_ORIGIN" in
  https://fortaflow-ai-trader.vercel.app|https://fortaflow-ai-trader-flux-build.vercel.app|https://fortaflow-ai-trader-git-main-flux-build.vercel.app)
    refuse "STAGING_ALLOWED_ORIGIN is a PRODUCTION alias." ;;
esac
echo "source: origin/main $(git rev-parse origin/main) supabase/functions; target: STAGING $STAGING_REF; CLI $sv"

# ------------------------------------------------------------------ 1. secrets
names=$(supabase secrets list --project-ref "$STAGING_REF" 2>/dev/null | awk -F'|' 'NR>2 {gsub(/ /,"",$1); print $1}')
if ! grep -qx INTEGRATIONS_ENCRYPTION_KEY <<<"$names"; then
  supabase secrets set --project-ref "$STAGING_REF" \
    "INTEGRATIONS_ENCRYPTION_KEY=$(openssl rand -base64 32)" >/dev/null || refuse "could not set the staging encryption key."
  echo "set INTEGRATIONS_ENCRYPTION_KEY (new staging-only key; value not shown)"
else
  echo "INTEGRATIONS_ENCRYPTION_KEY already set; left unchanged"
fi
if ! grep -qx INTEGRATIONS_ALLOWED_ORIGINS <<<"$names"; then
  supabase secrets set --project-ref "$STAGING_REF" "INTEGRATIONS_ALLOWED_ORIGINS=$STAGING_ALLOWED_ORIGIN" >/dev/null \
    || refuse "could not set INTEGRATIONS_ALLOWED_ORIGINS."
  echo "set INTEGRATIONS_ALLOWED_ORIGINS=$STAGING_ALLOWED_ORIGIN"
else
  echo "INTEGRATIONS_ALLOWED_ORIGINS already set; left unchanged (check it lists $STAGING_ALLOWED_ORIGIN)"
fi

# ------------------------------------------------------------------ 2. deploy
supabase functions deploy "${FUNCTIONS[@]}" --project-ref "$STAGING_REF" || { echo "deploy failed" >&2; exit 1; }

# ------------------------------------------------------------------ 3. verify
listed=$(supabase functions list --project-ref "$STAGING_REF" 2>/dev/null)
for f in "${FUNCTIONS[@]}"; do
  grep -q "$f" <<<"$listed" && check "listed: $f" pass || check "listed: $f" fail "not in functions list"
done
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
for f in market-data coach broker chart-vision integrations; do
  c=$(code -X POST "$BASE/$f" -H 'content-type: application/json' -d '{}')
  [ "$c" = "401" ] && check "gateway refuses $f without a JWT" pass || check "gateway refuses $f without a JWT" fail "HTTP $c"
done
c=$(code -X POST "$BASE/connector" -H 'content-type: application/json' -d '{}')
case "$c" in 2*|000) check "connector refuses a missing device token (handler, not gateway)" fail "HTTP $c" ;;
  *) check "connector refuses a missing device token (handler, not gateway)" pass ;; esac
allow=$(curl -s -o /dev/null -D - -X OPTIONS "$BASE/integrations" -H "Origin: $STAGING_ALLOWED_ORIGIN" \
  -H 'Access-Control-Request-Method: POST' | tr -d '\r' | grep -i '^access-control-allow-origin:' | cut -d' ' -f2)
[ "$allow" = "$STAGING_ALLOWED_ORIGIN" ] && check "integrations CORS echoes the allowed origin" pass \
  || check "integrations CORS echoes the allowed origin" fail "got '${allow:-none}'"
foreign=$(curl -s -o /dev/null -D - -X OPTIONS "$BASE/integrations" -H 'Origin: https://example.invalid' \
  -H 'Access-Control-Request-Method: POST' | tr -d '\r' | grep -i '^access-control-allow-origin:' | cut -d' ' -f2)
[ -z "$foreign" ] || [ "$foreign" != "https://example.invalid" ] && check "integrations CORS refuses a foreign origin" pass \
  || check "integrations CORS refuses a foreign origin" fail "echoed $foreign"
c=$(code -X POST "$BASE/coach" -H "Authorization: Bearer $STAGING_SUPABASE_ANON_KEY" -H "apikey: $STAGING_SUPABASE_ANON_KEY" \
  -H 'content-type: application/json' -d '{}')
case "$c" in 5*|000) check "coach answers an anon-key call without a 5xx (degraded mode)" fail "HTTP $c" ;;
  *) check "coach answers an anon-key call without a 5xx (degraded mode)" pass ;; esac

echo "Read the function logs for $STAGING_REF in the dashboard (Edge Functions > Logs) for any 5xx."
[ "$fails" -eq 0 ] && { echo "ALL PASSED"; exit 0; } || { echo "$fails check(s) failed"; exit 1; }
