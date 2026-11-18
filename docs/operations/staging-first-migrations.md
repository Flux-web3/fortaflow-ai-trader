# Staging-first migrations

How a migration in `supabase/migrations/` reaches production: staging first, verified, then
production with a backup check. Repeat it for every migration, in order.

## Where each project stands

| Project    | Ref                    | Migrations applied                                         |
| ---------- | ---------------------- | ---------------------------------------------------------- |
| Staging    | `zmcuxkxtlnxqyigsxhdk` | `0001`–`0019`                                              |
| Production | `mviixxdgkwjbkqnsozkr` | `0001`–`0015`. `0016`–`0019` have **not** been applied yet |

Update this table in the same PR that applies a migration to a project. Read it back with
`supabase migration list --linked` rather than trusting it.

## The guard: know which project you are linked to

Every step below acts on whichever project the CLI is linked to. Check that first, every
time:

```sh
cat supabase/.temp/project-ref        # the linked ref
```

Then refuse to go on if it is not the project you mean. The QA tools in this repository
build that refusal in: `scripts/qa/lib/staging-guard.mjs` is an allow-list. It stops
before any network call unless the Supabase URL is the staging project
(`zmcuxkxtlnxqyigsxhdk.supabase.co`) or a local address, and when any key was issued for
another project or the app URL is a production alias. A one-line equivalent for your
shell:

```sh
[ "$(cat supabase/.temp/project-ref)" = "zmcuxkxtlnxqyigsxhdk" ] || { echo "not staging"; exit 1; }
```

## Never do these

- **Never `supabase db reset --linked`** on a project with data in it. It drops the
  database and replays the migrations: every trader's strategies, journal and
  connections are gone, and there is no undo.
- **Never `supabase db push --include-all` without reviewing the list first.** It applies
  every local migration the remote has not recorded, including ones that are out of order
  or were never meant for that project. Run the dry run, read the list, then decide.
- Do not use the Supabase MCP server for destructive or DDL SQL. In this client its
  destructive-SQL confirmation prompt times out before it can be answered, so the
  statement is either refused or left in an unknown state. Use the CLI (`db push`) or
  `psql` instead, where the outcome and exit code are visible.

## Promotion path

`$STAGING_DATABASE_URL` and `$PROD_DATABASE_URL` are session-pooler connection strings from
the dashboard (Project Settings, Database). Keep them in your shell, never in the
repository.

### 1. Staging

```sh
supabase link --project-ref zmcuxkxtlnxqyigsxhdk
cat supabase/.temp/project-ref                          # must print the staging ref

supabase migration list --linked                        # local vs remote: must match up to
                                                        # the migration you are about to add
supabase db push --dry-run                              # lists exactly what would run
supabase db push                                        # only if the dry run lists only
                                                        # the new migration(s)
supabase migration list --linked                        # parity again
```

If the migration has a precheck in `supabase/checks/`, run it **before** `db push`, in a
read-only session (see step 3).

### 2. SQL suites against staging

Each runs in one transaction and ends in `ROLLBACK`; with `ON_ERROR_STOP=1` a failure is a
non-zero exit code. Run them from the repository root:

```sh
for suite in rls rls_core parent_ownership function_privileges advisor_hardening fk_indexes; do
  psql "$STAGING_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f "tests/sql/$suite.sql" || break
done
```

`rls`, `rls_core`, `parent_ownership` and `function_privileges` are the four policy and
privilege suites; `advisor_hardening` covers `0018` and `fk_indexes` covers `0019`. Most of
them write seed rows (and `advisor_hardening` DDL) before rolling back, which is why they
are staging-only. `tests/sql/parent_ownership_migration.sql` is not in the loop: it runs
`0016` itself and is meant for a database still at `0015` (local PostgreSQL or a staging
branch).

**Two-tenant probe.** `tests/sql/staging_two_tenant_probe.sql` is a single statement that
creates two users (Alice, Bob) and their rows and objects, then acts as `anon`,
`authenticated` (with each user's JWT claims) and `service_role` the way PostgREST and the
Storage API do. It checks:

- `broker_credentials`: every operation is refused (42501) for the API roles, and works
  for `service_role`.
- Every `user_id` table: no row of another user is visible.
- Bob can neither read, change nor delete Alice's rows, and cannot create rows in her
  name.
- The `journal-images` ownership rules: read, overwrite, move and delete across tenants,
  and anonymous access.
- An owner's connection delete cascades to the credential.

It ends with a deliberate error, `QA_PROBE_RESULT pass=N fail=M`, so everything it created
is rolled back. The expected result is `fail=0`.

It tests the database layer those services run on, not the HTTP services themselves:
`tests/integration/storage-ownership.test.ts` and the browser harness below cover those.
The probe is validated locally:

- 66/66 checks pass.
- With isolation deliberately broken, it reports 6 failures, one per leak.

### 3. Read-only checks

```sh
for check in supabase/checks/*.sql; do
  PGOPTIONS='-c default_transaction_read_only=on' \
    psql "$STAGING_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f "$check" || break
done
```

The read-only session makes "this only reads" structural: a write in a check is refused.

### 4. Advisors

Dashboard: Advisors, Security and Performance (the MCP `get_advisors` tool is read-only and
also fine). Compare with the previous run; a new finding blocks promotion until it is
explained or fixed.

### 5. Application checks against staging

The two harnesses below, against staging and a Preview deployment built against staging.
Both must exit `0`. A `warn` in the browser report is read and recorded, not ignored.

### 6. Production

Only after 1–5 are green, and in the same order:

1. **Backup check.** Dashboard, Database, Backups: confirm a backup (or PITR window) newer
   than today exists. If none does, stop. On a plan without PITR, take a logical dump
   first: `supabase db dump --linked -f prod-$(date +%F).sql` (schema) and
   `--data-only` (data), stored outside the repository.
2. `supabase link --project-ref mviixxdgkwjbkqnsozkr`, and check the ref file.
3. Run the migration's precheck from `supabase/checks/` read-only, as in step 3.
4. `supabase migration list --linked`, then `supabase db push --dry-run`. The dry run must
   list only the migrations already proven on staging. Production is at `0015`, so the
   next push lists `0016` onward: apply them one at a time if the list surprises you.
5. `supabase db push`, then `migration list` for parity.
6. Verify read-only: the `supabase/checks/*` loop from step 3 and `tests/sql/fk_indexes.sql`
   (catalog reads and `EXPLAIN` only) against `$PROD_DATABASE_URL`, in a read-only session.
   Do **not** run the seeding suites from step 2 on production; `advisor_hardening.sql`
   says so explicitly. Their evidence comes from staging.
7. Re-link staging afterwards (`supabase link --project-ref zmcuxkxtlnxqyigsxhdk`) so the
   next command does not land on production by default.

## Storage ownership test (Storage API)

`tests/integration/storage-ownership.test.ts` exercises the `journal-images` bucket
through the Storage API as two synthetic users: owner upload, download, signed URL;
MIME and 5 MB limits; and that the other user cannot read, overwrite (upsert or update),
move into or out of, or delete the owner's objects, nor write into their prefix. It
records what the API returned for each denial and confirms afterwards that nothing it
created is left.

```sh
export STAGING_SUPABASE_URL=https://zmcuxkxtlnxqyigsxhdk.supabase.co
export STAGING_SUPABASE_ANON_KEY=...        # staging publishable/anon key
export STAGING_SERVICE_ROLE_KEY=...         # STAGING service-role key only
bun test tests/integration/storage-ownership.test.ts
```

- Without the three variables it is skipped, so the default `bun test` stays offline.
  Setting only some of them is an error.
- `STAGING_SERVICE_ROLE_KEY` is the **staging** key, from your shell or a CI secret. Never
  put it in Vercel or the repository: it bypasses every RLS policy.
- Users are `qa+<runId>-alice@example.test` / `-bob@...` (undeliverable domain), created with
  `email_confirm: true`, so no email is sent. Every object key contains `qa-<runId>`, and
  cleanup deletes only those keys and those two users.

## Two-tenant browser QA (Playwright)

`scripts/qa/two-tenant-browser-qa.mjs` drives a Preview deployment as two users: sign-in,
bad password, sign-out, session restore, protected-route redirect; strategy create, new
version and history; backtest validation and a submission attempt; alert create;
`/accounts/connect` and `/accounts/oauth` search-param and error states; journal entry
and image; then, as Bob, Alice's URLs, lists, PostgREST rows and Storage object; plus
console, hydration and client-side navigation checks. It writes `report.json` and
screenshots, and exits `1` on any failure, `2` when it refuses to run.

```sh
export PREVIEW_URL=https://fortaflow-ai-trader-<hash>-forta-flow.vercel.app   # a Preview, never an alias
export STAGING_SUPABASE_URL=... STAGING_SUPABASE_ANON_KEY=... STAGING_SERVICE_ROLE_KEY=...
export QA_STORAGE_STATE=~/vercel-preview-state.json   # or VERCEL_BYPASS_COOKIE='_vercel_jwt=...'
export QA_OUT_DIR=./.scratch/qa-$(date +%s)
node scripts/qa/two-tenant-browser-qa.mjs           # --help lists every variable
```

- The Preview is SSO-protected. Export a signed-in Vercel session with Playwright
  (`npx playwright codegen --save-storage=state.json <PREVIEW_URL>`, sign in, close) and pass
  it as `QA_STORAGE_STATE`; only its cookies for the Preview host and vercel.com are used.
  Do not use a Production-alias bypass.
- Staging has email confirmation on, a link (not OTP) template and no custom SMTP, so the
  harness never relies on email. The optional sign-up/OTP check runs only with
  `QA_OTP_INBOX=<an inbox you control>`; paste the code into `QA_OTP_CODE_FILE` when asked.
- Existing users instead of synthetic ones: `QA_USER_A_EMAIL/PASSWORD`,
  `QA_USER_B_EMAIL/PASSWORD`. They are not deleted; only rows and objects tagged with the
  run id are.
- In the browser, any request to the production ref or to another Supabase project is
  aborted and fails the run.

**Harness self-test** (proves the harness, not staging):

```sh
VITE_SUPABASE_URL=http://127.0.0.1:54329 VITE_SUPABASE_ANON_KEY=selftest \
  bun run dev --port 5397 --strictPort --host 127.0.0.1 &
QA_SELF_TEST=1 PREVIEW_URL=http://127.0.0.1:5397 STAGING_SUPABASE_URL=http://127.0.0.1:54329 \
  node scripts/qa/two-tenant-browser-qa.mjs
```

Supabase is answered by `scripts/qa/lib/fake-supabase.mjs` through Playwright route
interception. Its report is labelled as a self-test and is not QA evidence.
