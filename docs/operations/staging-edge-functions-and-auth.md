# Staging: Edge Functions and Auth

How to bring the staging Supabase project (`zmcuxkxtlnxqyigsxhdk`, "fortaflow-staging") to
parity with production for Edge Functions and Auth, **without copying anything from
production**. Production is `mviixxdgkwjbkqnsozkr`; nothing in this document is run against it.

Status rechecked (22 Nov 2026):

- Production is at migration 0015 and runs six functions: broker v8, coach v6, connector v4, integrations v6, market-data v8 and chart-vision v2.
- Staging is at migration 0019 and runs no Edge Functions.
- Phase 0 is not complete: authenticated browser QA, Storage isolation, Auth/OTP/SMTP, CAPTCHA flow and other acceptance items remain open.

Companion: `docs/operations/staging-first-migrations.md` covers database promotion.

## 1. Safety rules

- **Never copy a production secret to staging.**
  - Staging gets its own values, or none. A missing value degrades a feature; a copied production value lets staging act on real accounts.
  - `METAAPI_TOKEN` in particular is an account-wide MetaApi token **with trading permission**.
- Never print, log, commit or paste secret values. Set them from your own terminal so the value never passes through chat, a ticket or a CI log.
- Never put a service-role key in a `VITE_*` variable: those are compiled into the browser bundle.
- Before every command, check the project ref is `zmcuxkxtlnxqyigsxhdk`.

## 2. Function inventory and JWT settings

| Function       | Gateway `verify_jwt`                                        | Why                                                                                                                                                                                          |
| -------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `broker`       | true                                                        | Signed-in trader only                                                                                                                                                                        |
| `coach`        | true                                                        | Signed-in trader only                                                                                                                                                                        |
| `chart-vision` | true                                                        | Signed-in trader only                                                                                                                                                                        |
| `market-data`  | true                                                        | Verified JWT plus the configured FortaFlow owner UID only                                                                                                                                                                        |
| `integrations` | true                                                        | The trader's JWT. The scheduler path is checked _inside_ the function against `RUN_JOBS_SECRET`.                                                                                             |
| `connector`    | **false** (`supabase/config.toml`, `[functions.connector]`) | The MT5 connector authenticates with its own device token: the pairing code, then a device token whose hash is checked server-side. A user JWT would make every pairing fail at the gateway. |

| `strategy-interpret` (PR #18) | true | Signed-in trader only. Not on `main`; deployed from PR #18's reviewed commit by the runner (§4). |

Do not turn `verify_jwt` off for any other function.

**CORS (R-76, 22 Nov 2026).** The PR #20 source branch changes `broker`, `coach`, `chart-vision` and `market-data` from `Access-Control-Allow-Origin: *` to the exact-origin helper. These changes are not live in Production yet; Production remains on its previous deployment until the reviewed Staging-first release. The branch now serves through `supabase/functions/_shared/cors.ts` (`withCors`): exact origins from `ALLOWED_ORIGINS` only, a foreign or unconfigured browser origin gets 403 before any work, server-to-server calls (no `Origin`) are unchanged, `Vary` retains any handler-specified cache keys and includes `Origin` exactly once. `strategy-interpret` has the same contract (`corsFor`). `integrations` keeps its own `INTEGRATIONS_ALLOWED_ORIGINS` allowlist; `connector` sends no CORS headers (no browser caller). CORS is not authentication: the gateway JWT check above is unchanged. Details: `docs/security/edge-function-cors.md`.

`connector` imports `../integrations/core/errors.ts`, so it must be deployed from the repository tree, not as an isolated folder.

## 3. Secret inventory (current owner-gate branch, 22 Nov 2026)

Every secret is read **per request**, not at module load (see the comment on `readConfig` in `supabase/functions/integrations/config.ts`). A missing secret therefore produces a readable error or a degraded response for that feature; it never takes down the function.

| Variable                                                                         | Read by                                                             | Required?                                                      | Staging value                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`                 | broker, connector, integrations                                     | Required                                                       | **Injected by Supabase automatically** for the staging project. Do not set them by hand.                                                                                                                          |
| `ALLOWED_ORIGINS`                                                                | broker, coach, chart-vision, market-data, strategy-interpret (CORS) | **Required for browser use**                                   | Exact comma-separated origins (scheme://host, no path). If empty, every browser call is refused with 403 (fail closed); `*` is ignored. Use the stable Preview alias.                                             |
| `MARKET_DATA_OWNER_USER_ID`                                                     | market-data                                                         | **Required**                                                       | UUID of the dedicated Staging Auth owner user; missing/malformed value denies all market-data requests. Never copy the Production UID.             |
| `ANTHROPIC_API_KEY`                                                              | coach, chart-vision, strategy-interpret                             | Optional                                                       | If absent, these return 200 with `configured: false` (designed degraded state). Use a separate staging key with a spend limit, or leave unset. Never production's key.                                            |
| `ANTHROPIC_MODEL`                                                                | coach, chart-vision, strategy-interpret                             | Optional in code; **required by the runner when a key is set** | The code default (`claude-sonnet-5`) has not been verified against the live API. The runner refuses a key without an explicit model and checks the model with the Anthropic models API before setting it.         |
| `INTEGRATIONS_ENCRYPTION_KEY`                                                    | integrations (seals provider credentials, AES-256-GCM)              | Required for any provider connection                           | A **new** 32-byte key, generated for staging. Never the production key.                                                                                                                                           |
| `INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS`                                           | integrations                                                        | Optional (only during key rotation)                            | Unset                                                                                                                                                                                                             |
| `INTEGRATIONS_ALLOWED_ORIGINS`                                                   | integrations (CORS)                                                 | **Required for browser use**                                   | Exact comma-separated origins. If **empty, no CORS headers are sent and every browser call from the Preview fails.** List the stable Preview alias or aliases. A per-deployment hash URL changes on every deploy. |
| `RUN_JOBS_SECRET`                                                                | integrations (scheduler path)                                       | Optional                                                       | If absent, scheduler calls are refused (safe). The browser poll still advances jobs.                                                                                                                              |
| `INTEGRATIONS_TIMEOUT_MS`, `INTEGRATIONS_MAX_ATTEMPTS`, `INTEGRATIONS_BUDGET_MS` | integrations                                                        | Optional                                                       | Code defaults (15000 / 3 / 50000)                                                                                                                                                                                 |
| `METAAPI_TOKEN`                                                                  | broker (MT4/MT5); integrations' metatrader provider                 | Conditional                                                    | **Leave unset** unless a separate MetaApi account holds only demo accounts. If unset, the broker capability check reports MetaTrader unavailable.                                                                 |
| `METAAPI_REGION`                                                                 | broker                                                              | Optional                                                       | Defaults to `new-york`                                                                                                                                                                                            |
| `CTRADER_CLIENT_ID`, `CTRADER_CLIENT_SECRET`                                     | broker (cTrader)                                                    | Conditional                                                    | Leave unset unless a staging cTrader app exists. If unset, the capability check reports cTrader unavailable.                                                                                                      |

## 4. Deploy (owner, Supabase CLI 3.x, from a clean checkout)

Use `scripts/staging/deploy-staging-functions.sh` (supersedes PR #17's `deploy-edge-functions.sh`, which deploys `origin/main`'s six functions only, cannot deploy `strategy-interpret`, and checks CORS on `integrations` alone). It refuses production, `--yes`/`SUPABASE_YES` and a dirty or unpushed checkout, and never passes `--no-verify-jwt`.

```bash
git switch ccr-3406d4c6-7ca5we-market-data-owner-gate && git pull --ff-only
supabase --version                                         # 3.x
supabase login
# Env file outside the repo, chmod 600: STAGING_SUPABASE_ANON_KEY, STAGING_ALLOWED_ORIGIN,
# STAGING_MARKET_DATA_OWNER_USER_ID (UUID of the Staging owner Auth user).
# (optional: STAGING_ANTHROPIC_API_KEY + STAGING_ANTHROPIC_MODEL, staging-only).
QA_ENV_FILE=~/.config/fortaflow/staging-qa.env \
  scripts/staging/deploy-staging-functions.sh --expect "$(git rev-parse HEAD)" --plan   # no hosted call
QA_ENV_FILE=~/.config/fortaflow/staging-qa.env \
  scripts/staging/deploy-staging-functions.sh --expect "$(git rev-parse HEAD)"
```

- **Provenance:** the six functions, `_shared/` and `config.toml` come from this checkout (equal to `origin/<branch>` and `--expect`); `strategy-interpret` comes from PR #18 at `b20452c802403ee96742beff8274ab9a6f531b51`, its two files pinned by sha256. Both are assembled with `git archive` into a temporary workdir, so cross-folder imports (`connector` → `integrations/core`, four functions → `_shared/cors.ts`) are bundled from the same reviewed trees. A sha256 manifest of every deployed file is written to the evidence folder.
- **Secrets (staging only, names logged, values never):** `ALLOWED_ORIGINS` and `INTEGRATIONS_ALLOWED_ORIGINS` = the Preview origin(s); `MARKET_DATA_OWNER_USER_ID` = the dedicated Staging Auth UID; `INTEGRATIONS_ENCRYPTION_KEY` generated locally **only if absent** (never rotated; the run refuses if it cannot read the existing names); the Anthropic pair only if given and the model is accepted by the API.
- **Order:** market-data, coach, chart-vision, broker → integrations → connector → strategy-interpret (`--remote=<staging> --use-api`); a failed deploy stops the run.
- Self-test (fake CLI and fake HTTP, not hosted evidence): `tests/staging/deploy-selftest/selftest.sh`. It now also refuses a missing or malformed Staging owner UID; run it from the exact deployment branch before any hosted command.

Why the CLI and not the MCP `deploy_edge_function` tool:

- `integrations` is about 98 files (1.6 MB), and `connector` imports across function folders. The CLI bundles them the way production was deployed.
- Mixing deploy methods across functions would make staging a different artefact from production.

## 5. Post-deploy verification

The runner performs 1, 2 and 4 itself and records them in `summary.txt`.

1. **Inventory:** exactly seven functions ACTIVE (the six plus `strategy-interpret`). `verify_jwt` is false for `connector` only.
2. **Gateway JWT and owner scope:** a request without `Authorization` to `broker`, `coach`, `chart-vision`, `market-data`, `integrations` or `strategy-interpret` returns 401 from the gateway. For market-data, a valid non-owner Staging user must receive 403. The owner must also receive a no-licensed-source response while P4 Binance REST remains pending; this request must not call Binance. A missing/malformed owner secret must return 503. Yahoo-resolving symbols must return a no-licensed-source error and must not trigger a Yahoo request. Only after P4 is explicitly approved may a separate reviewed change enable Binance REST and add an owner-only live-provider probe. `connector` does not return a gateway 401, but its own handler refuses a missing or invalid device token.
3. **Missing-secret behaviour (expected):**
   - `coach` / `chart-vision`: `configured: false`;
   - broker capabilities: MetaTrader and cTrader unavailable;
   - integrations connect: a named "missing INTEGRATIONS_ENCRYPTION_KEY" error if it was skipped.
4. **CORS:** for each of `market-data`, `coach`, `chart-vision`, `broker`, `integrations` and `strategy-interpret`, an `OPTIONS` from the Preview origin returns `access-control-allow-origin` equal to that origin, and a foreign origin gets no allow-origin header. `strategy-interpret` without a model key answers `configured: false`.
5. **Synthetic workflows** (two-tenant harness, `scripts/qa/`): exchange connect with a fake key is refused cleanly; the connector pairing code is minted and claimed for the owner only; cross-tenant calls are refused.
6. **Logs:** the dashboard's Edge Function logs, or `query_logs` with source `function_edge_logs`. No stack traces leaking secrets.

## 6. Auth configuration checklist (staging dashboard only)

Facts from the code (main `4baf583`):

- **Signup expects a 6-digit email OTP.** `authService.signUpWithEmail` returns `confirmation-required` when there is no session. `confirmSignUpCode` calls `verifyOtp({ email, token, type: "email" })`. `resendSignUpCode` calls `auth.resend({ type: "signup" })`.
- **`/auth/callback`** has supabase-js redeem a code from the URL (`detectSessionInUrl`, default flow). It serves the OAuth redirect and would also accept a link-style confirmation, but the signup UI asks for a code, not a link.
- **Google sign-in** pre-checks enabled providers (`getEnabledProviders`) and shows a friendly error when Google is off.
- **There is no CAPTCHA token flow** in the frontend. No hCaptcha or Turnstile code exists.
- **`supabase/config.toml [auth]` is local-development config**, not the hosted settings.

| #   | Setting (Authentication → …)                | Staging target                                                                                                                          | Owner input needed                                                            |
| --- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 1   | Emails → SMTP                               | Custom SMTP from an approved provider, with sandbox or test credentials                                                                 | SMTP host, user and password (entered in the dashboard), and a sender address |
| 2   | Emails → Templates → _Confirm signup_       | Body uses `{{ .Token }}` (6 digits), matching the OTP screen. Keep `{{ .ConfirmationURL }}` only as a secondary link if wanted.         | —                                                                             |
| 3   | Providers → Email                           | Confirm email **on** (do not disable it as a shortcut). OTP length 6; record OTP expiry.                                                | —                                                                             |
| 4   | URL Configuration                           | Site URL = stable Preview alias. Redirect URLs include `https://<stable-preview-alias>/auth/callback` (and a preview wildcard if used). | Which alias is canonical for staging                                          |
| 5   | Providers → Google                          | **Off** until a staging-only Google OAuth client exists. Never reuse production's client.                                               | Approval plus a staging OAuth client                                          |
| 6   | Attack protection → Leaked passwords (HIBP) | Enable on staging and test a known-breached password                                                                                    | Plan eligibility (see FFB-089)                                                |
| 7   | Attack protection → CAPTCHA                 | **Leave off** until a frontend CAPTCHA token flow is implemented, or every signup and login breaks                                      | —                                                                             |
| 8   | Rate limits                                 | Record "minimum interval per user" (production is documented as 420 s in `authService.ts`) and the email-send rate                      | —                                                                             |

Until SMTP is configured, run authenticated QA with users pre-confirmed through the Admin API (the harness does this). Signup, delivery and OTP can only be accepted once rows 1–3 are done, and **only to approved test inboxes**.

For owner-only market-data QA, create a dedicated Staging Auth owner user after rows 1–3 are configured and record its Auth UID. Put that UUID in `STAGING_MARKET_DATA_OWNER_USER_ID` in the chmod-600 QA env file. Create a separate non-owner Staging test user for the 403 check. The runner refuses a missing or malformed owner UUID; never copy the Production user's UID.
