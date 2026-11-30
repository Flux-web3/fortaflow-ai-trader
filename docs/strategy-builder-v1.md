# Strategy Builder V1

Status: implemented and verified locally (unit, SQL, real-auth browser). Migration 0024 is **local only**: it has not been applied to Staging or Production.

## What it is

There are three ways to create a strategy. All three produce **one canonical, versioned, declarative definition** (`src/lib/strategy/spec`, schema `fortaflow.strategy/1`), which runs on **the existing engine** (`src/lib/backtest`). There is no second engine and no Pine runtime.

| Entry point            | What the trader does                                                                                                                   | Code                                                          |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| **Build visually**     | Single-stage rules (the existing guided builder), or a **top-down staged** strategy: setup → confluence → entry.                       | `GuidedBuilder.tsx`, `v1/StagedWorkflowBuilder.tsx`           |
| **Describe strategy**  | Free text (the existing conversation), or a **top-down description**. A keyword reader fills the same staged model and asks questions. | `StrategyConversation.tsx`, `spec/topDownText.ts`             |
| **Import Pine Script** | Paste text or choose a `.pine`/`.txt` file. The script is analysed statically and never run.                                           | `pine/parser.ts`, `pine/convert.ts`, `v1/PineImportPanel.tsx` |

Every path ends in one review (`v1/SpecReviewPanel.tsx`). It shows:

- the definition in words, generated from the spec rather than from what the trader typed;
- the questions still open;
- blocking problems;
- notes.

To confirm, the spec must validate **and** the trader must tick the attestation. Saving creates an immutable version through `create_strategy` or `save_strategy_version`, so a stale edit is a 409 conflict. Confirmation binds that version's `definition_md5`.

## Staged top-down workflow (setup → confluence → entry)

The canonical spec has a `workflow` block, and the engine has a matching `StagedWorkflowRules`. Each stage reads its own timeframe:

- **A. Setup** on a higher timeframe, with a confirmation policy:
  - at the setup bar's close; or
  - when a confirmation rule holds within N bars.
- **B. Confluence** on lower timeframes:
  - ALL, ANY or a minimum count, optionally in order, or an explicit "none";
  - counted only on bars that **closed after** the setup was confirmed.
- **C. Entry trigger** on the execution timeframe, only on a bar **after** confluence is confirmed.
- **D. Management:**
  - invalidation (price closing or trading beyond the setup bar's extreme, or a rule on a stated timeframe, or "none");
  - expiry in bars of a stated timeframe, or "none";
  - stop, target and risk.

**One entry per setup.** A setup that appears while another is active is ignored and counted.

**Nothing is defaulted.** An unstated confirmation policy, confluence logic, invalidation, expiry or entry trigger becomes a "needs clarification" question. "None" is a separate, explicit choice.

**Engine.** `src/lib/backtest/workflow.ts` is a state machine that the existing loop steps once per execution bar. It reuses the compiled conditions and the as-of contexts. A stage containing an untestable rule, a timeframe below the data, or no complete bars **blocks the run**.

**Results.** `diagnostics.workflow` records:

- the policies and stage rules;
- the timeframes;
- a summary;
- an ordered event trace, including rejected and expired setups: setup detected → setup confirmed → confluence met / confirmed → entry triggered → consumed → entry filled or declined.

Engine version: **1.4.0**. A definition without a workflow runs exactly as under 1.3.0.

**Same pair.** A staged strategy has one instrument. A pair named in the stages must resolve to it through explicit identity:

- a canonical `venue:product:symbol` id; or
- a provider table such as `market_history:`.

An unmapped provider prefix (for example `OANDA:`) is refused. A dataset or personal dataset for another pair blocks the run.

## Multi-timeframe model (no lookahead)

**Building higher-timeframe bars.**

- Higher-timeframe bars are aggregated from the execution bars on a market calendar (`backtest/calendar.ts`, `backtest/mtf.ts`):
  - FX uses the New York 17:00 roll, follows DST, and expects the weekend closure;
  - crypto uses continuous UTC.
- A period with missing execution bars is **incomplete** and never read.
- Lower-timeframe (intrabar) data is never invented.

**Reading them.** On decision bar _i_, a stage sees only the latest higher-timeframe bar whose close is at or before bar _i_'s close.

**Calendar selection.** `backtest/replay.ts` derives the calendar from the run's data:

- FX and crypto are supported;
- any other product is refused;
- a staged version run on bars of another timeframe is refused.

## Pine Script import

**Never executed.** The import is a tokenizer and parser with bounded size, lines, tokens and depth, followed by a symbolic converter. The Pine modules contain no `eval`, `Function`, dynamic import, `require` or network call; a test scans for these.

**Rights first.** Nothing is analysed until the trader confirms they have the right to process the script.

**What is stored.** A saved import keeps the source's SHA-256 fingerprint, its byte count and the conversion report. It never keeps the source text, and the source is not written to browser storage.

### Supported subset

Every mapping onto the rule vocabulary is exact, unless the report says "with warnings".

| Pine construct                                                            | Maps to                                                  |
| ------------------------------------------------------------------------- | -------------------------------------------------------- |
| `close`                                                                   | price                                                    |
| `ta.ema` / `ta.sma` / `ta.rsi` on `close`, fixed integer length           | EMA / SMA / RSI                                          |
| `ta.highest(high, n)[1]`, `ta.lowest(low, n)[1]`                          | the engine's N-bar level (both exclude the current bar)  |
| `ta.crossover`, `ta.crossunder`                                           | crosses above / crosses below                            |
| `>`, `<`                                                                  | above / below                                            |
| `>=`, `<=`                                                                | above / below, **with a warning**                        |
| `close > open`, `close < open`                                            | bullish / bearish candle                                 |
| `and`, `or`, `not`                                                        | ALL / ANY / NOT (NOT compiles only as a double negation) |
| `input.*`                                                                 | its default value (noted in the report)                  |
| `strategy.entry` (market)                                                 | entry                                                    |
| `strategy.close`, `strategy.close_all`                                    | signal exit                                              |
| `strategy.exit` with `stop=` / `limit=` as `position_avg_price * (1 ± x)` | percentage stop / target                                 |

### Timeframe requests (`request.security`)

| Lookahead                 | Expression | Result                                                            |
| ------------------------- | ---------- | ----------------------------------------------------------------- |
| `lookahead_on`            | `expr[1]`  | Latest completed bar.                                             |
| `lookahead_off`           | `expr[n]`  | _n_ completed bars back.                                          |
| default (`lookahead_off`) | `expr`     | Mapped, with a realtime-repaint warning.                          |
| `lookahead_on`            | `expr`     | **LOOKAHEAD** finding; validation shows potential lookahead bias. |

Also reported, never approximated: other symbols, `gaps_on`, `request.security_lower_tf`, and comparisons across timeframes.

**Conversion statuses:** Fully mapped within the supported subset · Mapped with warnings · Needs user clarification · Needs manual editing · Unsupported · Rejected. Each finding carries its source lines.

**Order semantics are stated in the report:**

- fills at the next bar's open, the same as Pine's default;
- when a bar touches both the stop and the target, the engine assumes the stop was hit first.

**Not treated as equivalent:** `process_orders_on_close`, pyramiding, limit/stop entries, `var` / `:=` state (the report points to the staged builder) and realtime-only state.

**Unverified basis.** The `request.security` and `crossover` semantics follow TradingView's documented behaviour as understood. `tradingview.com` was not reachable from the build environment, so they were not re-checked against the live documentation in this work.

## Pattern honesty

`spec/patterns.ts` defines what can be selected:

- **Executable:** exactly the engine's candle shapes, each with a written definition and a test against crafted bars:
  - bullish / bearish candle;
  - bullish / bearish engulfing;
  - inside / outside bar;
  - hammer, shooting star;
  - higher/lower high/low versus the previous bar.
- **Not executable:** market structure, structure shift (BOS/CHoCH), demand/supply areas and order blocks, retests, fair value gaps, liquidity sweeps, chart patterns, trendlines, divergence and doji. Each carries a focused question.

**Known engine discrepancy, kept for stored strategies:** the engine's existing alias table runs `doji` as `inside bar`. These are different patterns, so the registry does not offer that alias, and a test keeps the discrepancy visible.

## Persistence (migration 0024, local only)

- **`strategies.spec` and `strategies.workflow`**
  - added to the definition snapshot only when set, so every existing `definition_md5` is unchanged;
  - whitelisted in both RPCs;
  - guarded as rules: they change only by saving a new version.
- **`strategy_drafts`**
  - owner-only, with FORCE RLS;
  - same-owner composite foreign keys.
- **`strategy_imports`**
  - stores the fingerprint and the report;
  - API roles cannot UPDATE it.
- **Grants.** Both tables revoke the platform's default ALL grants, which include TRUNCATE (not filtered by RLS), before granting back only the row verbs they need.
- **Rollback.** `supabase/rollback/0024_rollback.sql`, proven by `tests/sql/spec_rollback_parity.sql`.

## Verification (local)

- **Unit:** 2,242 pass, 0 fail, 22 skip (`bun test tests`), including:
  - the 18 product-owner top-down fixtures plus lifecycle details (`tests/backtest/workflow.test.ts`);
  - MTF no-lookahead;
  - the 27-script Pine corpus;
  - the registry, the staged model and the text reader;
  - replay.
- **SQL:**
  - `strategy_spec.sql`: 38/38;
  - all four rollback-parity suites pass at their versions (`stack.sh parity`);
  - the other suites pass, except two documented local environment differences.
- **Real two-user Data API tests:** 20/20.
- **Browser E2E** (Chromium, real auth, no interception; implementation-era snapshot):
  - strategy builder 13/13, including a staged EURUSD M5 personal run and the cross-pair refusal;
  - research workspace 32/32. The later current-head CI run 45991982048 reports 34/34 for the expanded research-workspace journey.
- **Firefox/WebKit:** the later current-head CI smoke passed 12/12 on Firefox and WebKit on PR #30 head 86c1a911 (run 45991982048).
- **Evaluation:** 18 hand-written descriptions, scored on the keyword reader: 0 invented, 0 missed questions, recall 1.0. This is in-sample.

## Limitations

- **Calendars.** Staged and multi-timeframe runs support FX and crypto calendars only. Holidays are not modelled.
- **Text interpretation.**
  - The staged text path uses the deterministic keyword reader.
  - The model-assisted `strategy-interpret` Edge Function is not extended to staged strategies, and no model was called or evaluated in this work.
- **Confirmation.**
  - Personal (on-device) backtests replay the current saved version and record whether it was confirmed, but do not require confirmation.
  - Server-stored backtests still require it, as before.
- **Release dependency.** The 0024 migration has to be applied before this code reaches an environment, as with the 0016–0023 stack already on this branch.


## Current CI verification — 30 November 2026

The current Strategy Builder code head remains `86c1a911335f61d71e13920606260a0c1823f6f9`, PR #30 CI run `45991982048`: unit/integration 2,253 pass / 0 fail / 22 skipped; real local Auth/RLS 20/20; research workspace E2E 34/34; Strategy Builder E2E 13/13; Firefox/WebKit smoke 12/12; rollback parity 4/4; mocked regression 19/19. The local SQL job records its environment differences explicitly: the reserved-role event-trigger check is skipped, and the superuser-only `ensure_rls` section 3 is not run (sections 1–2 pass).

The once-only `leaveOnce()` auth-navigation guard is present on this PR #30 head and is inherited by PR #31. PR #30 remains open/Draft/unmerged. Migration 0024 is local only; these CI results are not Staging/Production acceptance.
