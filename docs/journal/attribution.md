# SPR-08: journal attribution, trade times, CSV identity and planned versus actual

Status: **Implemented and tested locally** on branch `claude/spr-08-journal-attribution`.
Not merged, not deployed. Migration 0027 has **not** been applied to production, the only hosted
FortaFlow database (read-only check on 2026-12-23: the ledger ends at 0024). There is no staging.
The UI is behind `VITE_JOURNAL_ATTRIBUTION_UI_ENABLED`, which is off unless set to exactly
`true`. Release steps are in `docs/operations/journal-attribution-runbook.md`.

| Item    | What                                                                    | Where                                                                            |
| ------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| FFB-014 | Trade times as wall clock + declared zone; derived UTC instants         | 0027 §3, `src/lib/journalAttribution/localTime.ts`                               |
| FFB-015 | Atomic, identity-based CSV import with declared date order and zone     | 0027 §5 `import_journal_batch`, `csvBatch.ts`, `fingerprint.ts`                  |
| FFB-016 | Exact-version attribution, enforced by the database; append-only events | 0027 §2, §4; `attribution.ts`; trade page                                        |
| FFB-017 | Deterministic planned versus actual (`pva-1`)                           | `src/lib/journalAttribution/plannedVsActual.ts`, exported by `@fortaflow/engine` |

Owner decisions applied (2026-12-22):

- Journal events are kept after a trade is deleted, until the account is deleted.
- Comparisons use the stored precision, with no invented risk or stop tolerance.
- The legacy import path is unchanged while the flag is off.
- The flag is the dedicated, off-by-default `VITE_JOURNAL_ATTRIBUTION_UI_ENABLED`.
- 0027 is not applied to production; production infrastructure is not changed.

## 1. Time method (FFB-014): DST gaps and repeated hours are proved, not sampled

A trade time is stored as the **wall clock the trader read** (`entered_local`,
`exited_local`, `timestamp` without zone) plus **how to read it** (`time_zone_kind` and
`time_zone`):

- `iana`: a Region/City zone such as `Europe/London`. Daylight saving comes from the zone's rules.
- `fixed-offset`: `±HH:MM`, at most ±14:00, with no daylight saving.
- `utc`: the zone text must be `UTC`.
- `source-offset`: the CSV cell carried its own offset (stored per timestamp in
  `entered_offset_seconds` / `exited_offset_seconds`).

The database derives `entered_at` / `exited_at` (UTC) and `traded_at` from those. Nothing is
read as UTC unless the trader said UTC. Abbreviations (`EST`), `Etc/` zones and POSIX strings
(`UTC+3`) are refused, because their meaning is ambiguous or inverted.

**Resolution** (`public.journal_resolve_local_time`, mirrored in `resolveLocalTime`):

An instant _t_ has local time _L_ in zone _Z_ exactly when _t = L − off(t)_.

1. Offsets lie within ±14 h, so _t_ is within ±14 h of _L_ read as UTC.
2. The candidate offsets are _off(L − 24 h)_ and _off(L + 24 h)_. Each gives one candidate
   instant, which is kept only if it maps back to _L_.
3. Two distinct survivors: the time occurs twice → `local-time-ambiguous`.
4. No survivor: the clocks skipped it → `local-time-nonexistent`.
5. One survivor: that instant, with its offset.

**Why the two neighbours are every possibility (the proof).** The method is exact only if
no zone changes offset twice within ±24 h. This was measured, not assumed:

- the database's tzdata (**2026f**, the local stack's Postgres 17) was parsed directly from its
  TZif files, every zone, 1900–2100;
- largest |offset|: **50 400 s (14 h)**;
- shortest period any zone keeps one UTC offset: **601 200 s (≈ 7 days)**: America/Boa_Vista,
  America/Noronha, America/Recife and Asia/Gaza.

Seven days is far more than the 48 h window, so at most one change falls inside it. As a
runtime guard, the time is refused (`zone-rules-unstable`) if _off(L)_ equals neither
neighbour, so a future tzdata that broke the premise fails closed instead of answering
wrongly.

**Tested cases** (SQL suite §A and `tests/journalAttribution/localTime.test.ts`):

- gaps: Europe/London 2024-03-31 01:30, America/New_York 2024-03-10 02:30,
  Australia/Lord_Howe (30-minute DST) 2024-10-06 02:15, and Pacific/Apia 2011-12-30 (a
  skipped calendar day);
- repeats: London 2024-10-27 01:30, New York 2024-11-03 01:30, Lord_Howe 2024-04-07 01:45;
- boundaries: the seconds either side of each transition;
- exhaustive: every hour of 2024 in Europe/London gives exactly one gap hour and one repeated
  hour, and every resolved instant maps back to its wall clock.

A refused time is refused with its code. It is never moved to the nearest valid time. The
form shows the problem before saving; the database refuses it again on write (SQLSTATE
22007, the code in the hint).

The browser uses its own tzdata (ICU) only to warn early. The **database's answer is the
one stored**. If the two tzdata releases differ for a zone, the database decides.

## 2. Attribution (FFB-016): exact version, enforced by the database

A trade may name one `strategy_version_id`. On every insert and update the guard trigger
checks `journal_attribution_problem`, and two composite foreign keys enforce ownership and
strategy:

| Rule                                           | Enforced by                                                   | Refusal code                             |
| ---------------------------------------------- | ------------------------------------------------------------- | ---------------------------------------- |
| version exists and belongs to the trade's user | FK `(strategy_version_id, user_id)` + check                   | `version-not-found`                      |
| version belongs to the trade's strategy        | FK `(strategy_version_id, strategy_id)` + check               | `no-strategy` / `version-other-strategy` |
| the trade has an entry time                    | check                                                         | `no-entry-time`                          |
| the version was confirmed                      | check (0022 confirmation)                                     | `version-not-confirmed`                  |
| the confirmation binds the stored definition   | `definition_md5` equality                                     | `confirmation-definition-mismatch`       |
| confirmed **at or before** the entry instant   | `confirmed_at <= entered_at` (server `now()` at confirmation) | `confirmed-after-entry`                  |

**Another user's id is never confirmed.** A version that belongs to someone else and a
version that does not exist get the same answer, `version-not-found`, from the import RPC
(preview and commit), an insert, an update and the check function; an unknown strategy
likewise. The import RPC runs as the owner, so RLS does not hide other users' rows from it:
its ownership condition does. It writes the actual cause to the database log only
(`import_journal_batch: attribution refused: user=… version=… cause=owned-by-another-user`
or `cause=no-such-version`). Tests: `journal_attribution.sql` B10, D8 and H5, and
`tests/db/journal-attribution.local.test.ts`, which compares whole HTTP answers.

Event ids are random and `seq` counts one user's events for one entry. A shared counter, or
counting across users, would show one account traces of another's activity.

Deleting the strategy or the version clears the attribution (`on delete set null` on the
version column only), and the event log records `unattributed` with the reason. A trade
with an attribution cannot keep it after its strategy is cleared.

**Events.** `journal_entry_events` is append-only. It records `created`, `corrected`,
`attributed`, `unattributed`, `reattributed` and `deleted`, with a snapshot or a per-column
`{old, new}` diff, the actor, and the role from the JWT.

- No-op updates write nothing.
- Updates, deletes and truncates are refused for every role, the table owner included.
- The only exception is the cascade from deleting the auth user.
- A trade's events survive the trade's deletion (owner decision) and are removed with the
  account.

**Provenance is immutable.** `source`, `import_batch_id`, `import_row_fingerprint` and
`provider_position_external_id` cannot change. `provider_account_id` may only become null.
Rows carrying import provenance can be inserted only by `import_journal_batch`.

## 3. CSV identity (FFB-015)

Every source line is sent with its raw cells. The database decides what it is:

- **Source key**:
  - `ticket|<account>|<ticket>` when the mapped ticket cell is non-empty;
  - otherwise `row|<account>|sha256(canonical cells)`.
  - The canonical form is the cell count, then each cell with edge whitespace trimmed,
    joined by U+001F / U+001E.
  - Account label and ticket are trimmed and lower-cased.
- **Occurrence _k_**: the rank of the line among lines with the same key in this file. Lines
  with one row key are byte-identical, so _k_ does not depend on order.
- **Fingerprint**: `sha256(jfp1 | key | k)`, unique per user. It is not tied to the file or
  the batch.

Vectors are shared between `tests/sql/journal_attribution.sql` §E0 and
`tests/journalAttribution/fingerprint.test.ts`, and were re-derived independently with
`sha256sum`.

**Proven behaviour** (SQL §E1–E19, unit tests, and the E2E D1–D5 against the real API):

| Case                                            | Result                                                        |
| ----------------------------------------------- | ------------------------------------------------------------- |
| Same file again                                 | 0 new; every row "already imported"                           |
| Renamed copy                                    | 0 new (the file name is not part of identity)                 |
| Reordered rows                                  | 0 new (same multiset of key and _k_)                          |
| Two identical trades in one file                | both imported, as two trades (_k_ = 1, 2)                     |
| Overlapping export with one more identical copy | only the extra copy and genuinely new trades are new          |
| Duplicate ticket inside one file                | first kept, later lines rejected and reported                 |
| Ticket present, any other column changed        | same trade (identity is the ticket)                           |
| Same bytes under another account label          | needs an explicit "different account" acknowledgement         |
| "It is a different trade" on an identity match  | imported with a fingerprint salted by the batch id (override) |

**Cases that cannot be reliably distinguished without broker IDs (tickets).** These are
reported, not guessed:

1. **A re-export in a changed layout** (columns added, removed, renamed, re-rounded or
   reformatted). Every row has a new identity. Two fallbacks apply:
   - a row whose instrument, direction, prices, P&L and trade time equal a journal trade is
     a **possible duplicate**: the trader decides import or skip, and nothing is decided by
     default;
   - new row-scheme rows inside a period already imported for the same account label need a
     **covered-period acknowledgement**, which catches re-rounded values that no longer
     match exactly.
2. **Identical trades across an overlapping cut.** If an earlier export ended between two
   byte-identical trades and a later one contains both, the second is correctly new.
   Without a ticket, a genuinely repeated identical trade and a duplicated line in a
   corrupted export look the same.
3. **Identical trades in the same second across different files** (same account label):
   they are the same row key, so _k_ counts them per file.

With a ticket column, all three are resolved by the ticket.

**Atomicity and limits.**

- One RPC call is one transaction: any error writes nothing (§E15). A concurrent import
  loses the unique-index race row by row and reports those rows "already imported".
- Limits: 1–5000 rows, ≤ 200 cells per row, ≤ 4000 characters per cell, ≤ 16 MB payload,
  ≤ 10 MB file.
- The legacy importer has no row limit and saves in non-atomic chunks of 250. It is
  unchanged while the flag is off.
- Measured locally as `authenticated` with its 8 s `statement_timeout`, 5000 rows: preview
  ≈ 1.0 s, commit ≈ 2.0 s, re-import ≈ 1.1 s.

**Date order** is never assumed:

- year-first cells have one reading;
- otherwise a value above 12 in one position proves the order;
- otherwise the trader must choose;
- a column with both day-first and month-first proof is refused;
- two-digit years and date-only cells are refused.

## 4. Planned versus actual (FFB-017, method `pva-1`)

`plannedVsActual(definition, trade)` compares one trade with the stored definition of the
exact version it is attributed to. Each check is one of:

- **matched**;
- **deviated**, with the direction;
- **not evaluable**, with the reason;
- **not applicable**.

| Check              | Plan field (stored version)      | Rule                                                                                                                                  |
| ------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| P1 instrument      | `instruments`                    | normalised symbol is listed → matched; a registry symbol not listed → deviated; an unknown alias (e.g. broker suffix) → not evaluable |
| P2 direction       | `spec.direction`                 | equal → matched                                                                                                                       |
| P3 session         | `sessions`                       | entry instant inside any listed session (engine hours, fixed UTC)                                                                     |
| P4 risk            | `spec.risk.riskPerTradePct`      | **exact target**, compared at 3 decimals                                                                                              |
| P5 stop            | `spec.risk.stop` (pips, percent) | loss-side distance on the instrument's quote grid must equal the plan's                                                               |
| P6 flat by day end | `spec.risk.flatAtUtcDayEnd`      | entry and exit on the same UTC date                                                                                                   |

**Risk semantics, from the strategy risk specification.**

- `RiskSpec.riskPerTradePct` is "percent of equity risked per trade", and the backtest
  engine sizes **every** position at exactly that value. It is a target, not a ceiling.
- So risking more is "deviated (above plan)" and risking less is "deviated (below plan)".
- The specification has **no per-trade maximum** field.
- Its maximum-type constraints are `maxDailyLossPct` and `maxConcurrentPositions`. They need
  account equity and every open position, which the journal does not hold, so they are
  **not checked**.
- A plan stated more precisely than the journal stores (3 decimals) is not evaluable, rather
  than rounded to fit.
- The legacy `risk.riskPerTradePct` of pre-spec versions may be a form default and is never
  used.

**Stop geometry.**

- Loss-side distance: long = entry − stop, short = stop − entry. The database refuses a stop
  at or beyond entry (`journal_entries_stop_side_check`). The new importer stores no stop
  for a wrong-side cell, and says so.
- Prices are converted to whole ticks of the instrument's quote precision from registry
  `ir-1`: EURUSD 5 decimals, USDJPY 3, BTCUSDT 2.
- `pips`: planned = pips × pipSize (EURUSD 0.0001, JPY pairs 0.01). An instrument with no
  pip size (crypto) is not evaluable.
- `percent`: planned = entry × pct / 100.
- The planned distance is rounded to the nearest tick (halves away from zero), because a stop
  can only sit on the grid. The recorded distance must equal it exactly. Otherwise the result
  is "wider" or "tighter".
- `atr` and `swing` stops need market data at entry: not evaluable.
- A symbol outside the registry, or a price with more decimals than its quote precision: not
  evaluable.

**Not checked at all** (stated on every result):

- entry and exit conditions;
- timeframe;
- target and exit reason;
- break-even and trailing rules;
- maximum bars in trade;
- maximum daily loss;
- maximum concurrent positions.

The per-version summary on the strategy page shows counts per check (matched / deviated /
not evaluable or not applicable). It quotes no rates.

## 5. Flag

`VITE_JOURNAL_ATTRIBUTION_UI_ENABLED` follows the same contract as the VIE flag:

- only the exact value `true` (whitespace-trimmed) enables it;
- it is build-time and public, and it is not an access control.

Off means:

- no time, zone, risk-taken, stop or version fields;
- the legacy importer;
- no attribution, planned-versus-actual, correction or history sections;
- no list filter and no per-version summary;
- **no request naming a 0027 table, column or function**.

Proof:

- `tests/journalAttribution/flag.test.ts`: every service method refuses before Supabase; every
  file using the feature is gated; the legacy column list names no 0027 column.
- `scripts/e2e/journal-attribution-disabled.mjs`: real sign-in against a database rebuilt at
  0026, with every request recorded.

## 6. Limits (not reliably implementable; reported, not approximated)

- **Existing trades cannot be attributed** until an entry time is entered for them. The legacy
  `traded_at` is a save time or a close time, not an entry time, and is not reinterpreted.
- **The truth of a stated time is the trader's.** The system proves only that the time exists
  in the declared zone and that the version was confirmed before it.
- **Versions saved before 0024** have no structured spec, so direction, risk, stop and day-end
  checks are not evaluable for them.
- **Entry/exit conditions, timeframe, target, trailing, max bars, daily loss and
  concurrency** are not compared (above).
- **Changed-layout re-exports without tickets** cannot be matched by identity (§3); they need
  a decision.
- **Browser and database tzdata can differ**; the database is authoritative.
- **With the flag off, the legacy importer still reads offset-less times as UTC**, as it always
  has (owner decision: legacy path unchanged).
- **A correction does not recalculate the R multiple.** `r_multiple` is typed by the trader
  (manual trades) or calculated from the file's stop (imports). Correcting a price or stop
  leaves it as it was, and the form does not offer it. Planned versus actual does not use it;
  the journal's average R does.
- **The journal list itself shows at most 1000 trades** (the newest), because the existing
  `journalService.list` reads one API response. The attribution index and the per-version
  summary read every trade (`readAll.ts`), so their labels and counts are complete.
- **A taken trade id is refused as taken** (`23505`), whoever owns it. Clients may choose
  `journal_entries.id`, and a primary key is unique across accounts (since 0001). Learning
  anything needs a guess at a random UUID, and the answer says only that it is in use.
- **Import records keep the file's raw cells** (`journal_import_rows`) until the account is
  deleted, like the event log, even after the imported trade is deleted.
- **A direct API caller** that writes `entered_local` with an offset in the text has that
  offset dropped by Postgres (`timestamp` has no zone); the declared zone is what counts. The
  app never sends one.
- **Found during this work, in existing code:** a strategy with no entry rules cannot be
  logged against in the existing manual form. Its adherence score divides by zero and the
  insert is refused (`adherence_score` not null). This happens with the flag on or off, and
  is not changed here.
