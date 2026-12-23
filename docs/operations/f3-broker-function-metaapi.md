# F-3: the production `broker` Edge Function and its MetaApi dependency

Status: **code path removed and deployed (20 Dec 2026); owner actions open.** The first sections
are the investigation of 18 December, kept as written. What was done, and what is left, is at the
end. Data reads were read-only aggregates. No credential values were read.

## What it is

- Source: `supabase/functions/broker/` (`index.ts` 526 lines, `metaapi.ts` 632, `ctrader.ts`
  569, `shared.ts` 133).
- Production: deployed as `broker` v9, on the release `main` = `e86b97f`.
- It is one endpoint with these actions:
  - `providers`: reports which platforms have secrets configured. `mt` is true when
    `METAAPI_TOKEN` is set.
  - `connect-mt`: MT4/MT5 through MetaApi.
  - `ctrader-url` and `connect-ctrader`: cTrader OAuth. Spotware's own API, no MetaApi.
  - `sync`: pulls history.
  - `disconnect`.
- Browser caller: `src/lib/services/brokerService.ts`, which calls
  `functions.invoke("broker", …)`.

## Credential handling (MT path)

1. `connect-mt` takes **login, password and server** from the request body
   (`index.ts`, around line 210). The server does not check whether it is the investor or the
   master password. Only the UI wording asks for the investor password.
2. `metaapi.provisionAccount` POSTs login, password and server to the MetaApi provisioning API
   (`mt-provisioning-api-v1.agiliumtrade.agiliumtrade.ai`). **MetaApi then stores the trader's
   broker password.** FortaFlow does not store it: `broker_credentials` holds cTrader tokens
   only, and that table has 0 rows in production.
3. All MetaApi calls use `METAAPI_TOKEN`. The source's own comment says this token "can read and
   trade every account under this app's MetaApi subscription". It is an account-wide, trade-capable
   vendor token held in Edge secrets.
4. `disconnect` calls `metaapi.deleteAccount(external_account_id)` and then deletes the
   connection row. Trades and credentials cascade with the row.

## Conflict with current decisions

- It contradicts the Managed MT Gateway decision (30 Nov) and FFB-134: first-party, no MetaApi,
  no paid per-account bridge.
- It breaks AC-EIE-05 in substance. A master password would be accepted and handed to a
  trade-capable third party, because nothing in the server enforces investor-only.
- The UI no longer offers MetaApi for MT5. `accounts.index.tsx` routes MT5 to the superseded
  customer-run `connector` flow (FFB-019). **MT4 still shows the MetaApi form** whenever
  `providers.mt` is true. Whether `METAAPI_TOKEN` is set in production is **unknown**: secret
  values were not read, and its presence was not queried.

## User impact (production, read-only aggregates, 18 Dec)

- `broker_connections`: **1 row**. Platform mt5, status `error`, `is_live` false, created
  2026-08-26, never synced, 0 trades, error recorded.
- That row has a MetaApi `external_account_id`. **One MetaApi account was probably provisioned**
  and may still exist on the MetaApi side, holding that user's broker password. Whether MetaApi
  still has it can only be checked with the MetaApi token or dashboard, which this session does
  not have.
- `broker_credentials`: 0 rows. `broker_trades` for the row: 0.
- Comments in the source and in `accounts.index.tsx` record that MetaApi refused high-reliability
  provisioning ("top up your account"). That fits the `error` status.

## Removal and migration requirements (each needs approval)

1. **Contain the stored password.** Have the account owner disconnect, or have an operator run
   `disconnect` for that row. This deletes the MetaApi account, then the row. If the MetaApi
   subscription has lapsed, delete it from the MetaApi dashboard instead. Tell the user to
   change their investor password, and their master password if that is what they entered.
2. **Close the MT4 MetaApi path.** Remove the MT4 form branch from `accounts.index.tsx`, and make
   `connect-mt` return 410 with a pointer to CSV import or FFB-134. This needs a code PR plus a
   function redeploy.
3. **Rotate or remove `METAAPI_TOKEN`** from production Edge secrets once step 1 is done. This is
   a production secret change.
4. **Keep the cTrader actions.** They do not use MetaApi. Splitting them from `broker` is
   optional and not needed for F-3.
5. **Move MT5 to FFB-134** once the real-terminal acceptance passes (see
   `docs/integrations/mt5-hosting-and-acceptance-plan.md`). Until then, MT5 users get CSV
   import. The superseded customer `connector` flow should stop being offered, which is a
   separate UI decision.
6. Add a test asserting no `agiliumtrade`, `metaapi` or `METAAPI_TOKEN` reference in
   `supabase/functions/**` or `src/**`. It joins the R-64 family of guards.

Not established:

- Whether the one user entered an investor or a master password.
- Whether MetaApi still holds the account.
- Whether `METAAPI_TOKEN` is set in production.

## Removal executed (19–20 Dec 2026, owner-approved)

| Step                                                         | Status                                                                                                       | Evidence                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Dependency inventory                                         | Done                                                                                                         | Only `broker` v9 executed MetaApi code. `integrations`, `connector`, `market-data`, `coach` and `chart-vision` mention it in comments only. No MetaApi variable in Vercel. `METAAPI_REGION` unset.                                                                                                          |
| Disable the obsolete connection                              | Done                                                                                                         | The one MT5 row (0 trades, 0 credentials) was set to `disconnected` with a dated `last_error`.                                                                                                                                                                                                              |
| Delete the connection row                                    | Done (20 Dec)                                                                                                | `delete … where id='96b2e5b8-…' and status='disconnected' and platform in ('mt4','mt5') returning id` returned that one id.                                                                                                                                                                                 |
| MetaApi accounts under the token                             | Partly done                                                                                                  | A dry-run listing found one account: UNDEPLOYED and FortaFlow-named. It does not match the deleted row by id, and no login or server was returned, so it was **not deleted**. Revoking the token (below) leaves it with no credential that can deploy it. The owner can delete it in the MetaApi dashboard. |
| Close the code path                                          | **Deployed** as `broker` v10 (verify_jwt on) from draft PR #35. This change brings the same source to `main` | `metaapi.ts` was removed. `connect-mt` returns 410, sync for MT rows returns 410 before the row changes, and `providers.mt` is always false. cTrader is unchanged. The guard is `tests/security/no-metaapi.test.ts`, and the deployed files were read back and match the branch.                            |
| Temporary `metaapi-decommission` function                    | Retired                                                                                                      | It now answers 410 and reads no secrets. The owner can delete it in the dashboard.                                                                                                                                                                                                                          |
| Remove `METAAPI_TOKEN` and revoke it at MetaApi              | **Owner action**                                                                                             | Supabase → Project → Edge Functions → Secrets → delete `METAAPI_TOKEN`. Then MetaApi dashboard → API access → revoke the token. MCP cannot delete secrets.                                                                                                                                                  |
| Notify the affected user to change their MetaTrader password | **Owner action**                                                                                             | A message is drafted in the session report. Look up the email from the user id in Supabase Auth.                                                                                                                                                                                                            |

## Cleanup status, checked 23 Dec 2026

Read-only checks: row counts and function details. No row content, secret or token was read, and
nothing was changed.

| Item                            | Status                               | What was checked                                                                                                                       |
| ------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| MetaTrader connections          | **Clean**                            | 0 MetaTrader rows in `broker_connections`, 0 rows in `broker_credentials`                                                              |
| cTrader connections             | None exist                           | 0 cTrader rows, so a redeploy affects no connected account                                                                             |
| Deployed `broker`               | **Clean**                            | v10. The deployed files are the same as this change                                                                                    |
| `metaapi-decommission` function | Retired, still listed                | v3, unchanged since 20 Dec                                                                                                             |
| `METAAPI_TOKEN` secret          | **Open: assume it still exists**     | `docs/integrations/README.md` recorded it as set on 24 Aug. The tools used here cannot list secrets, and no record says it was deleted |
| Token at MetaApi                | **Open: assume it still works**      | Needs the owner's MetaApi login                                                                                                        |
| Remaining MetaApi account       | **Open**                             | One undeployed account was seen on 20 Dec. It may hold a broker password                                                               |
| Telling the affected person     | **Open: no record that it was done** | Nobody was contacted from here                                                                                                         |

Steps for the owner, in this order:

1. Delete the remaining account in the MetaApi dashboard, so that no stored password is left there.
2. Revoke the token there.
3. Delete `METAAPI_TOKEN` in Supabase, under Edge Functions → Secrets. Nothing reads it now.
4. Tell the affected person to change the MetaTrader password they entered.
5. Delete the `metaapi-decommission` function.
