# Runbook: account export and deletion

Needs migration 0029, the `account-data` function and `VITE_ACCOUNT_DATA_UI_ENABLED=true`.

**Do not deploy the function yet.** It still imports the MetaApi client that production removed. See D3 in
`spr-09-owner-decisions.md`.

## What happens

- **Export** runs in the person's browser under their own permissions. Any failed read stops it, so
  a file is complete or does not exist. Its `manifest.json` lists counts, checksums and exclusions.
- **Deletion** runs in the function: ask the MetaTrader bridge to delete its copy, delete files,
  delete the login (every table follows), delete files again, then count what is left. Only zero is
  `completed`.

## When it does not finish

| Receipt                                | Meaning                                         | Do                                                                             |
| -------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------ |
| `blocked`, `remote_cleanup_failed`     | Nothing was deleted; the bridge did not confirm | Check the bridge, ask the person to try again. They may also go on without it. |
| `blocked`, `storage_failed`            | The login still exists; some files may be gone  | Check Storage, then try again                                                  |
| `incomplete`, `auth_delete_failed`     | Files are gone, the login is not                | Try again. Repeating is safe.                                                  |
| `incomplete`, `residual_found`         | The login is gone, something is left            | `residual` names the tables. Remove those rows, then record it.                |
| `started`, more than a few minutes old | The function stopped midway                     | Try again                                                                      |

A receipt has no name, email or user id. Given a user id, find it with
`subject_digest = public.account_subject_digest('<id>')`.

Disconnecting a single provider account is separate and deletes its stored credentials at once. The
app cannot revoke access at a cTrader broker or an exchange; the person must do that there.
