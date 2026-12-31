# Backup gate

Takes one complete backup of the production database, proves on your own computer that it restores
and works, and only then keeps it, encrypted. It only reads production. When to run it, and what
else the release needs, is in `docs/operations/production-release.md` (gate 1).

It accepts production at 0024 and at every step of that release, armed or not. Anything else in the
ledger, 0026 and 0027 included, stops it.

## Before you start

- A computer you trust, with an encrypted disk: customer data is on it while this runs.
- macOS, Linux, or Windows with WSL. Docker running on that same computer, Node.js, openssl, curl, git.
- The database password. If nobody has it, stop and ask the owner: resetting it is a change to
  production.

## Run it

```bash
./backup-gate.sh --preflight    # only looks: right project, connection, permissions, objects. Keeps nothing
./backup-gate.sh --production
./backup-gate.sh --rehearse     # optional: test data only; needs the repository's local stack
```

**Preflight** answers with one line for each check. `STOP` means that a backup now would be wrong or incomplete.
`NOTYET` concerns a later gate. `NOTE` tells you something, for example how many uploaded files there are.
It needs Docker too, and production's password, and reads only.

Without the repository, make a folder with `scripts/ops/release/package.sh <new folder>` and compare its
`SHA256SUMS` before use. **`fortaflow-backup-gate.zip` and `fortaflow-backup-gate-v2.zip` are out of date: delete them.**

Paste the **Session pooler** connection string from the Supabase dashboard (Connect) without the
password. Type the password and a new passphrase at the hidden prompts. It takes a few minutes.

You get a folder in `~/fortaflow-backups` (set `BACKUP_DIR` to change it; a Git repository is refused)
with the encrypted file and `evidence.txt`, which has counts and results only. Copy the encrypted file
off that computer and keep the passphrase somewhere else. Without the passphrase it cannot be opened.
If any check fails there is no file, only the evidence.

## What is in the backup

The whole database at one instant: every schema, including `auth`, `storage`, `vault` and any that no
migration made; rows, tables, indexes, constraints, functions, triggers, policies, row-level
security, grants, default grants, extensions and publications. `ensure_rls`, `on_auth_user_created` and the four
Storage policies are each looked for by name. Role definitions are included, without their passwords.

**That includes `auth`, with every login and password hash, and `backup_20261213`, an old copy of five people's profiles
and strategies, while it exists.** Only the two named custodians may open the file; keep the passphrase apart from it, and log every use
(`docs/operations/backup-restore-runbook.md`). Proposed, not legally approved: delete it within 30 days.

## What is not

| Not in the backup                        | What to do                                                          |
| ---------------------------------------- | ------------------------------------------------------------------- |
| Uploaded files (Storage objects)         | Only their index is in it. The script stops if there are any        |
| Auth and email settings                  | Set again by hand from the dashboard                                |
| Edge Functions                           | Deploy again from the repository                                    |
| Edge Function secrets, API keys          | Set again by hand, or issue new ones                                |
| Database role passwords                  | Supabase manages these; the database password is reset by the owner |
| The key Supabase encrypts Vault with     | Vault entries would be unreadable elsewhere. There are none today   |
| Vercel project, domains and its settings | Set again by hand                                                   |

One thing is in the backup but not compared: permissions on Supabase's own schemas `graphql` and
`graphql_public`. The exception applies only while they hold no tables; otherwise the script stops.

## If it is interrupted

Ctrl-C, a closed window or a failed check removes the local copy and every unencrypted file. A power
cut or a killed process cannot be caught: then remove the Docker containers and volumes whose names
end in `fortaflow-restore`, and the folders named `fortaflow-gate.*` in your temporary folder and in
`~/fortaflow-backups`.

## Open the file

```bash
openssl enc -d -aes-256-cbc -pbkdf2 -iter 600000 -md sha256 -in fortaflow-<time>.tar.enc -out backup.tar
```

It asks for the passphrase. Inside are `fortaflow.dump` (for `pg_restore`), `roles.sql` and
`fingerprint.txt`. The file has no built-in tamper check, so first compare its SHA-256 with
`evidence.txt`. Restore only into a new, empty project, never over production. **First remove the
automatic grants on `public`**, as section 7 of the script does: otherwise database functions are open
to more people than in production.

**A backup brings back everyone deleted since it was made.** Before anybody uses a restored database, repeat the deletions:
"After a restore" in `docs/operations/account-data-runbook.md`.
