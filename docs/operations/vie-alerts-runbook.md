# Runbook — VIE volume alerts (FFR-070): activation, verification, rollback

**Nothing in this runbook has been done on any hosted environment.** Each numbered stage
needs its own explicit owner approval before anyone runs it. Do the stages in order.
Staging must pass before production is proposed.

The function fails closed:

- Until `VIE_ALERTS_ENABLED=true` and every policy value is set, every request is refused.
- Only real data under a configured alert entitlement can alert.
- Synthetic data can alert only when `VIE_ALERTS_ENVIRONMENT=local`.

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
2. Apply the migration: `supabase db push` against **staging**, or run `0026_vie_alerts.sql` in the SQL editor as `postgres`.
3. Verify:
   - `select count(*) from pg_tables where schemaname='public' and tablename like 'vie\_%';` returns 8.
   - The advisors show no new RLS or security warnings.
   - `select has_function_privilege('authenticated','public.vie_alert_apply(uuid,integer,text,timestamptz,text,text,jsonb)','execute');` returns false.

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
   - a new `vie_alert_runs` row.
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

## Monitoring

```sql
select started_at, status, stats, errors from public.vie_alert_runs order by started_at desc limit 20;
select status, count(*) from public.vie_alert_deliveries group by 1;
select outcome, count(*) from public.vie_alert_evaluations where evaluated_at > now() - interval '1 hour' group by 1;
```

Alarms to watch for:

- no run in 5 minutes;
- `status in ('failed','partial')`;
- any delivery `failed`;
- a sudden rise in `suppressed_unlicensed` (an entitlement problem);
- `stats->>'windows_beyond_horizon'` above 0: runs were missed for longer than the recovery horizon (12 windows), so those windows were not evaluated;
- `stats->>'windows_recovered'` above 0 on many consecutive runs: the schedule is falling behind.

### Missed runs

After an outage, the next run recovers at most 12 missed windows per rule and market, oldest first:

- each is judged on the data received by its own deadline;
- older windows are counted, never scanned;
- alerts raised from recovered windows that have since closed stay in history and are not pushed to the inbox.

Do not run two evaluators by hand while the schedule is catching up. The database keeps one evaluation per window and one open alert per rule and market, but overlapping catch-up runs can split one episode.

## Kill switch and rollback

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
