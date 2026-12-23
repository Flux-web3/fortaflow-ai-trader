# Runbook: health signals

Needs migration 0028. Nothing runs this on a schedule or sends an alert: the owner has to name who
receives them and where. Until then, run it by hand as the service role:

```sql
select * from public.ops_health_snapshot() order by status, signal;
select * from public.ops_backtest_outcomes(now() - interval '7 days', now());
```

`action` needs work now. `ok` is fine. `no_threshold` means it was measured but nobody has approved
a limit: it is **not** a pass. To approve one, add a row to `ops_thresholds` with who approved it.

The results hold counts and ages only. Function logs hold one JSON line per request: `fn`,
`outcome`, `reason`, `requestId`, `ms`. Never paste a customer's rows into a ticket.

Severity: **SEV-1** data exposed or lost, **SEV-2** a core journey is down, **SEV-3** degraded,
**SEV-4** cosmetic. For SEV-1 and SEV-2, stop the harm first (turn the switch off or roll the
deployment back), then look for the cause.

## sync-jobs

`sync_lease_expired`: a worker stopped mid-job. The next claim takes it over and re-reads the same
window, so repeating is safe. If it stays, look for `integrations` errors by `requestId`.
`sync_queue_backlog`: jobs are waiting. Check that the scheduler is calling the function.

## provider-connections

`provider_connection_error`, `broker_connection_error`: the person usually has to reconnect. Many
at once for one provider means the provider is down; wait, and do not retry in a loop.
`provider_account_stale`: no recent sync. Check `sync-jobs` first.

## tenant-isolation

`public_table_without_rls`: **SEV-1.** Enable row level security on the table now. Then find out who
could read it and since when, and confirm the `ensure_rls` event trigger still exists.

## backtest-failures

Group by `reason_code`. `provider_*` is the price source; `window_too_large` and `engine_rejected`
are refusals, not faults; `save_failed` is ours and needs a look at the database. An attempt that
stays open usually means the tab was closed. `backtest_unfinished` runs are incomplete and are not
shown as results; leave them.

## vie-alerts

See `vie-alerts-runbook.md`.
