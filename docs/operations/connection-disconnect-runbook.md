# Runbook: disconnecting MetaTrader 5 and exchange connections (migration 0031)

**Nothing here has been done on any hosted environment.** Each step on production needs its
own explicit owner approval. Applying the migration, deploying the functions and merging the
pull request are three separate approvals.

## What a disconnect does

|                          | MetaTrader 5 (connector)                                              | Exchanges (API key)                                                 | cTrader                                                                |
| ------------------------ | --------------------------------------------------------------------- | ------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Code path                | `integrations` function, `disconnect_provider_connection()`           | the same                                                            | `broker` function (unchanged by 0031)                                  |
| New data                 | refused by the database from the moment of commit                     | the same                                                            | connection row deleted                                                 |
| Stored credential        | none is stored; every device token is revoked and unused codes expire | deleted                                                             | tokens deleted                                                         |
| Waiting and running jobs | cancelled; a late write is refused                                    | the same                                                            | none                                                                   |
| Imported history         | kept, unless the person also deletes it                               | the same                                                            | deleted                                                                |
| Journal entries          | kept                                                                  | kept                                                                | kept                                                                   |
| At the other end         | shown per computer, only from evidence                                | **the key still works** until the person deletes it at the exchange | FortaFlow's access stays listed at cTrader until the person removes it |

"Disconnected" and "stopped at the other end" are reported separately. The `disconnect`
answer carries `outcome` (what FortaFlow did) and `providerSide.state`:

| `providerSide.state` | Meaning                                                                                                                        |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `nothing_to_revoke`  | No computer was ever paired.                                                                                                   |
| `awaiting_connector` | At least one computer has not contacted FortaFlow since it lost access. It cannot send data. The program may still be running. |
| `connector_stopped`  | Every computer was refused after losing access (the connector exits on that answer) or reported `unpair`.                      |
| `manual`             | An exchange key. FortaFlow has no way to revoke it and does not claim to.                                                      |
| `unknown`            | The connection was already deleted, so there is no record left.                                                                |

A disconnect is final. To resume, the person connects the account again as a new connection.
Repeating a disconnect is a success and changes nothing.

## Release order

Follow [`production-release.md`](production-release.md): migration 0031 in gate 2, `connector` and then `integrations` in gate 3, the hosted checks in gate 4, a real Windows
computer in gate 5, the app in gate 8. 0031 needs 0008, 0012, 0014 and 0017 only, so it applies to production's 0024. It takes short exclusive locks on the `provider_*` and
`connector_*` tables, and repairs the first four `problem` rows of the audit.

What happens if the pieces are out of step:

| State                                | Result                                                                                                                                  |
| ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| 0031 applied, old functions          | Works. The database already refuses writes after a disconnect and cleans up. The old functions report some refusals as a generic error. |
| New functions, no 0031               | `disconnect` **fails** and changes nothing. It never reports a partial success. Do not leave it like this.                              |
| New app, old functions               | The dialog says a disconnect does not stop the connector, which is true there, and the page keeps the Retire button.                    |
| Old app or an old tab, new functions | Works. The message still says the history was kept.                                                                                     |
| Old connector (0.1.0), new functions | Works. It exits when refused, which is recorded. It has no `unpair` command.                                                            |

## Rollback

Redeploy the previous `integrations` and `connector` first, then run
`supabase/rollback/0031_rollback.sql`. Connections disconnected meanwhile stay disconnected
with their credentials gone. The recorded evidence is lost, and a computer paired to a
connection that is disconnected **later** can send data again. Prefer fixing forward.

## When something goes wrong

| Symptom                                              | Meaning and action                                                                                                                                                                                                                                                                                                                                                                                      |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The disconnect request failed                        | Nothing changed: it is one transaction. Ask the person to try again.                                                                                                                                                                                                                                                                                                                                    |
| "Disconnected, but its history could not be deleted" | The connection is closed. Only the deletion failed. Repeat it from the connection's page.                                                                                                                                                                                                                                                                                                               |
| "Not confirmed yet" for days                         | The computer is off, was wiped or was sold. Its token is dead either way. No action is needed on our side.                                                                                                                                                                                                                                                                                              |
| Function logs show SQLSTATE `ZD001`                  | A late write was refused. This is the fence working. Nothing was stored.                                                                                                                                                                                                                                                                                                                                |
| An audit `problem` row above 0 after 0031            | Rows 1-4: something bypassed the triggers, for example a data-only restore with `session_replication_role = replica`. As `postgres`, run `select public.provider_connection_retire(id) from public.provider_connections where status = 'disconnected';`. Rows 5-6: the sync worker is not running. Any "owner differs" row: treat as a security incident, and do not edit rows before it is understood. |

## Deleting a FortaFlow account

**Never delete a person in the dashboard or with SQL.** That leaves uploaded files and copies behind, makes no deletion record, and a restored backup would bring the person back without
anybody knowing. This page used to say otherwise. Use "Delete an account by hand" in [`account-data-runbook.md`](account-data-runbook.md): it also closes the connections first.

Deleting the user removes the record of whether each computer stopped. If the person wants
that confirmed, do it before the deletion. cTrader access and exchange keys must be removed
by the person at the other end: tell them so.

## Outside this change: MetaApi

Older MetaTrader connections went through MetaApi, a paid third party. This change does not
touch it, and disconnecting MetaTrader 5 here says nothing about it. **There is no record that
the MetaApi token was revoked or that the remaining MetaApi account was deleted. Treat both as
still active.** The steps are in the MetaApi removal pull request (#40).

## Evidence

| What                                                                                                       | Where                                                                                                         |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Transaction, fence, privileges, rollback                                                                   | `tests/sql/connection_disconnect.sql`, `connection_disconnect_rollback_parity.sql`, `function_privileges.sql` |
| Real functions and database: parked writes, races, outages, retries, account deletion, cross-user, cTrader | `tests/db/connection-disconnect.local.test.ts`                                                                |
| Real browser, functions and connector commands                                                             | `scripts/e2e/mt5-disconnect.mjs`                                                                              |
| Reported results and screens                                                                               | `tests/actions/disconnect-result.test.ts`, `tests/components/disconnect.test.tsx`                             |
| `unpair`                                                                                                   | `connector/tests/test_unpair.py`                                                                              |
