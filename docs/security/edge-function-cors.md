# Edge Function CORS (R-76)

Status 22 Nov 2026: **implemented in source and tested locally** (Draft PR, branch `ccr-3406d4c6-7ca5we-cors`). Not deployed to Staging or Production. Production's six functions still run the code on `main` (wildcard CORS on four of them) until a separately approved release.

## Inventory (source on `main` at `ce6fd36`)

| Function                                     | Before                                               | After this change                                      | Gateway JWT                                             |
| -------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------ | ------------------------------------------------------- |
| `market-data`                                | `Access-Control-Allow-Origin: *`                     | exact allowlist (`ALLOWED_ORIGINS`, `_shared/cors.ts`) | on                                                      |
| `coach`                                      | `*`                                                  | exact allowlist                                        | on                                                      |
| `broker`                                     | `*`                                                  | exact allowlist                                        | on                                                      |
| `chart-vision`                               | `*`                                                  | exact allowlist                                        | on                                                      |
| `integrations`                               | own exact allowlist (`INTEGRATIONS_ALLOWED_ORIGINS`) | unchanged; pinned by test                              | on                                                      |
| `connector`                                  | no browser CORS (device-token caller)                | unchanged; pinned by test                              | **off by design** (device token checked in the handler) |
| `strategy-interpret` (PR #18, not on `main`) | exact allowlist (`corsFor`, `ALLOWED_ORIGINS`)       | same contract                                          | on                                                      |

So **four** functions on `main` used a wildcard (an earlier note said five; `connector` sends no CORS headers at all and was miscounted). None of the four is unauthenticated: the gateway verifies the JWT. The risk is that any web page that holds or obtains a user's token can read these responses cross-origin; no exploitation has been observed or is claimed.

## Contract (`supabase/functions/_shared/cors.ts`)

- Browser origin in `ALLOWED_ORIGINS` → that exact origin is echoed; never `*`.
- Browser origin not listed, or the list missing/empty → **403 before any work**, no allow-origin header.
- No `Origin` header (server-to-server) → handled as before, no CORS headers.
- `Vary` includes `Origin` on every response while preserving existing handler cache keys (and avoiding duplicate `Origin` entries). Entries that are not exact origins (`*`, paths, trailing slashes) are ignored. The list is read per request. Preflights are answered before the handler. A handler cannot reintroduce a wildcard.
- Allowed request headers keep `authorization`; JWT and in-function identity checks are untouched.

## Evidence (local)

- `tests/functions/cors.test.ts` — 25 tests (approved / foreign / missing list / preflight / authenticated pass-through / handler 401 pass-through / no-Origin / preservation and deduplication of `Vary` / wildcard `Vary` / wiring of all six functions / no wildcard anywhere / only `connector` disables JWT). Negative control: restoring the original `coach` code fails the wiring and wildcard tests.
- `deno check` of the four functions under Deno 2.9.6, and each served by Deno and probed over HTTP: approved origin → exact echo; foreign → 403; no `Origin` → unchanged; no `ALLOWED_ORIGINS` → every browser origin 403.

## Deploy

`scripts/staging/deploy-staging-functions.sh` sets `ALLOWED_ORIGINS` before deploying (an unset list would refuse every browser call) and verifies CORS per function on Staging. See `docs/operations/staging-edge-functions-and-auth.md` §4–5. **Production needs the same `ALLOWED_ORIGINS` secret set before these functions are deployed there**, or the production app's browser calls to them will be refused.
