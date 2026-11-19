# Staging-first migrations

How a migration in `supabase/migrations/` reaches production: staging first, verified, then
production with a backup check. Repeat it for every migration, in order.

## Where each project stands

| Project    | Ref                    | Migrations applied                                         |
| ---------- | ---------------------- | ---------------------------------------------------------- |
| Staging    | `zmcuxkxtlnxqyigsxhdk` | `0001`–`0019`                                              |
| Production | `mviixxdgkwjbkqnsozkr` | `0001`–`0015`. `0016`–`0019` have **not** been applied yet |

Update this table in the same PR that applies a migration to a project.

**CLI version.** These commands were checked against `supabase --help` for **Supabase CLI
3.2.0**. Run `supabase --version` first; if it is not 3.x, stop and re-check the flags
below against that version's `--help` rather than guessing. With Supabase CLI v3, read hosted migration state using `supabase migration list --remote`; `--linked` is deprecated. CLI v3 database commands target the local stack by default, so every hosted database operation below names `--remote` explicitly. The CLI prints the resolved target; confirm it is the intended project before proceeding.

## The guard: name the project on every hosted command

CLI v3 accepts `--remote=<ref>` as well as a bare `--remote` (which means "the linked
project"). **Prefer `--remote=<ref>`**: the target is then in the command itself, not in
whatever `supabase link` was last run, and a command copied from the staging section cannot
land on production by accident. The examples below use it. Still check the linked ref,
because some commands read it:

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

- **Never `supabase db reset --remote`** on a project with data in it. It drops the
  database and replays the migrations: every trader's strategies, journal and
  connections are gone, and there is no undo. Do not assume an unqualified v3 database
  command targets the hosted project; v3 defaults to the local stack unless `--remote`
  is specified.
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

supabase --version                                      # must be 3.x (written against 3.2.0)
supabase migration list --remote=zmcuxkxtlnxqyigsxhdk   # compare local files with hosted history
supabase db push --dry-run --remote=zmcuxkxtlnxqyigsxhdk  # inspect exact remote changes/target
# Verify the printed target is Staging and the dry run lists ONLY the intended versions,
# by number (e.g. "0020"). Anything else: stop.
supabase db push --remote=zmcuxkxtlnxqyigsxhdk          # interactive confirmation; never --yes here
supabase migration list --remote=zmcuxkxtlnxqyigsxhdk   # verify hosted ledger parity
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

`rls`, `rls_core`, `parent_ownership` and `function_privileges` are the policy/privilege
suites in this loop; `advisor_hardening` covers `0018` and `fk_indexes` covers `0019`. Most write seed rows
(and `advisor_hardening` DDL) before rolling back, which is why they are Staging-only.

**Storage is never written by SQL.** Supabase manages the Storage schema through the
Storage API ([schema design](https://supabase.com/docs/guides/storage/schema/design)):
uploads, moves, copies and deletes go through the API. The two suites that used to insert,
update or delete `storage.objects` directly were corrected on the QA branch (PR #12):

- `tests/sql/rls_core.sql` no longer seeds or deletes Storage objects. It reads the
  journal-images policies from the catalogue instead: all four scoped to the caller's
  `<uid>/` folder, for `authenticated` only, none for anon or public.
- `tests/sql/staging_two_tenant_probe.sql` (below) writes no Storage table at all.

Object behaviour (upload, download, signed URL, overwrite, move, delete across tenants) is
tested only over HTTP, by `tests/integration/storage-ownership.test.ts` and the browser
harness. `tests/sql/parent_ownership_migration.sql` is not in the loop: it runs `0016`
itself and is meant for a database still at `0015` (local PostgreSQL or a Staging branch).

**Two-tenant database probe.** `tests/sql/staging_two_tenant_probe.sql` is one statement.
It creates two users (Alice, Bob) and their rows, then acts as `anon`, `authenticated`
(with each user's JWT claims) and `service_role` the way PostgREST does. It ends with a
deliberate error, so everything it created is rolled back, and reports by category:

```
QA_PROBE_RESULT pass=N fail=M | owner=a/b denied=c/d isolation=e/f service=g/h cascade=i/j catalog=k/l | …
```

- **owner:** the owner's own create, read, update and delete work. These are positive
  cases, kept separate so a table that refuses everything cannot pass as "isolated".
- **denied:** operations that must be refused with 42501: every `broker_credentials`
  operation for anon and authenticated, and the credential tables no API role may read.
- **isolation:** another user's rows are invisible and unchangeable; inserting as, or
  reassigning to, another user is refused; anon sees no user data.
- **service:** `service_role` can INSERT, SELECT, UPDATE and DELETE `broker_credentials`.
- **cascade:** an owner's connection delete removes their credential, and only theirs.
- **catalog:** read-only Storage checks: the bucket is private, the policies are
  owner-folder scoped, no anon or public policy exists, and RLS is on.

Expected: `fail=0`. Evidence so far:

- **Local PostgreSQL 17.11 + shims, 0001–0019:** 68/68 (owner 9/9, denied 13/13,
  isolation 35/35, service 4/4, cascade 3/3, catalog 4/4), with 0 rows left behind.
- **Broken on purpose** (authenticated granted SELECT/UPDATE on credentials, a permissive
  strategies policy, an anon storage policy, one storage policy dropped): it reported
  exactly those 6 failures.
- **`rls_core.sql` on the same database:** exit 0, and it fails when a storage policy is
  dropped.
- **Hosted staging:** see the PR for the run of this exact file. An earlier 55/55 hosted
  run used a different, hand-edited copy and is not evidence for this file.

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

**Owner-operated run:** see [phase0-staging-acceptance.md](./phase0-staging-acceptance.md)
and `scripts/qa/run-staging-acceptance.sh`, which run the probe, the Storage suite and the
browser harness from an authenticated workstation, with fixture reconciliation.

The two harnesses below, against staging and a Preview deployment built against staging.
Both must exit `0`. A `warn` in the browser report is read and recorded, not ignored.

### 6. Production

Only after 1–5 are green, and in the same order:

1. **Backup check.** Dashboard, Database, Backups: confirm a backup (or PITR window) newer
   than today exists. If none does, stop. On a plan without PITR, take a logical dump
   first: `supabase db dump -f prod-$(date +%F)-schema.sql --remote=mviixxdgkwjbkqnsozkr` (schema) and
   `supabase db dump --data-only -f prod-$(date +%F)-data.sql --remote=mviixxdgkwjbkqnsozkr` (data), stored
   outside the repository. Confirm the printed target is Production before accepting the
   connection or any network-ban prompt.
2. `supabase link --project-ref mviixxdgkwjbkqnsozkr`, and check the ref file.
3. Run the migration's precheck from `supabase/checks/` read-only, as in step 3.
4. `supabase migration list --remote=mviixxdgkwjbkqnsozkr`, then `supabase db push --dry-run --remote=mviixxdgkwjbkqnsozkr`. Confirm
   the printed target is Production and inspect the entire dry-run output. Production is
   at `0015`, so the next push lists `0016` onward: stop if anything differs from the
   migrations already proven on Staging.
5. `supabase db push --remote=mviixxdgkwjbkqnsozkr` only after the product owner explicitly approves the exact
   Production migration set and backup state; it prompts for hosted-mutation confirmation.
   Do not add `--yes` to this Production workflow or run it unattended. Then run
   `supabase migration list --remote=mviixxdgkwjbkqnsozkr` for parity.
6. Verify read-only: the `supabase/checks/*` loop from step 3 and `tests/sql/fk_indexes.sql`
   (catalog reads and `EXPLAIN` only) against `$PROD_DATABASE_URL`, in a read-only session.
   Do **not** run the seeding suites from step 2 on production; `advisor_hardening.sql`
   says so explicitly. Their evidence comes from staging.
7. Re-link Staging afterwards (`supabase link --project-ref zmcuxkxtlnxqyigsxhdk`), then
   run `supabase migration list --remote=zmcuxkxtlnxqyigsxhdk` and confirm the printed target and Staging ledger
   before the next hosted database command. `link` still uses `--project-ref`; it is not a
   database command and does not take `--remote`.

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
export PREVIEW_URL='https://fortaflow-ai-trader-<hash>-flux-build.vercel.app'  # a Preview, never an alias
export QA_EXPECTED_BRANCH=ccr-3406d4c6-7ca5we-qa-harness   # the branch it must be built from (never main)
export QA_EXPECTED_SHA=<full 40-char sha>                  # exact commit (abbreviations refused)
export STAGING_SUPABASE_URL=... STAGING_SUPABASE_ANON_KEY=... STAGING_SERVICE_ROLE_KEY=...
export QA_STORAGE_STATE=~/vercel-preview-state.json   # or VERCEL_BYPASS_COOKIE='_vercel_jwt=...'
export QA_OUT_DIR=./.scratch/qa-$(date +%s)
node scripts/qa/two-tenant-browser-qa.mjs           # --help lists every variable
```

- **Deployment preflight.** Before Playwright loads or any Supabase client exists, the
  harness reads the deployment from Vercel with your own CLI login
  (`vercel api /v13/deployments/<host>?withGitRepoInfo=true --scope flux-build`). It
  refuses (exit 2) unless the deployment is:
  - READY;
  - target Preview (not production, and not any other environment);
  - project `fortaflow-ai-trader` on team `flux-build`;
  - built from repository `Flux-web3/fortaflow-ai-trader`;
  - built from `QA_EXPECTED_BRANCH`, which must not be main;
  - built from `QA_EXPECTED_SHA`.

  Missing or conflicting metadata also refuses. The browser then uses the deployment's own
  unique URL, so an alias that moves cannot redirect the run. The three production hosts
  (`fortaflow-ai-trader.vercel.app`, `fortaflow-ai-trader-flux-build.vercel.app`,
  `fortaflow-ai-trader-git-main-flux-build.vercel.app`) and any host that is not a
  `fortaflow-ai-trader-*-flux-build.vercel.app` deployment are refused before Vercel is
  even asked. `tests/integration/vercel-preflight.test.ts` covers each of these, including
  running the harness against a fake `vercel` and a fake Supabase, to show that a refusal
  starts no browser and opens no Supabase connection.

- **Local build mode.** `QA_LOCAL_APP=1` with `PREVIEW_URL=http://localhost:…` runs the
  same checks against a local build of the checkout, wired to staging. Its report says it
  is a local build at a given commit: evidence about that code and the staging backend,
  never about a Vercel deployment.
- **Backend check.** The run fails if the app never sent a request to the staging
  project; a build wired to another project cannot pass.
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
