# Phase 0 hosted staging acceptance — owner-operated runbook

The three hosted acceptance steps need network access to staging and Vercel, the
staging keys, and a signed-in Vercel session. The development sandbox has none of these,
so they run from the owner's workstation:

1. The two-tenant **database** probe.
2. The **Storage HTTP** ownership suite.
3. The two-tenant **browser** harness.

`scripts/qa/run-staging-acceptance.sh` runs all three with preflight checks and a fixture
reconciliation. Nothing in it touches production, Auth, SMTP, Vercel protection or any
setting.

## 1. What you need

| Item         | Requirement                                                                    | Check                                                                                                |
| ------------ | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------- |
| Checkout     | branch `ccr-3406d4c6-7ca5we-qa-harness`, clean, equal to `origin`              | the script refuses otherwise                                                                         |
| Commit       | the branch head; the script passes it as `QA_EXPECTED_SHA` (all 40 characters) | `git rev-parse HEAD`                                                                                 |
| Bun          | 1.4.x (CI uses 1.4.4)                                                          | `bun --version`                                                                                      |
| Node         | 20 or newer                                                                    | `node --version`                                                                                     |
| psql         | any client 14 or newer                                                         | `psql --version`                                                                                     |
| Supabase CLI | 3.x; this runbook was checked against **3.2.0**. Optional for these steps      | `supabase --version`                                                                                 |
| Vercel CLI   | logged in, with access to team `flux-build`                                    | `vercel whoami`; `vercel api /v9/projects/prj_xD3yBw5mq2MKV9rID0iHI0apGkof --scope flux-build --raw` |
| Playwright   | Chromium for the browser harness                                               | `npm i --no-save playwright && npx playwright install chromium`                                      |
| Install      | dependencies from the lockfile                                                 | `bun install --frozen-lockfile` (see note)                                                           |

**Install note.** One dependency is pinned in `bun.lock` to Lovable's private package
cache. If the install cannot reach it, clear that one URL in the checkout, install, and
restore it without committing:

```sh
sed -i.bak -E 's#"https://europe-west1-npm\.pkg\.dev/lovable-core-prod/sandbox-npm-cache/[^"]*"#""#' bun.lock
bun install --frozen-lockfile
mv bun.lock.bak bun.lock
```

CI does the same in its own checkout.

## 2. Secrets: names only, never in the repository or the chat

Create a file **outside the repository**, for example
`~/.config/fortaflow/staging-qa.env`, and protect it with `chmod 600`. The script refuses
a file inside the repository or one readable by others.

```sh
STAGING_DATABASE_URL=...          # staging session-pooler URL (Dashboard > Project Settings > Database). Must contain zmcuxkxtlnxqyigsxhdk
STAGING_SUPABASE_URL=https://zmcuxkxtlnxqyigsxhdk.supabase.co
STAGING_SUPABASE_ANON_KEY=...     # staging publishable/anon key
STAGING_SERVICE_ROLE_KEY=...      # STAGING service-role key. Never production; never in Vercel or the repository
PREVIEW_URL=https://fortaflow-ai-trader-<hash>-flux-build.vercel.app   # the Preview built from the branch head
QA_STORAGE_STATE=~/.config/fortaflow/vercel-preview-state.json         # see below
```

- **Vercel session file.** Run `npx playwright codegen --save-storage=$QA_STORAGE_STATE
<PREVIEW_URL>`, sign in to Vercel, then close the window. Keep the file `chmod 600` and
  outside the repository, and delete it after the run. The harness reads only its cookies
  for the Preview host and vercel.com, never its page storage.
- **No bypass.** Do not create or use a Vercel protection bypass, and never use the
  production alias.
- **Production.** No production URL, ref or key is accepted anywhere: every step refuses
  `mviixxdgkwjbkqnsozkr`.

## 3. Run it

```sh
git fetch origin && git checkout ccr-3406d4c6-7ca5we-qa-harness && git pull --ff-only
bun install --frozen-lockfile          # see the install note above
QA_ENV_FILE=~/.config/fortaflow/staging-qa.env scripts/qa/run-staging-acceptance.sh
```

To run one step: add `--only probe`, `--only storage` or `--only browser`.

| Step        | Command it runs                                                                                | Expected                                                                                                                                                                                                                                                                                                                                                  |
| ----------- | ---------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 preflight | checkout, SHA, tools, Vercel login and team, env names, staging-only targets                   | `REFUSING TO RUN: …` and **exit 2** on any mismatch, before anything runs                                                                                                                                                                                                                                                                                 |
| 1 baseline  | read-only counts (`default_transaction_read_only=on`)                                          | `counts-before.json`                                                                                                                                                                                                                                                                                                                                      |
| 2 probe     | `psql "$STAGING_DATABASE_URL" -X -v ON_ERROR_STOP=1 -f tests/sql/staging_two_tenant_probe.sql` | psql exits **3**, which is expected: the probe always ends with a deliberate exception, and that is its rollback. **PASS** means the line `QA_PROBE_RESULT pass=68 fail=0 \| owner=9/9 denied=13/13 isolation=35/35 service=4/4 cascade=3/3 catalog=4/4` (68 is the count on a 0001–0019 schema). Any `fail=` above 0 is a failure, and the line names it |
| 3 storage   | `bun test tests/integration/storage-ownership.test.ts`                                         | **9 pass, 0 fail, 0 skip**. A skip means the three `STAGING_*` variables were not all set                                                                                                                                                                                                                                                                 |
| 4 browser   | `node scripts/qa/two-tenant-browser-qa.mjs`                                                    | **exit 0**. Exit 2 means the Vercel deployment preflight refused; read the `REFUSING TO RUN` line. Exit 1 means a check failed; read `report.json` and the screenshots                                                                                                                                                                                    |
| 5 reconcile | read-only counts again                                                                         | `before == after; no QA fixtures remain`                                                                                                                                                                                                                                                                                                                  |

The run exits **0** only if every executed step passed. Evidence is written to
`~/fortaflow-qa/<UTC timestamp>/` (chmod 700):

- `summary.txt`;
- `counts-before.json` and `counts-after.json`;
- `probe.txt` and `storage.txt`;
- `browser/report.json` and `browser/screenshots/`.

Send `summary.txt`, `probe.txt` and `browser/report.json` for review. They contain no
secrets: tokens and keys are redacted before anything is written. Still read them before
sharing.

## 4. What it can and cannot prove

- **Probe:** the grants, RLS policies, constraints and triggers on staging, acting as
  `anon`, `authenticated` (two users) and `service_role`. It makes no Storage writes.
- **Storage suite:** the real Storage API, as two synthetic users:
  - own upload, download and signed URL;
  - the MIME and 5 MB limits;
  - cross-tenant read and list, upsert and update, move in and out, delete (the object is
    re-checked even when the API reports success), and write into the other user's
    prefix;
  - each owner can delete their own objects.

  Ownership is the `<uid>/` folder model.

- **Browser harness:** the Preview built from the exact branch head, against staging:
  - sign-in, bad password, session restore, protected routes, sign-out;
  - strategies, versions, backtest validation, alerts, account routes, and the journal
    with an image;
  - Bob trying Alice's URLs, rows and object;
  - console and hydration errors;
  - that no request reaches production or another Supabase project.

  Workflows that need Edge Functions are **not** covered, because staging has none
  deployed; the report lists them as blocked, not passed.

- **Not covered:** the optional OTP sign-up check is off unless `QA_OTP_INBOX` names an
  inbox you control. It is expected to fail until staging has custom SMTP and a
  `{{ .Token }}` template. Do not change either for this run.

## 5. If a run is interrupted

Ctrl-C makes the browser harness clean up before it exits. If a process was killed:

1. Re-run step 5 alone (read-only):
   `PGOPTIONS='-c default_transaction_read_only=on' psql "$STAGING_DATABASE_URL" -XAtc "<COUNTS_SQL from the script>"`.
2. **Probe:** it cannot leave anything behind, because it is one transaction that always
   rolls back.
3. **Storage suite or browser harness:** every fixture is tagged with its run id:
   - users `qa+<runId>-alice@example.test`;
   - objects whose key contains `qa-<runId>`;
   - rows whose name or notes contain `qa-<runId>`.

   Re-running the same tool does not remove an earlier run's fixtures, because cleanup
   only touches its own run id. Remove leftovers through the Supabase dashboard:
   - Auth > Users: the `qa+<runId>-…@example.test` users. Deleting a user cascades to
     their rows.
   - Storage > journal-images: the `<uid>/…qa-<runId>…` objects.

   Never delete anything that does not carry that run id.

4. Re-run step 5 and confirm `no QA fixtures remain`.

## 6. What each step authorises

Running the script authorises exactly:

- **Reads** of the staging catalogue and counts.
- **One rolled-back transaction** (the probe).
- **Creation and deletion** of the run's synthetic users, rows and Storage objects on
  staging.
- **Reads** of deployment metadata from Vercel, with your CLI login.

It does not authorise, and does not perform:

- any production read or write;
- any migration;
- any Auth, SMTP, Storage-bucket or Vercel setting change;
- any Edge Function deployment.
