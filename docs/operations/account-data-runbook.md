# Runbook: account export and deletion

Needs migrations 0029 and 0031, the `account-data` function and `VITE_ACCOUNT_DATA_UI_ENABLED=true`.

**Do not deploy the function yet.** It needs the owner's approval of the retention rules (D8, D10) in
`spr-09-owner-decisions.md`. It no longer contains the MetaApi client.

## What happens

- **Export** runs in the person's browser under their own permissions. Any failed read stops it, so
  a file is complete or does not exist. Its `manifest.json` lists counts, checksums and exclusions.
- **Deletion** runs in the function: stop and ask if there is an old MetaTrader row (see below), delete files,
  close the connections, delete the login (every table follows), delete files again, then count what is left. Only zero is
  `completed`.

## When it does not finish

| Receipt                                | Meaning                                             | Do                                                                                                     |
| -------------------------------------- | --------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `blocked`, `remote_cleanup_failed`     | Nothing was deleted; there is an old MetaTrader row | Trying again gives the same answer. The person can go on, and should change their MetaTrader password. |
| `blocked`, `storage_failed`            | The login still exists; some files may be gone      | Check Storage, then try again                                                                          |
| `incomplete`, `auth_delete_failed`     | Files are gone, the login is not                    | Try again. Repeating is safe.                                                                          |
| `incomplete`, `residual_found`         | The login is gone, something is left                | `residual` names the tables. Remove those rows, then record it.                                        |
| `started`, more than a few minutes old | The function stopped midway                         | Try again                                                                                              |

An old MetaTrader row means the retired bridge may still hold a copy of the login. The client that could
delete it was removed (F-3), so the owner has to delete that account at the bridge. Production had no such
rows on 23 December 2026.

A receipt has no name, email or user id. Given a user id, find it with
`subject_digest = public.account_subject_digest('<id>')`.

Disconnecting a single provider account is separate and deletes its stored credentials at once. The
app cannot revoke access at a cTrader broker or an exchange; the person must do that there. Disconnecting MetaTrader 5
stops anything new being stored at once; it cannot close the program on the computer (`connection-disconnect-runbook.md`).

Deletion closes the person's connections just before deleting the login. A computer that is sending at that moment is then refused
instead of deadlocking with the deletion. **This needs migration 0031**: do not turn deletion on without it.
