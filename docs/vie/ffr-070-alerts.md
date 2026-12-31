# FFR-070 — Evidence-backed alerts, recurrence history and watchlists

Status vocabulary (handoff): Not started · In progress · Blocked · Implemented · Tested · Merged · Deployed.

**Overall: Implemented and Tested locally on a draft PR. It is not Merged and not Deployed. No
staging or production acceptance exists.** FFR-070 is not Done or Verified: those need
staging and production acceptance on approved, licensed data (see "What remains" below).

FFR-070 is MVP / P0 and is distinct from FFR-023 (generic live condition alerts, P2). This
build evaluates one signal only: unusual crypto quote turnover against each venue's own
seven-day average (FFR-067 primary RVOL), with cross-venue confluence. It does not touch
MAVI (FX/metals), and it adds no data source.

## What was built

| Layer                 | Files                                                                                                                                            | Notes                                                                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- |
| Migration             | `supabase/migrations/0026_vie_alerts.sql`                                                                                                        | 8 tables, 5 server functions, 2 trigger functions. Numbered 0026 so it does not collide with PR #34's 0025. Independent of 0025.        |
| Rollback              | `supabase/rollback/0026_rollback.sql`                                                                                                            | Drops only what 0026 created. Parity is proven over the whole `public` schema.                                                          |
| Evaluator core (pure) | `supabase/functions/vie-alerts/core/{types,baseline,evaluate,lifecycle,recurrence,delivery,config,run}.ts`                                       | No Deno and no supabase-js, so the same code runs in the Edge Function and in bun tests.                                                |
| Store                 | `supabase/functions/vie-alerts/repo.ts`                                                                                                          | Postgres through the 0026 functions. It never sends a `user_id` for server-written rows.                                                |
| Edge Function         | `supabase/functions/vie-alerts/{handler,index}.ts`                                                                                               | Unattended actions only: `evaluate`, `deliver`, `tick` and `purge`. Requires the shared secret `x-vie-alerts-secret`. **Not deployed.** |
| Client                | `src/lib/vieAlerts/model.ts`, `src/lib/services/vieAlertService.ts`, `src/components/vieAlerts/shared.tsx`                                       | All user-facing wording lives in one tested module.                                                                                     |
| UI                    | `src/routes/vie-alerts.index.tsx`, `vie-alerts.$alertId.tsx`, `vie-alerts.log.tsx`, `vie-alerts.setup.tsx`; nav entry "Volume alerts" (Analysis) | Alert list, evidence page, evaluation log (suppressions and their reasons), and watchlists & rules.                                     |

### Tables (0026)

| Table                                           | Who writes                       | API access                                                                            |
| ----------------------------------------------- | -------------------------------- | ------------------------------------------------------------------------------------- |
| `vie_watchlists`, `vie_alert_rules`             | The user                         | authenticated: CRUD on own rows (RLS)                                                 |
| `vie_watchlist_items`                           | The user                         | authenticated: select/insert/delete own rows. Composite FK `(watchlist_id, user_id)`. |
| `vie_alert_events`                              | Evaluator (service role)         | authenticated: SELECT own rows only                                                   |
| `vie_alert_evaluations`, `vie_alert_deliveries` | Evaluator                        | authenticated: SELECT own rows only                                                   |
| `vie_observations`                              | Trusted ingestion (service role) | none (RLS on, no policy)                                                              |
| `vie_alert_runs`                                | Evaluator                        | none                                                                                  |

### Concurrency and idempotency mechanism

1. **`vie_alert_evaluations`** is unique on `(rule_id, market_key, window_start)`. `vie_alert_apply` inserts this row first. If the insert conflicts, the call is a replay and does nothing else.
2. **`vie_alert_events`** has two constraints:
   - `dedupe_key` is UNIQUE. The key is SHA-256 of signal rule id/version, user rule, market, timeframe and episode start.
   - A partial unique index allows only one `status = 'open'` row per `(rule_id, market_key)`.

   A losing concurrent "open" is recorded as `deduplicated`.

3. **`vie_alert_deliveries`** is unique on `(event_id, channel)`:
   - The only channel allowed is `channel = 'in_app'`, enforced by a CHECK.
   - `attempts` is at most 5, also by CHECK.
   - Workers claim rows with `FOR UPDATE SKIP LOCKED` and a lease. Each attempt is counted when it is claimed.
   - A finish call for a stale attempt is ignored.
4. **Owner** is taken from the rule row inside `vie_alert_apply`. The payload cannot set it.
5. **Rule version** is set by a trigger, never by the client. It starts at 1 and increases whenever an evaluated field changes, or when a disabled rule is switched back on. An evaluation computed under an older version is refused with `rule_changed`.
6. **One evaluator at a time (run lease with fencing).** `vie_alert_run_lease` is a single row, with RLS forced, no policies, and access for service_role only.
   - A run takes it with `vie_alert_acquire_lease` (120 s). Concurrent callers serialise on the row, so exactly one wins. The run renews the lease before each rule and market, and releases it at the end.
   - A run that cannot take the lease writes nothing and is logged `refused`.
   - `vie_alert_apply(p_run_id, …)` and `vie_alert_expire_due(p_run_id)` write only while that run holds a live lease. They take a share lock on the lease row, so a takeover waits for in-flight writes to commit (fencing).
   - A run that loses its lease gets `lease_lost` and stops at once. It is logged `partial` with `stats.lease_lost`.
   - A crashed run's lease expires by itself.

### Lifecycle rules

- **Episode.** Consecutive qualifying windows for one rule and market form one episode, which produces one alert and one delivery. Each later qualifying window extends the alert and its expiry.
- **Invalidation.** A later window that is evaluated cleanly and is below threshold invalidates the alert.
- **Suppressed windows** neither extend nor invalidate an alert, because unknown data is not evidence either way.
- **Expiry.** An alert with no qualifying window before `expires_at` expires.
- **Cooldown.** After an episode closes, a new episode cannot open until the cooldown has passed. That window is recorded as `suppressed_cooldown`.
- **Suppression reasons, in severity order:** unlicensed, unsupported, invalid, missing, incomplete, stale, insufficient_baseline.
  - A market is suppressed, rather than reported as qualified or not, when the blocked venues could have changed the answer.
  - A feed that is behind by more than one window plus the freshness limit is stale, not missing.

## Acceptance-criterion matrix

"Tested" below means tested locally: unit tests, the real local Supabase stack, and browser E2E. It does not mean staging or production.

| Criterion                                                | Implementation                                                                                                                                                                                                    | Tests                                                                                                                              | Status                                                                                                   |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **FFR-070** signal/rule provenance                       | `evidence.signalRule` (id, version, statistic, lookback, slot policy, min samples, max lag, alignment), `evidence.userRule` with version, `engine.version`; columns `signal_rule_id/version`, `rule_version`      | core "records exact rule ids and versions"; db "alert carries evidence"; E2E D3                                                    | Implemented, Tested                                                                                      |
| FFR-070 current and prior windows                        | `currentWindow`, `baselineWindow`; `last_evidence` for the latest window                                                                                                                                          | core baseline suite; db evidence test                                                                                              | Implemented, Tested                                                                                      |
| FFR-070 venue-level values and units                     | Per venue: turnover as an exact decimal string, quote currency, 7-day mean, multiple, sample/expected count, exclusions by reason                                                                                 | core "evidence"; db; E2E D3                                                                                                        | Implemented, Tested                                                                                      |
| FFR-070 data health                                      | Per venue: quality, source/receive time, provider, entitlement, synthetic flag, every gate with detail                                                                                                            | core gates; E2E D3                                                                                                                 | Implemented, Tested                                                                                      |
| FFR-070 recurrence count                                 | `recurrence` snapshot at open: 7/14/30-day episode counts and previous episodes                                                                                                                                   | core recurrence; db; E2E D3                                                                                                        | Implemented, Tested                                                                                      |
| FFR-070 invalidation and expiry                          | `invalidation` text, `expires_at`, statuses `invalidated`/`expired` with `status_reason`                                                                                                                          | core lifecycle; SQL §5/6                                                                                                           | Implemented, Tested                                                                                      |
| FFR-070 deduplication key                                | `dedupe_key` (UNIQUE) and one-open index                                                                                                                                                                          | SQL §5; db concurrency (8 evaluators)                                                                                              | Implemented, Tested                                                                                      |
| FFR-070 cooldown                                         | `decideLifecycle` uses the last close, or expiry, plus the cooldown                                                                                                                                               | core cooldown tests                                                                                                                | Implemented, Tested                                                                                      |
| FFR-070 stale suppression                                | `fresh` and `current_present` gates (feed lag); `maxLagMs` from config                                                                                                                                            | core suppression table; db missing feed                                                                                            | Implemented, Tested                                                                                      |
| FFR-070 retries                                          | Idempotent apply; bounded, leased delivery retries (≤5) with backoff and last error kept                                                                                                                          | SQL §7; db 4 concurrent deliverers; handler partial-failure                                                                        | Implemented, Tested                                                                                      |
| FFR-070 per-user ownership                               | RLS, composite FKs, owner taken from the rule, read-only server tables                                                                                                                                            | SQL §1–3; db RLS via PostgREST; E2E F1                                                                                             | Implemented, Tested                                                                                      |
| AC-VIE-01 identity                                       | Instrument id is venue:product:symbol; a market is keyed by product; spot and perpetual are never merged                                                                                                          | SQL generated-column check; core "spot never reads perpetual"                                                                      | Implemented, Tested                                                                                      |
| AC-VIE-04 baseline                                       | `computeBaseline`: arithmetic mean over 7 days. Excludes the current window and incomplete, missing, stale and invalid windows. Insufficient samples suppress; the period is never widened; missing is never zero | core baseline suite (6 tests)                                                                                                      | Implemented, Tested. **Production minimum-sample, slot and freshness values: Blocked (owner decision).** |
| AC-VIE-06 explainability                                 | Every gate is recorded as passed or failed with detail; no score or probability                                                                                                                                   | core; model wording test; E2E D3/D4                                                                                                | Implemented, Tested                                                                                      |
| AC-VIE-08 alert integrity                                | As above: burst dedupe, cooldown, expiry, retries, stale, ownership                                                                                                                                               | core, SQL, db concurrency, E2E                                                                                                     | Implemented, Tested                                                                                      |
| AC-VIE-10 rights before activation                       | Fail-closed licence gate: real data alerts only under entitlement ids configured in `VIE_ALERTS_ALERT_ENTITLEMENTS`. Synthetic data alerts only when `VIE_ALERTS_ENVIRONMENT=local`                               | core licensing; handler config tests                                                                                               | Gate Implemented, Tested. **Activation Blocked: no provider is approved for alerts.**                    |
| AC-VIE-11/12/17 no execution                             | No order, broker or exchange path. The DB action whitelist has exactly 4 actions; the handler has exactly 4 actions; no network calls                                                                             | `tests/security/vie-alerts-no-order-write.test.ts` (45), `no-order-write.test.ts`, SQL unknown action, handler `place_order` → 400 | Implemented, Tested                                                                                      |
| AC-VIE-13 cross-exchange                                 | Each venue is judged against its own baseline. Confluence counts qualifying venues and never sums. Alignment is the same window start (tolerance 0, recorded in evidence)                                         | core confluence suite (6)                                                                                                          | Implemented, Tested                                                                                      |
| AC-VIE-14 recurrence and watchlist                       | Watchlist CRUD; recurrence counts distinct episodes; outcomes are a measured close-to-close change or "not recorded"                                                                                              | core recurrence; SQL; E2E B1/D3                                                                                                    | Implemented, Tested                                                                                      |
| AC-VIE-16 copy and severity                              | Disclaimer on every screen and message; severity is `threshold`/`elevated` relative to the user's own multiple                                                                                                    | model wording test; core copy test; E2E D3 "no trade controls"                                                                     | Implemented, Tested                                                                                      |
| FFB-096 AC1 add/remove watchlist instrument              | Setup page                                                                                                                                                                                                        | E2E B1/B2                                                                                                                          | Implemented, Tested (from the setup page; adding from a signal view awaits the FFB-098 scanner)          |
| FFB-096 AC2 unique episodes                              | Counts events, not evaluations or retries                                                                                                                                                                         | core recurrence dedupe; db                                                                                                         | Implemented, Tested                                                                                      |
| FFB-096 AC3 history fields                               | Event time, venues, product, timeframe, current and reference volume, multiple, price response, data quality                                                                                                      | evidence page                                                                                                                      | Implemented, Tested                                                                                      |
| FFB-096 AC4 filter recurrence by timeframe/product/venue | Recurrence is scoped to market (product) and timeframe; no venue filter control                                                                                                                                   | —                                                                                                                                  | **Partial: venue filter Not started**                                                                    |
| FFB-096 AC5 descriptive outcomes                         | No probability anywhere                                                                                                                                                                                           | wording tests                                                                                                                      | Implemented, Tested                                                                                      |
| FFB-096 AC6 RLS and trusted worker ownership             | As above                                                                                                                                                                                                          | SQL, db                                                                                                                            | Implemented, Tested                                                                                      |
| FFB-096 AC7 retention per DataRightsProfile              | `vie_alert_purge` (unlinked evaluations and runs)                                                                                                                                                                 | SQL retention                                                                                                                      | **Partial: DataRightsProfile-driven retention Blocked on approved rights**                               |
| FFB-098 AC2/3/4/5/6/7                                    | Gate detail; clue wording; severity meaning; in-app only; cooldown, dedupe, retries, expiry and quiet hours end to end; delivery failure observable (status, attempts, last_error)                                | SQL §7, core delivery, E2E                                                                                                         | Implemented, Tested                                                                                      |
| FFB-098 AC1 scanner filters                              | —                                                                                                                                                                                                                 | —                                                                                                                                  | Not started (separate scanner surface)                                                                   |

### Reconciliation with FFB-094–104

- **FFB-094/095 (baseline, episodes).** `src/lib/vie` had no baseline, confluence or episode code. They are built once, in the dependency-free evaluator core (`supabase/functions/vie-alerts/core/baseline.ts`), because Edge Functions cannot import from `src/` while the app can import that module.
  - **Canonical, not parallel:** `src/lib/vie/baseline.ts` re-exports the same functions for the app and future research. `tests/architecture/vie-baseline-canonical.test.ts` fails if a second implementation appears anywhere in `src/` or `supabase/functions/`, or if the core gains a runtime-specific import.
  - **FFB-094 gaps (not built, not invented):**
    - research profiles and the secondary median/MAD feature (AC scope);
    - non-USD quote conversion and its source/timestamp (AC6; alerts accept USDT-quoted markets only);
    - the low-liquidity filter or flag (AC7);
    - elapsed-time normalisation of incomplete windows (AC4: incomplete windows are excluded instead, consistently);
    - same-slot comparison exists as `same_slot`, but the choice is an unapproved policy decision (AC1).
  - **FFB-095 gaps:**
    - the alignment window is fixed at "same window start" (tolerance 0, recorded in the evidence), not configurable (AC2);
    - single-venue versus confirmed is expressed through the rule's minimum venue count and the "venues qualified" figure, not a separately named state (AC1).
- **FFB-096 / FFB-098 (alerts).** Delivered as shown in the matrix.
- **FFB-097 / FFB-099 (classification, listing context).** Not started. Out of scope for FFR-070.
- **FFB-100–104.** Not started; this build does not depend on them.

### Known limitations (stated, not hidden)

- **No ingestion path writes `vie_observations` yet.** It needs an approved, licensed provider (FFB-093 and the rights work). Until then no real alert can occur anywhere, and the UI says so ("not been evaluated yet").
- **Missed-window recovery is bounded.** A run evaluates, per rule and market, the windows after the newest one already evaluated, oldest first, up to 12 (the latest included).
  - **Point in time:** each recovered window is judged at its own deadline (window end plus the freshness limit), using only data received by then.
  - **Data-time lifecycle:** expiry and cooldown are decided from each window's own time, so a gap inside a sustained burst stays one episode.
  - **Beyond the horizon:** older missed windows are never scanned. They are counted as `windows_beyond_horizon` in `vie_alert_runs.stats`.
  - **New rules:** a rule never evaluated before is not back-filled.
  - **Overlapping runs:** prevented by the run lease (mechanism 6). A slow catch-up run and a later run can no longer interleave and split one episode. The later run is refused.
  - **Rule changes:** recovery continues only the current rule version's history. An edited or re-enabled rule evaluates from the latest window and is never back-filled over a time it had other settings or was switched off.
  - **Evidence flag:** `recovered` (shown as "Evaluated late") marks every window judged at its deadline instead of at run time. That includes the latest window when the run itself is late.
- **Per-user caps are exact under concurrency.** The limits are 20 watchlists, 50 instruments per watchlist and 25 rules, enforced by the database with a per-owner (or per-watchlist) advisory lock. Proven with simultaneous PostgREST inserts.
- **Quiet hours suppress delivery to the inbox; they do not defer it.** The alert stays in history with the reason shown.

## Verification run locally (this PR)

- **Fresh database:** all migrations 0001→0026 apply with `stack.sh reset`. 0026 re-applies idempotently.
- **SQL suites:** `vie_alerts.sql` PASS, plus every existing suite.
  - `advisor_hardening` and `ensure_rls` show the same documented KNOWN-ENV-DIFF as CI.
  - `function_privileges` and `fk_indexes` now cover 0026.
- **Rollback parity:** `vie_alerts_rollback_parity.sql` at 0024 PASS, compared over the whole public schema. The four existing parity suites also PASS.
- **Real local stack:** `tests/db/vie-alerts.local.test.ts` (8): 8 concurrent evaluators produce 1 alert; 4 concurrent deliverers deliver once; RLS holds through PostgREST.
- **Hardening on the real stack:** `tests/db/vie-alerts-hardening.local.test.ts` (12, including the stack-availability check):
  - simultaneous creates store exactly 20 watchlists, 50 instruments and 25 rules;
  - a 4-window scheduler gap inside a burst is recovered into one 6-window episode with one delivery, and re-running is idempotent;
  - an extend whose episode was closed concurrently is decided again (`opened`), not mislabelled `replayed`;
  - **coordination:**
    - four simultaneous catch-up runs give one episode;
    - a slow catch-up run plus a later run that jumps past the horizon: the later run is `refused`, the result is one alert of 25 windows;
    - a run whose lease was taken over writes nothing more (`partial`, `lease_lost`);
  - **horizon:** an 18-window gap evaluates 12 windows, counts 6 beyond the horizon, and stores 13 evaluation rows in total;
  - **timeliness:** a recovered window whose data arrived after its deadline is suppressed and flagged `recovered`;
  - **rule versions:** a rule switched off and back on evaluates only the latest window, under version 2.
- **SQL (`vie_alerts.sql`):**
  - lease: no write without it; one holder; non-holders cannot renew or write; an expired lease is taken over; the previous holder is fenced out; length bounded;
  - disabling keeps the version; re-enabling bumps it.
- **Recovery and lifecycle units:** `tests/functions/vie-alerts/recovery.test.ts` (24, partly on a labelled in-memory fake store). Covers the 18/12/6 horizon, deadline inclusion (`<=`) to the millisecond, cooldown equality, the late-latest-window flag, the lease refusal and mid-run loss, and a regression guard where a gap longer than the expiry splits the burst without recovery.
- **Browser E2E:** `scripts/e2e/vie-alerts.mjs`, 19 steps on desktop Chromium and mobile (Pixel 7 emulation). Synthetic observations and test policy values, labelled as such.
- **Regression:** the full `bun test tests` suite and the quality gate. CI results are recorded on the PR.

All data used in these tests is synthetic or a labelled fake. None of it is evidence of live or production behaviour.

## Release-readiness audit (on top of be874d6)

### Hosted migration evidence (read-only, 2026-12-22)

The Supabase account linked to this session has exactly two projects and no development branches (`list_branches` is empty for both).

| Project                                                                              | Ledger (`list_migrations`)                                                                    | `vie_*` tables | `vie_alert*` functions | Ledger rows 0025/0026 |
| ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------- | -------------- | ---------------------- | --------------------- |
| `mviixxdgkwjbkqnsozkr` "Flux-web3's Project" (the repo's `.env.example` points here) | 0000–0024; last entry `0024 strategy_builder_spec`                                            | 0              | 0                      | 0                     |
| `xvlahjereqrwamjhnqhc` "spatium-prod" (a different product's schema)                 | 14 timestamped migrations (`017_…` to `volume_profile_baseline_ranges_039`), none FortaFlow's | 0              | 0                      | 0                     |

**Conclusion:** 0026 has not been applied to either visible project, so correcting it in place is safe for them.

**Caveat:** a database outside this account cannot be seen from here, for example a Lovable-managed Supabase instance. Runbook §1 therefore requires the same two checks before applying 0026 anywhere, and a stop if 0026 is found.

### Were the recovery cases really run in CI? (run 51109302464, unit job)

The job log lists every `recovery.test.ts` case as `(pass)`, including:

- "a gap beyond the horizon is capped and the rest counted";
- "data that arrived after a recovered window's deadline is not used";
- "a gap longer than the horizon evaluates only the bounded windows".

**Gaps found:**

- The 18-window / 6-skipped case was only a pure unit test of the plan. The run-level horizon test used 20/8.
- Late-arriving suppression ran only against the fake store.
- The "without recovery" regression guard never actually split anything, because its gap was shorter than the expiry.

**This commit adds:**

- the 18/12/6 case at run level and on the real database;
- late-arriving suppression on the real database;
- a guard that really shows the split without recovery.

### Boundary audit

| Case                                   | Rule                                                                                        | Test                               |
| -------------------------------------- | ------------------------------------------------------------------------------------------- | ---------------------------------- |
| Data received exactly at the deadline  | included (`receive <= window end + max lag`); 1 ms later excluded                           | recovery.test (fake), mutation `<` |
| Expiry equal to the window end         | still extends                                                                               | recovery.test, SQL boundary        |
| Window end equal to close + cooldown   | opens; 1 ms earlier is `suppressed_cooldown`                                                | recovery.test, mutation `<=`       |
| Recovery order                         | oldest first, latest last; idempotent re-run (`replayed`)                                   | recovery.test, db test             |
| Late latest window                     | flagged `recovered`, judged at its deadline (fixed in this commit: it was unflagged before) | recovery.test, mutation            |
| Rule edited or re-enabled during a gap | no back-fill across versions (fixed in this commit)                                         | db test, SQL, mutation             |
| Overlapping runs                       | lease and fencing (fixed in this commit)                                                    | db tests, SQL, mutations           |

### Mutation checks for the new critical tests

| Mutation                                            | Caught by                                                                                                                                                                                |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M1: lease always granted, `apply` unfenced (DB)     | slow-run/later-run test (the later run `succeeded`; observed split: one alert expired after 2 windows plus a second open alert of 12); fencing test; four-run test; eight-evaluator test |
| M2: ignore `lease_lost` from apply                  | mid-run loss test                                                                                                                                                                        |
| M3: `recovered` only for older windows              | late-latest-window test                                                                                                                                                                  |
| M4a: deadline `<=` → `<`                            | deadline boundary test                                                                                                                                                                   |
| M4b: no point-in-time filter                        | late-data tests, fake and real DB                                                                                                                                                        |
| M5: run without acquiring the lease                 | refused-run test                                                                                                                                                                         |
| M6: cooldown `<` → `<=`                             | cooldown boundary test                                                                                                                                                                   |
| M7: recovery history not scoped to the rule version | re-enable db test (6 windows back-filled instead of 1)                                                                                                                                   |

### Requirement reconciliation

| Requirement                                                                                        | Completed (local, tested)                                                                                                                                                                              | Deferred scope (not built, not invented)                                                                                                                   | External blockers                                                                                             |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| **FFR-070** evidence, recurrence, watchlists                                                       | Every matrix row above except FFB-098 AC1; in-app only; no order path                                                                                                                                  | Scanner filters (FFB-098 AC1); venue filter on recurrence (FFB-096 AC4, partial)                                                                           | Production policy values (min samples, slot policy, max lag); hosted apply, deploy and schedule need approval |
| **FFB-094** baseline                                                                               | One canonical 7-day mean baseline, with exclusions and insufficient-sample suppression                                                                                                                 | Research profiles and median/MAD; non-USD conversion (AC6); low-liquidity flag (AC7); elapsed-time normalisation (AC4); same-slot is a policy choice (AC1) | Slot policy decision                                                                                          |
| **FFB-095** episodes and confluence                                                                | Episodes in data time; per-venue judgement; confluence counts venues; one open episode per rule and market                                                                                             | Configurable alignment tolerance (AC2); a named single-venue versus confirmed state (AC1)                                                                  | —                                                                                                             |
| **AC-VIE-08** alert integrity                                                                      | Sustained bursts stay one alert (also across scheduler gaps and overlapping runs); cooldown and expiry at the boundaries; bounded idempotent retries; stale suppression; ownership from the rule       | —                                                                                                                                                          | —                                                                                                             |
| **AC-VIE-10** rights before activation                                                             | Fail-closed entitlement gate; synthetic data only in `local`                                                                                                                                           | —                                                                                                                                                          | **No provider approved for alerts; no ingestion into `vie_observations`**                                     |
| **NFR-003** reliability and recovery (NAC-003.2 idempotent retries, NAC-003.4 stale never current) | Bounded, point-in-time recovery; one evaluator (lease and fencing); idempotent apply and delivery; stale and late data suppressed and flagged; run log with recovery, horizon, refused and lease stats | Recovery beyond 12 windows (counted, alarmed, not scanned)                                                                                                 | Monitoring and alarms need the hosted deployment                                                              |

## UI feature flag (production-safe merge)

Merging to `main` makes a Vercel production deployment. The alerts UI therefore ships **off**, behind a build-time flag that fails closed.

**The flag.** `VITE_VIE_ALERTS_UI_ENABLED`, read once in `src/lib/vieAlerts/flag.ts` (the same pattern as `VITE_SITE_URL`). Only the exact value `true` enables the UI. Unset, empty, `false`, `1`, `yes` and `TRUE` all leave it off.

**What it gates:**

- **Navigation:** `navFor` in `src/components/layout/nav.ts` drops the entry from the rail and the mobile lists.
- **Routes:** all four `/vie-alerts` routes have a `beforeLoad` that throws `notFound()`. The app shows its standard 404 before any component renders.
- **Service:** `vieAlertService` refuses every method before it validates input or touches Supabase. This is the second line of defence.

**What it is not.** It is not an authorization boundary. RLS and the service_role-only functions are unchanged.

**Tests:**

- `tests/vieAlerts/flag.test.ts` (24):
  - parsing;
  - off by default;
  - no nav entry;
  - every route answers not-found;
  - every service method refuses with zero Supabase calls;
  - nothing else in `src/` links to the pages or uses the service;
  - with the variable set (child process), the nav entry appears and the guard passes.
  - Mutation-checked: one route ungated, nav unfiltered, service ungated, case-insensitive parsing, and a guard that throws a plain error are each caught.
- `scripts/e2e/vie-alerts-disabled.mjs` (31, desktop and mobile, real sign-in against a database that has the tables):
  - nav rendered without the entry;
  - each path is the standard not-found page on a full load and on in-app navigation;
  - zero `vie_*` requests;
  - no console error about alert tables.
  - Against a flag-on server the same script fails 28 of 31 checks (negative control).
- `scripts/e2e/vie-alerts.mjs` now runs with the flag on and asserts the nav entry (20/20). Against a flag-off server it fails, as it should.
- **Production build with the flag absent** (`vite build`, Nitro `node-server` preset, served by its own server):
  - `/vie-alerts` and `/vie-alerts/setup` return HTTP 404;
  - the disabled E2E passes 31/31.
  - The alert code still ships in a lazily loaded chunk that never runs. It holds no secret, only table and column names, which RLS already protects.

## What remains for staging and production

See `docs/operations/vie-alerts-runbook.md`. In summary:

1. **Owner decisions:**
   - the minimum-sample rule, slot policy and freshness limit;
   - the approved provider and entitlement for alerts (AC-VIE-10).
2. **A trusted ingestion path** into `vie_observations` for the approved provider (separate work).
3. **Staging:**
   - apply 0026;
   - deploy `vie-alerts`;
   - set the secrets and config;
   - run the verification checklist;
   - turn on a staging schedule;
   - last, and only once all of the above are verified on staging, set `VITE_VIE_ALERTS_UI_ENABLED=true` for Vercel **Preview** and redeploy. Preview variables apply to every branch's preview build, not just one PR (runbook: "Preview and Production are separate").
4. **Production:** the same steps, each separately approved. The flag is set for Vercel **Production** last, only after 0026, the function, its secrets and the schedule are verified in production.
