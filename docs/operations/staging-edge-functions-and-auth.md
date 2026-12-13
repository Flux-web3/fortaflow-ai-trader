# Staging: Edge Functions and Auth

How to bring the staging Supabase project (`zmcuxkxtlnxqyigsxhdk`, "fortaflow-staging") to
parity with production for Edge Functions and Auth, **without copying anything from
production**. Production is `mviixxdgkwjbkqnsozkr`; nothing in this document is run against it.

Status when written (18 Nov 2026):

- Production runs six functions: broker v8, coach v6, connector v4, integrations v6,
  market-data v8 and chart-vision v2.
- Staging runs none.
- Staging database migrations are applied through 0017.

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
| `market-data`  | true                                                        | Signed-in trader only                                                                                                                                                                        |
| `integrations` | true                                                        | The trader's JWT. The scheduler path is checked _inside_ the function against `RUN_JOBS_SECRET`.                                                                                             |
| `connector`    | **false** (`supabase/config.toml`, `[functions.connector]`) | The MT5 connector authenticates with its own device token: the pairing code, then a device token whose hash is checked server-side. A user JWT would make every pairing fail at the gateway. |

Do not turn `verify_jwt` off for any other function.

`connector` imports `../integrations/core/errors.ts`, so it must be deployed from the repository tree, not as an isolated folder.

## 3. Secret inventory (derived from the source on main `4baf583`)

Every secret is read **per request**, not at module load (see the comment on `readConfig` in `supabase/functions/integrations/config.ts`). A missing secret therefore produces a readable error or a degraded response for that feature; it never takes down the function.

| Variable                                                                         | Read by                                                | Required?                            | Staging value                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------- | ------------------------------------------------------ | ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`                 | broker, connector, integrations                        | Required                             | **Injected by Supabase automatically** for the staging project. Do not set them by hand.                                                                                                                          |
| `ANTHROPIC_API_KEY`                                                              | coach, chart-vision                                    | Optional                             | If absent, `coach` returns 200 with `configured: false` (designed degraded state). Use a separate staging key with a spend limit, or leave unset.                                                                 |
| `ANTHROPIC_MODEL`                                                                | coach, chart-vision                                    | Optional                             | Defaults in code.                                                                                                                                                                                                 |
| `INTEGRATIONS_ENCRYPTION_KEY`                                                    | integrations (seals provider credentials, AES-256-GCM) | Required for any provider connection | A **new** 32-byte key, generated for staging. Never the production key.                                                                                                                                           |
| `INTEGRATIONS_ENCRYPTION_KEY_PREVIOUS`                                           | integrations                                           | Optional (only during key rotation)  | Unset                                                                                                                                                                                                             |
| `INTEGRATIONS_ALLOWED_ORIGINS`                                                   | integrations (CORS)                                    | **Required for browser use**         | Exact comma-separated origins. If **empty, no CORS headers are sent and every browser call from the Preview fails.** List the stable Preview alias or aliases. A per-deployment hash URL changes on every deploy. |
| `RUN_JOBS_SECRET`                                                                | integrations (scheduler path)                          | Optional                             | If absent, scheduler calls are refused (safe). The browser poll still advances jobs.                                                                                                                              |
| `INTEGRATIONS_TIMEOUT_MS`, `INTEGRATIONS_MAX_ATTEMPTS`, `INTEGRATIONS_BUDGET_MS` | integrations                                           | Optional                             | Code defaults (15000 / 3 / 50000)                                                                                                                                                                                 |
| `METAAPI_TOKEN`                                                                  | broker (MT4/MT5); integrations' metatrader provider    | Conditional                          | **Leave unset** unless a separate MetaApi account holds only demo accounts. If unset, the broker capability check reports MetaTrader unavailable.                                                                 |
| `METAAPI_REGION`                                                                 | broker                                                 | Optional                             | Defaults to `new-york`                                                                                                                                                                                            |
| `CTRADER_CLIENT_ID`, `CTRADER_CLIENT_SECRET`                                     | broker (cTrader)                                       | Conditional                          | Leave unset unless a staging cTrader app exists. If unset, the capability check reports cTrader unavailable.                                                                                                      |

## 4. Deploy (owner, Supabase CLI, from the repository root)

```bash
git switch main && git pull            # deploy reviewed source only
bunx supabase login
bunx supabase functions list --project-ref zmcuxkxtlnxqyigsxhdk      # expect: none yet

# Staging-only secrets. Values are generated locally and never echoed.
bunx supabase secrets set --project-ref zmcuxkxtlnxqyigsxhdk \
  INTEGRATIONS_ENCRYPTION_KEY="$(openssl rand -base64 32)"
bunx supabase secrets set --project-ref zmcuxkxtlnxqyigsxhdk \
  INTEGRATIONS_ALLOWED_ORIGINS="https://<stable-preview-alias>.vercel.app"
bunx supabase secrets list --project-ref zmcuxkxtlnxqyigsxhdk       # names and digests only

# All six functions. config.toml applies verify_jwt=false to connector only.
bunx supabase functions deploy --project-ref zmcuxkxtlnxqyigsxhdk
bunx supabase functions list --project-ref zmcuxkxtlnxqyigsxhdk      # expect 6 ACTIVE
```

Why the CLI and not the MCP `deploy_edge_function` tool:

- `integrations` is about 98 files (1.6 MB), and `connector` imports across function folders. The CLI bundles them the way production was deployed.
- Mixing deploy methods across functions would make staging a different artefact from production.

## 5. Post-deploy verification

1. **Inventory:** six functions ACTIVE. `verify_jwt` is false for `connector` only (`functions list`, or the dashboard).
2. **Gateway JWT:** a request without `Authorization` to `broker`, `coach`, `chart-vision`, `market-data` or `integrations` returns 401 from the gateway. `connector` does not return a gateway 401, but its own handler refuses a missing or invalid device token.
3. **Missing-secret behaviour (expected):**
   - `coach` / `chart-vision`: `configured: false`;
   - broker capabilities: MetaTrader and cTrader unavailable;
   - integrations connect: a named "missing INTEGRATIONS_ENCRYPTION_KEY" error if it was skipped.
4. **CORS:** from the Preview origin, an `OPTIONS` to `integrations` returns `access-control-allow-origin` equal to that origin. Any other origin gets no CORS headers.
5. **Synthetic workflows** (two-tenant harness, `scripts/qa/`): exchange connect with a fake key is refused cleanly; the connector pairing code is minted and claimed for the owner only; cross-tenant calls are refused.
6. **Logs:** the dashboard's Edge Function logs, or `query_logs` with source `function_edge_logs`. No stack traces leaking secrets.

## 6. Auth configuration checklist (staging dashboard only)

Facts from the code (main `4baf583`):

- **Signup expects a 6-digit email OTP.** `authService.signUpWithEmail` returns `confirmation-required` when there is no session. `confirmSignUpCode` calls `verifyOtp({ email, token, type: "email" })`. `resendSignUpCode` calls `auth.resend({ type: "signup" })`.
- **`/auth/callback`** has supabase-js redeem a code from the URL (`detectSessionInUrl`, default flow). It serves the OAuth redirect and would also accept a link-style confirmation, but the signup UI asks for a code, not a link.
- **Google sign-in** pre-checks enabled providers (`getEnabledProviders`). Since this change the sign-in page **hides** the Google button, its divider and the Google line on the confirm screen when the project reports Google off (staging today), and keeps them when Google is on or the answer is unknown (`isProviderOffered`, fail-open). No staging Google client is needed for a coherent staging UI.
- **There is no CAPTCHA token flow** in the frontend. No hCaptcha or Turnstile code exists.
- **`supabase/config.toml [auth]` is local-development config**, not the hosted settings.

| #   | Setting (Authentication → …)                | Staging target                                                                                                                                                                                                      | Owner input needed                                                            |
| --- | ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| 1   | Emails → SMTP                               | Custom SMTP from an approved provider, with sandbox or test credentials                                                                                                                                             | SMTP host, user and password (entered in the dashboard), and a sender address |
| 2   | Emails → Templates → _Confirm signup_       | Paste `supabase/templates/confirm_signup.html` (code `{{ .Token }}` first, link as fallback). **Not** via `supabase config push`, which would also push local-only settings such as `enable_confirmations = false`. | —                                                                             |
| 3   | Providers → Email                           | Confirm email **on** (do not disable it as a shortcut). OTP length 6; record OTP expiry.                                                                                                                            | —                                                                             |
| 4   | URL Configuration                           | Site URL = stable Preview alias. Redirect URLs include `https://<stable-preview-alias>/auth/callback` (and a preview wildcard if used).                                                                             | Which alias is canonical for staging                                          |
| 5   | Providers → Google                          | **Off** (the UI now hides it). Enable only with a staging-only Google OAuth client; never reuse production's client.                                                                                                | Only if Google is wanted on staging: a staging OAuth client                   |
| 6   | Attack protection → Leaked passwords (HIBP) | Enable on staging and test a known-breached password                                                                                                                                                                | Plan eligibility (see FFB-089)                                                |
| 7   | Attack protection → CAPTCHA                 | **Leave off** until a frontend CAPTCHA token flow is implemented, or every signup and login breaks                                                                                                                  | —                                                                             |
| 8   | Rate limits                                 | Record "minimum interval per user" (production is documented as 420 s in `authService.ts`) and the email-send rate                                                                                                  | —                                                                             |

Until SMTP is configured, run authenticated QA with users pre-confirmed through the Admin API (the harness does this). Signup, delivery and OTP can only be accepted once rows 1–3 are done, and **only to approved test inboxes**.

## 7. One coherent sign-up flow

The flow is the 6-digit code:

1. Sign-up returns `confirmation-required`.
2. The email carries `{{ .Token }}`.
3. The screen calls `verifyOtp({ type: "email" })`.

The link in the same email is a fallback only. It works only where `/auth/callback` is in
the project's Redirect URLs.

Production uses the same template and needs the same paste, but only as a separate,
owner-approved change.

Until rows 1–3 are done on staging, sign-up and OTP stay **Blocked by owner-controlled
dependency**. Authenticated QA uses Admin-API pre-confirmed fixtures instead.
