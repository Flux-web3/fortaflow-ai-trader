#!/usr/bin/env bash
# Self-test for scripts/staging/deploy-staging-functions.sh with a FAKE Supabase CLI and
# a FAKE curl, in a throwaway clone whose "origin" is a local bare repository. Proves the
# runner's own logic only (preflight refusals, provenance, order, flags, verification);
# it is not evidence about hosted staging.
#   tests/staging/deploy-selftest/selftest.sh
set -uo pipefail
here=$(cd "$(dirname "$0")" && pwd); repo=$(cd "$here/../../.." && pwd)
T=$(mktemp -d); trap '[ -n "${KEEP:-}" ] && echo "kept $T" || rm -rf "$T"' EXIT
pass=0; failn=0
ok() { if [ "$2" = 1 ]; then pass=$((pass+1)); echo "PASS  $1"; else failn=$((failn+1)); echo "FAIL  $1 ${3:-}"; fi; }

git -C "$repo" fetch -q origin b20452c802403ee96742beff8274ab9a6f531b51 2>/dev/null || true
git init -q --bare "$T/origin.git"
git -C "$T/origin.git" config receive.shallowUpdate true  # this checkout may be shallow
git -C "$repo" push -q "$T/origin.git" "HEAD:refs/heads/ccr-3406d4c6-7ca5we-market-data-owner-gate" 2>/dev/null
git -C "$repo" push -q "$T/origin.git" b20452c802403ee96742beff8274ab9a6f531b51:refs/heads/pr18 2>/dev/null
git -C "$T/origin.git" cat-file -e "b20452c802403ee96742beff8274ab9a6f531b51^{commit}" || { echo "setup: PR #18 commit not in the test origin"; exit 1; }
git clone -q --no-local -b ccr-3406d4c6-7ca5we-market-data-owner-gate "file://$T/origin.git" "$T/clone"
mkdir -p "$T/clone/scripts/staging"
cp "$repo/scripts/staging/deploy-staging-functions.sh" "$T/clone/scripts/staging/"
git -C "$T/clone" -c user.email=t@t -c user.name=t add -A >/dev/null
git -C "$T/clone" -c user.email=t@t -c user.name=t commit -q -m "runner under test" --allow-empty
git -C "$T/clone" push -q origin HEAD:ccr-3406d4c6-7ca5we-market-data-owner-gate
SHA=$(git -C "$T/clone" rev-parse HEAD)
mkdir -p "$T/bin" "$T/cfg"; cp "$here/supabase" "$here/curl" "$T/bin/"
ENV="$T/cfg/staging.env"
printf 'STAGING_SUPABASE_ANON_KEY=eyJstaging.fake\nSTAGING_ALLOWED_ORIGIN=https://fortaflow-ai-trader-git-x-flux-build.vercel.app\nSTAGING_MARKET_DATA_OWNER_USER_ID=11111111-1111-4111-8111-111111111111\n' >"$ENV"; chmod 600 "$ENV"
run() { # $1 out-dir name; rest: extra env assignments then args
  local n=$1; shift
  ( cd "$T/clone" && env PATH="$T/bin:$PATH" FAKE_LOG="$T/$n.log" QA_OUT_DIR="$T/$n" QA_ENV_FILE="$ENV" "$@" ) >"$T/$n.out" 2>&1
  echo $?
}
R=scripts/staging/deploy-staging-functions.sh

# 1. plan
rc=$(run plan bash $R --expect "$SHA" --plan)
ok "plan: exit 0, no hosted call" "$([ "$rc" = 0 ] && ! grep -qE 'deploy|secrets set|functions list' "$T/plan.log" && echo 1 || echo 0)" "rc=$rc $(tail -2 "$T/plan.out")"
ok "plan: manifest holds the seven functions and _shared/cors.ts" "$(for f in market-data coach chart-vision broker integrations connector strategy-interpret; do grep -q "supabase/functions/$f/index.ts" "$T/plan/manifest.sha256" || echo x; done | grep -q x && echo 0 || (grep -q '_shared/cors.ts' "$T/plan/manifest.sha256" && echo 1 || echo 0))"
ok "plan: strategy-interpret is PR #18's exact files" "$(grep -q '5c7818a62d534d61e83ec082a1b59fa329d726951ccdc8336aee90e50b505102  supabase/functions/strategy-interpret/index.ts' "$T/plan/manifest.sha256" && echo 1 || echo 0)"

# 2. refusals (exit 2, nothing hosted)
refused() { local n=$1 want=$2; shift 2; local rc; rc=$(run "$n" "$@"); ok "refuses: $want" "$([ "$rc" = 2 ] && grep -q "REFUSED" "$T/$n.out" && ! grep -qE 'deploy|secrets set' "$T/$n.log" 2>/dev/null && echo 1 || echo 0)" "rc=$rc $(grep REFUSED "$T/$n.out" | head -1)"; }
refused r1 "SUPABASE_YES set" SUPABASE_YES=1 bash $R --expect "$SHA"
refused r2 "missing --expect" bash $R
refused r3 "a different expected SHA" bash $R --expect 0000000000000000000000000000000000000000
cp "$ENV" "$T/cfg/prodkey.env"; sed -i 's/eyJstaging.fake/eyJ-mviixxdgkwjbkqnsozkr-x/' "$T/cfg/prodkey.env"; chmod 600 "$T/cfg/prodkey.env"
refused r4 "a production key" QA_ENV_FILE="$T/cfg/prodkey.env" bash $R --expect "$SHA"
printf 'STAGING_SUPABASE_ANON_KEY=k\nSTAGING_ALLOWED_ORIGIN=https://fortaflow-ai-trader.vercel.app\nSTAGING_MARKET_DATA_OWNER_USER_ID=11111111-1111-4111-8111-111111111111\n' >"$T/cfg/prodalias.env"; chmod 600 "$T/cfg/prodalias.env"
refused r5 "a production alias origin" QA_ENV_FILE="$T/cfg/prodalias.env" bash $R --expect "$SHA"
printf 'STAGING_SUPABASE_ANON_KEY=k\nSTAGING_ALLOWED_ORIGIN=*\nSTAGING_MARKET_DATA_OWNER_USER_ID=11111111-1111-4111-8111-111111111111\n' >"$T/cfg/star.env"; chmod 600 "$T/cfg/star.env"
refused r6 "a wildcard origin" QA_ENV_FILE="$T/cfg/star.env" bash $R --expect "$SHA"
printf 'STAGING_SUPABASE_ANON_KEY=k\nSTAGING_ALLOWED_ORIGIN=https://fortaflow-ai-trader-git-x-flux-build.vercel.app\nSTAGING_MARKET_DATA_OWNER_USER_ID=11111111-1111-4111-8111-111111111111\nSTAGING_ANTHROPIC_API_KEY=sk-fake\n' >"$T/cfg/nomodel.env"; chmod 600 "$T/cfg/nomodel.env"
refused r7 "a model key without an explicit model" QA_ENV_FILE="$T/cfg/nomodel.env" bash $R --expect "$SHA"
cp "$ENV" "$T/cfg/loose.env"; chmod 644 "$T/cfg/loose.env"
refused r8 "an env file that is not chmod 600" QA_ENV_FILE="$T/cfg/loose.env" bash $R --expect "$SHA"
printf 'STAGING_SUPABASE_ANON_KEY=k\nSTAGING_ALLOWED_ORIGIN=https://fortaflow-ai-trader-git-x-flux-build.vercel.app\n' >"$T/cfg/noowner.env"; chmod 600 "$T/cfg/noowner.env"
refused r9 "a missing Staging owner UID" QA_ENV_FILE="$T/cfg/noowner.env" bash $R --expect "$SHA"
printf 'STAGING_SUPABASE_ANON_KEY=k\nSTAGING_ALLOWED_ORIGIN=https://fortaflow-ai-trader-git-x-flux-build.vercel.app\nSTAGING_MARKET_DATA_OWNER_USER_ID=not-a-uuid\n' >"$T/cfg/badowner.env"; chmod 600 "$T/cfg/badowner.env"
refused r10 "a malformed Staging owner UID" QA_ENV_FILE="$T/cfg/badowner.env" bash $R --expect "$SHA"
echo "// dirty" >>"$T/clone/supabase/functions/coach/index.ts"
refused r11 "a dirty working tree" bash $R --expect "$SHA"
git -C "$T/clone" checkout -q -- supabase/functions/coach/index.ts

# 3. full run (fake CLI + fake curl)
rc=$(run full bash $R --expect "$SHA")
ok "full run: exit 0, all checks passed" "$([ "$rc" = 0 ] && grep -q 'DONE: all checks passed' "$T/full.out" && echo 1 || echo 0)" "rc=$rc $(grep -E 'FAIL|REFUSED' "$T/full.out" | head -3)"
order=$(grep '^functions deploy' "$T/full.log" | awk '{print $3}' | tr '\n' ' ')
ok "deploy order: market-data coach chart-vision broker integrations connector strategy-interpret" "$([ "$order" = "market-data coach chart-vision broker integrations connector strategy-interpret " ] && echo 1 || echo 0)" "$order"
ok "every hosted call targets --remote=staging; never --yes, --no-verify-jwt or config push" "$(grep -vE '^--version' "$T/full.log" | grep -vq -- '--remote=zmcuxkxtlnxqyigsxhdk' && echo 0 || (grep -qE -- '--yes|--no-verify-jwt|config push|mviixxdgkwjbkqnsozkr' "$T/full.log" && echo 0 || echo 1))"
ok "secrets: ALLOWED_ORIGINS, INTEGRATIONS_ALLOWED_ORIGINS and a new INTEGRATIONS_ENCRYPTION_KEY; no model key" "$(sort "$T/full.log.secret-names" | tr '\n' ' ' | grep -qx 'ALLOWED_ORIGINS INTEGRATIONS_ALLOWED_ORIGINS INTEGRATIONS_ENCRYPTION_KEY MARKET_DATA_OWNER_USER_ID ' && echo 1 || echo 0)" "$(cat "$T/full.log.secret-names" | tr '\n' ' ')"
ok "summary never contains a secret value" "$(grep -qE 'eyJstaging.fake|sk-fake' "$T/full/summary.txt" && echo 0 || echo 1)"
ok "summary records the Production statement" "$(grep -q 'Production (mviixxdgkwjbkqnsozkr) was not targeted' "$T/full/summary.txt" && echo 1 || echo 0)"

# 4. verification catches real problems
rc=$(run broken FAKE_CORS_BROKEN=coach bash $R --expect "$SHA")
ok "a deployed wildcard CORS answer fails the run" "$([ "$rc" = 1 ] && grep -q 'FAIL  CORS coach: approved origin echoed exactly' "$T/broken.out" && echo 1 || echo 0)" "rc=$rc"
rc=$(run badjwt FAKE_BAD_JWT=connector bash $R --expect "$SHA")
ok "connector deployed WITH gateway JWT fails the inventory check" "$([ "$rc" = 1 ] && grep -q 'FAIL  inventory: connector' "$T/badjwt.out" && echo 1 || echo 0)" "rc=$rc"
rc=$(run conn500 FAKE_CONNECTOR_500=1 bash $R --expect "$SHA")
ok "connector HTTP 500 is not mistaken for successful device-token refusal" "$([ "$rc" = 1 ] && grep -q 'FAIL  connector refuses a missing device token' "$T/conn500.out" && echo 1 || echo 0)" "rc=$rc"
rc=$(run extra FAKE_EXTRA_FN=hello bash $R --expect "$SHA")
ok "an unexpected extra function fails the inventory check" "$([ "$rc" = 1 ] && grep -q 'FAIL  inventory: no function beyond the seven' "$T/extra.out" && echo 1 || echo 0)" "rc=$rc"
rc=$(run depfail FAKE_FAIL_DEPLOY=broker bash $R --expect "$SHA")
ok "a failed deploy stops before the next function" "$([ "$rc" = 1 ] && ! grep -q 'functions deploy integrations' "$T/depfail.log" && echo 1 || echo 0)" "rc=$rc"

rc=$(run garbled FAKE_SECRETS=garbled bash $R --expect "$SHA")
ok "unreadable secret names: refused, no key generated, nothing deployed" "$([ "$rc" = 2 ] && [ ! -s "$T/garbled.log.secret-names" ] && ! grep -q 'functions deploy' "$T/garbled.log" && echo 1 || echo 0)" "rc=$rc"
rc=$(run haskey FAKE_SECRETS=haskey bash $R --expect "$SHA")
ok "an existing INTEGRATIONS_ENCRYPTION_KEY is never rotated" "$([ "$rc" = 0 ] && ! grep -qx INTEGRATIONS_ENCRYPTION_KEY "$T/haskey.log.secret-names" && echo 1 || echo 0)" "rc=$rc $(cat "$T/haskey.log.secret-names" 2>/dev/null | tr '\n' ' ')"

echo; echo "DEPLOY RUNNER SELF-TEST: $pass passed, $failn failed"
[ "$failn" -eq 0 ]
