# Alerts: verified state and implementation milestone

Status: **not functional. Saved intents only.** Verified 18 Dec 2026 against the source,
`main` = `e86b97f`, and production (read-only aggregates).

## What exists

| Component                  | Exists? | Evidence                                                                                                                                                                                                                                                                  |
| -------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Storage                    | Yes     | `alerts` table (0001): name, instrument, timeframe, status (default `active`), `natural_language`, `conditions` jsonb, `channels` (default `{in-app}`), `last_checked_at`, `triggered_at`. RLS is owner-only.                                                             |
| Create, list and detail UI | Yes     | `src/routes/alerts.{index,new,$alertId}.tsx`. The copy already says "saved but not yet monitored" and "no notification will be sent".                                                                                                                                     |
| Condition parsing          | No      | `extract` splits text into labels. It is not a parser, and nothing is machine-evaluable.                                                                                                                                                                                  |
| Evaluator                  | **No**  | No function evaluates alerts. `supabase/functions` contains broker, chart-vision, coach, connector, integrations, market-data and strategy-interpret. None reads `alerts`.                                                                                                |
| Scheduler                  | **No**  | No cron migration in the repo. In production, `pg_cron` and `pg_net` are **not installed** and there is no `cron` schema (read-only catalog query, 18 Dec). So the integrations `run-jobs` schedule described in `supabase/README.md` is not active in production either. |
| Delivery                   | **No**  | No notification table, no email or push sender, no in-app inbox writer.                                                                                                                                                                                                   |
| Failure monitoring         | **No**  | Nothing to monitor.                                                                                                                                                                                                                                                       |
| Production usage           | 0 rows  | `alerts`: 0 rows. 0 rows have ever had `last_checked_at` or `triggered_at` set.                                                                                                                                                                                           |

Reporting rule from now on: alerts are reported as **"saved alert intents (not evaluated)"**,
never as functional alerts. The remaining wording gap:

- The `active` status default and its pill imply monitoring.
- The proposed fix is to show `active` as "Saved (not monitored)" until an evaluator exists.
  This is a UI-only change and is not done yet.

## Requirement classification (Notion)

- **FFR-023, generic live condition alerts: P2, not MVP.** AC-023.2 to AC-023.5 require:
  - the evaluated version, timestamps and reason codes;
  - idempotent dedupe and observable retry or delivery;
  - suppression on stale data;
  - informational only, never an order.
- **FFR-065 to FFR-072** (VIE scoped alerts; FFR-070 covers evidence-backed alerts) are MVP.
  They are a narrower scope: alerts derived from VIE or strategy signals, not free text.

**A product decision is needed**, because the order of the milestone depends on it:

- **(a)** Build the FFR-070 strategy-signal alerts first (MVP). This is recommended.
- **(b)** Build generic FFR-023 alerts (P2).
- **(c)** Leave alerts as saved intents and remove "Alerts" from primary navigation until (a)
  is done.

## Milestone M-ALERT-1 (proposed for (a); about 2 sprints)

1. **Machine-evaluable conditions.** Alerts bind to a strategy version, and the conditions are
   the version's compiled entry rules, evaluated with the engine's existing `evaluateSignals`.
   No free-text parsing.
2. **Schema** (migration, local and staging first):
   - `alert_evaluations`: alert, rule version, engine version, bar time, data-as-of, result,
     reason code.
   - `alert_events`: a dedupe key `(alert_id, bar_close_time)`, unique.
   - `notifications`: in-app, plus delivery attempts, status and last error.
3. **Evaluator:**
   - An Edge Function `alerts-evaluate`, service role, batched by instrument and timeframe.
   - Reads closed bars only, from the licensed or market-data store.
   - Skips and records `stale_data` when the latest bar is older than 2× the timeframe.
4. **Scheduler:**
   - Supabase `pg_cron` plus `pg_net` (enabling them in production is a production change that needs approval) calls the evaluator every minute for M1–M15, and at bar
     close for higher timeframes.
   - Every run is logged.
5. **Delivery:**
   - In-app first, since the table already exists.
   - Email or push only behind a separate approval, because each is a paid service.
   - Retries with backoff. Attempts are visible.
6. **Monitoring:**
   - A run-health view: last successful run, lag, error rate and stale-data suppressions.
   - An alert to the operator when the lag exceeds 3 intervals.
7. **Safety:** an R-64-style test asserts that the evaluator has no order or execution
   imports. The output is informational only.
8. **Tests:**
   - unit tests for evaluation and dedupe;
   - SQL tests for RLS on the new tables;
   - an E2E test that a seeded bar triggers exactly one in-app notification, and that a re-run
     produces none.

Cost: `pg_cron` and `pg_net` are included in Supabase. In-app delivery has no vendor cost.
Market-data freshness depends on the licensed-data decision (roadmap item 4).
