# Runbook — VIE volume alerts (FFR-070): activation, verification, rollback

> **Not part of the current release** ([`production-release.md`](production-release.md)). There is no staging project, so the staging stages below cannot be done as written. A backup is gate 1 of
> that page.

**Nothing in this runbook has been done on any hosted environment.** Each numbered stage
needs its own explicit owner approval before anyone runs it. Do the stages in order.
Staging must pass before production is proposed.

The function fails closed:

- Until `VIE_ALERTS_ENABLED=true` and every policy value is set, every request is refused.
- Only real data under a configured alert entitlement can alert.
- Synthetic data can alert only when `VIE_ALERTS_ENVIRONMENT=local`.

The UI fails closed too. It is hidden unless the app is **built** with `VITE_VIE_ALERTS_UI_ENABLED=true` (see "Merging PR #37" below).

## Merging PR #37 deploys the app to production, with the alerts UI switched off

The Vercel project builds every push to `main` as a **production deployment**. Merging PR #37 therefore ships the new code to production at once. It does **not**:

- apply migration 0026;
- deploy the `vie-alerts` function;
- set any secret, policy value or schedule.

No GitHub workflow runs on a push to `main`.

The alerts UI stays **off** in that deployment, because `VITE_VIE_ALERTS_UI_ENABLED` is not set for Vercel Production. While it is off:

- "Volume alerts" is not in the navigation (desktop or mobile);
- `/vie-alerts`, `/vie-alerts/log`, `/vie-alerts/setup` and `/vie-alerts/<id>` are the app's ordinary "Page not found" (HTTP 404 from the server);
- the app sends **no** request to any `vie_*` table or function. Every route's `beforeLoad` stops first, and the alert service refuses before calling Supabase.

**Proof:**

- `tests/vieAlerts/flag.test.ts`;
- `scripts/e2e/vie-alerts-disabled.mjs`, run in CI and against a production build with the flag absent. It uses real sign-in against a database that has the tables, and records every request.

**Preview and Production are separate.** Vercel keeps a separate set of variables for each environment, and this flag must be decided for each one on its own:

| Vercel environment | Built from                               | Supabase it talks to                                   | Who sees the flag                                    |
| ------------------ | ---------------------------------------- | ------------------------------------------------------ | ---------------------------------------------------- |
| **Production**     | every push to `main`                     | the production project                                 | every production user                                |
| **Preview**        | every push to any other branch, every PR | the staging project (`VITE_SUPABASE_*` Preview values) | every preview build of every branch, not just one PR |

Today `VITE_VIE_ALERTS_UI_ENABLED` is set in **neither**, so both are off.

**The flag is build-time configuration.** Vite compiles `VITE_*` values into the JavaScript bundle when Vercel builds the deployment. As a result:

- Adding, changing or removing the variable has **no effect** on deployments that already exist. It takes effect only in the next build for that environment, which means a new push or a redeploy.
- A deployment keeps the value it was built with forever. Rolling back to an older deployment brings back that deployment's flag state.
- The value is public: it is readable in the shipped bundle. It must never hold a secret.

**Do not enable the flag in an environment until all of these are released and verified in that same environment.** This applies to Preview (staging) and Production alike:

1. migration 0026 applied to that environment's Supabase database (stage 1);
2. the `vie-alerts` Edge Function deployed there and verified (stage 2);
3. the function's required secrets set there (stage 2);
4. the evaluator schedule approved and running correctly there (stages 3–4).

Enabling it before then exposes pages that query tables or functions that do not exist. Users would see errors, and the app would send failing requests. A green CI run, a merged PR or a working local stack does **not** meet these conditions. Only the released environment itself does.

**Enabling the UI** is therefore the last step of a release, never the first:

1. Confirm the four prerequisites above for that environment, and record the evidence.
2. As a separate, explicitly approved change, set `VITE_VIE_ALERTS_UI_ENABLED=true` for **that Vercel environment only**. Use Preview for staging, Production for production; never "All environments". Only the exact value `true` works; anything else leaves the UI off.
3. Redeploy that environment (see build-time above).
4. Check that "Volume alerts" appears and the pages load without errors or failing `vie_*` requests.

To hide the UI again: remove the variable from that environment and redeploy. Existing deployments keep the UI until they are replaced.

**The flag is not an access control.** It is public build configuration. What a signed-in user can read or write is decided by RLS and by the service_role-only functions, whether the flag is on or off.

## 0. Preconditions (owner decisions, not engineering)

| Decision                                         | Setting                         | Why it is not defaulted                              |
| ------------------------------------------------ | ------------------------------- | ---------------------------------------------------- |
| Minimum eligible baseline windows                | `VIE_ALERTS_MIN_SAMPLES`        | VIE spec: unresolved pre-production decision         |
| Slot policy (`all_windows` or `same_slot`)       | `VIE_ALERTS_SLOT_POLICY`        | Same                                                 |
| Freshness limit in seconds                       | `VIE_ALERTS_MAX_LAG_SECONDS`    | Same                                                 |
| Provider and entitlement approved for **alerts** | `VIE_ALERTS_ALERT_ENTITLEMENTS` | AC-VIE-10: written rights before customer activation |
| Ingestion into `vie_observations`                | separate work item              | No approved provider exists today                    |

If any of these is missing, stop: there is nothing to activate.

## 1. Apply migration 0026 (staging first)

1. Check whether 0025 (PR #34) is present. 0026 does not depend on it. Either order works.
   - **Confirm 0026 has never been applied to this project.** PR #37 corrected 0026 in place before release. That is only safe while no hosted database holds an earlier version. Check: `select version from supabase_migrations.schema_migrations where version = '0026';` returns no row, and `select to_regclass('public.vie_alert_events');` returns null.
   - If either check finds 0026, **stop**. The corrections must then ship as a new migration, not by re-applying 0026.
   - Evidence for the two projects visible on 2026-12-22 is in `docs/vie/ffr-070-alerts.md` §Hosted migration evidence.
2. Apply the migration: `supabase db push` against **staging**, or run `0026_vie_alerts.sql` in the SQL editor as `postgres`.
3. Verify:
   - `select count(*) from pg_tables where schemaname='public' and tablename like 'vie\_%';` returns 9 (including `vie_alert_run_lease`).
   - The advisors show no new RLS or security warnings.
   - `select has_function_privilege('authenticated','public.vie_alert_apply(uuid,uuid,integer,text,timestamptz,text,text,jsonb)','execute');` returns false.
   - `select has_function_privilege('authenticated','public.vie_alert_acquire_lease(uuid,integer)','execute');` returns false.
   - `select count(*) from public.vie_alert_run_lease;` returns 0 (as `postgres`).

## 2. Deploy the function (staging)

1. `supabase functions deploy vie-alerts --project-ref <staging-ref>`. Keep `verify_jwt` at the default (true). The scheduler sends the project's anon key as its bearer token.
2. Set these secrets. Never paste secret values into chat, tickets or logs.
   - `VIE_ALERTS_RUN_SECRET`: a new random value of at least 32 bytes. Store it only in the secret store.
   - `VIE_ALERTS_ENVIRONMENT=staging`
   - `VIE_ALERTS_MIN_SAMPLES`, `VIE_ALERTS_SLOT_POLICY`, `VIE_ALERTS_MAX_LAG_SECONDS`: the approved values from step 0.
   - `VIE_ALERTS_ALERT_ENTITLEMENTS`: the approved entitlement id(s).
   - Leave `VIE_ALERTS_ENABLED` unset for now.
3. Probe the deployed function:
   - A POST with no secret returns 401 `unauthorized`.
   - A POST with the secret returns 503 `disabled`.

## 3. Verify on staging (before any schedule)

1. Set `VIE_ALERTS_ENABLED=true`.
2. Invoke once by hand: POST `{"action":"tick"}` with the secret header. Expect:
   - 200;
   - `evaluation.status` is `succeeded`;
   - a new `vie_alert_runs` row;
   - `vie_alert_run_lease` holds that run id, with `expires_at` already in the past (released at the end of the run).
   - Invoke twice at the same moment: one run is `succeeded`, the other `refused` with `stats.lease_held = 1`.
3. As a **staging test user**:
   - create a watchlist and a rule;
   - confirm the rule's evaluations appear in the evaluation log.
4. Confirm suppression is honest:
   - With no ingestion running, the log shows `suppressed_missing` or `suppressed_stale`, never an alert.
   - Observations under a non-alert entitlement show `suppressed_unlicensed`.
5. Confirm RLS with a second staging user: they see none of the first user's rows.
6. Record evidence (screens, run ids, counts) on the release ticket. Staging acceptance needs real ingested data under an approved entitlement. Synthetic data does not count.

## 4. Schedule (staging, then production; each approved separately)

`pg_cron` and `pg_net` are **not installed** in production today. Installing them is itself a change that needs approval. With approval:

```sql
-- once: create extension if not exists pg_cron; create extension if not exists pg_net;
select cron.schedule(
  'vie-alerts-tick',
  '* * * * *',  -- every minute; evaluates the latest closed window of each rule's timeframe
  $$
  select net.http_post(
    url     := 'https://<project-ref>.supabase.co/functions/v1/vie-alerts',
    headers := jsonb_build_object(
      'content-type', 'application/json',
      'authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets where name = 'vie_alerts_anon_key'),
      'x-vie-alerts-secret',      (select decrypted_secret from vault.decrypted_secrets where name = 'vie_alerts_run_secret')
    ),
    body    := '{"action":"tick"}'::jsonb
  );
  $$
);
select cron.schedule('vie-alerts-purge', '17 3 * * *', $$ /* same call with {"action":"purge"} */ $$);
```

Store both secrets in Vault first, using the same values as the function secrets. Never write a secret literally into the schedule.

After scheduling, verify:

- the `vie_alert_runs` rows are about one minute apart;
- `status` is `succeeded`;
- no `errors`.

## 5. Production

Repeat stages 1–4 against production. Each stage needs its own approval. Use:

- `VIE_ALERTS_ENVIRONMENT=production`;
- a **different** `VIE_ALERTS_RUN_SECRET` from staging.

Do not create test alert records in production.

Last, and separately approved: turn on the production UI with `VITE_VIE_ALERTS_UI_ENABLED=true` on Vercel **Production** only, then redeploy. Do this only once 0026, the function, its secrets and the schedule are released and verified in production (see "Do not enable the flag" above). Staging/Preview being ready is not enough.

## Monitoring

```sql
select started_at, status, stats, errors from public.vie_alert_runs order by started_at desc limit 20;
select status, count(*) from public.vie_alert_deliveries group by 1;
select outcome, count(*) from public.vie_alert_evaluations where evaluated_at > now() - interval '1 hour' group by 1;
```

Alarms to watch for:

- no run in 5 minutes;
- `status in ('failed','partial')`;
- `stats->>'lease_lost'` present: a run lost its lease mid-way (it stalled past 120 s). It stopped cleanly, and the next run continues. Repeated: the run is too slow for its lease;
- `status = 'refused'` on several consecutive runs: another run is holding the lease, so look for a stuck or slow run. A crashed run's lease expires by itself within 120 s;
- any delivery `failed`;
- a sudden rise in `suppressed_unlicensed` (an entitlement problem);
- `stats->>'windows_beyond_horizon'` above 0: runs were missed for longer than the recovery horizon (12 windows), so those windows were not evaluated;
- `stats->>'windows_recovered'` above 0 on many consecutive runs: the schedule is falling behind.

### Missed runs

After an outage, the next run recovers at most 12 missed windows per rule and market, oldest first:

- each is judged on the data received by its own deadline;
- older windows are counted, never scanned;
- alerts raised from recovered windows that have since closed stay in history and are not pushed to the inbox.

**One evaluator at a time is enforced by the database.** Every run takes the single row in `vie_alert_run_lease` (120 s, renewed before each rule and market):

- A run that cannot take it writes nothing and is logged as `refused`.
- `vie_alert_apply` and the expiry sweep write only for the current holder. They hold a share lock on the lease row while they write, so the lease cannot change hands mid-write (fencing).
- A run that loses its lease stops at its next write, with every earlier write complete.

So a manual run during catch-up is safe: it is refused, or it finds nothing left to do. Without the lease, a slow catch-up run and a later run could split one sustained burst into two alerts. A mutation check with the lease disabled reproduced that split on the local database (`docs/vie/ffr-070-alerts.md` §Release-readiness audit). With the lease, `tests/db/vie-alerts-hardening.local.test.ts` shows the later run refused and one alert.

**Never delete or edit the lease row by hand while a run may be in progress.** If a run is wedged, wait 120 s for its lease to expire.

**Rule changes start fresh.** Editing an evaluated setting, or switching a rule back on, starts a new rule version. Recovery only continues a version's own history, so no windows from before the change, or from while the rule was off, are back-filled.

## Kill switch and rollback

0. **Hide the UI.** Remove `VITE_VIE_ALERTS_UI_ENABLED` from the Vercel environment and redeploy. Users then see neither the menu entry nor the pages. Data and the evaluator are untouched.
1. **Stop evaluating, keeping all data.** Unset `VIE_ALERTS_ENABLED`, or set it to anything other than `true`. Every call then returns 503.
2. **Stop the schedule.**
   ```sql
   select cron.unschedule('vie-alerts-tick');
   select cron.unschedule('vie-alerts-purge');
   ```
3. **Remove the feature.** This destroys all watchlists, rules and alert history.
   - First stop the schedule (step 2).
   - Then run `supabase/rollback/0026_rollback.sql` in one transaction.
   - This needs a separate owner decision and an export first, if users' data must be kept.
4. **Undeploy the function.** `supabase functions delete vie-alerts`.
