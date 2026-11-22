# Sprint 03: strategy authoring, confirmation and preferences

FFB-005, FFB-053, FFR-002 and FFR-038. Recorded 19 November 2026 on branch
`feat/sprint-03-strategy-confirmation-preferences`, based on PR #16 head `715863c`.

**Status: implemented and verified locally only.** Nothing in this document has been run
against Staging or Production:

- migration 0022 is not applied to any hosted project;
- the `strategy-interpret` Edge Function is not deployed;
- no live model was called.

The product contract is the Notion page _Strategy Builder — Dual-Mode Product & Interaction
Specification_.

## 1. Architecture

Both modes share one draft model and one lifecycle:

```
              ┌──────────── Build with blocks (GuidedBuilder, 6 steps) ───────────┐
 /strategies/new                                                                   ├─▶ StrategyDraft ─▶ reviewFor ─▶ StrategyReview ─▶ create version ─▶ confirm_strategy_version ─▶ backtest
              └── Describe your strategy (StrategyConversation + interview) ──────┘        (draft.ts)      (one list)   (dispositions +     (strategyService)   (RPC, 0022)               (gate, 0022)
                         │                                                                                                attestation)
                         ├─ strategy-interpret (model, server-side; optional) ─▶ asInterpretation narrowing
                         ├─ keyword parser (fallback, labelled "not AI")
                         └─ chart images ─▶ chart-vision ─▶ asDraft narrowing
```

| Concern                                                          | Where                                                         |
| ---------------------------------------------------------------- | ------------------------------------------------------------- |
| Canonical draft, authoring record, review items                  | `src/lib/strategy/draft.ts`                                   |
| Lifecycle vocabulary, dispositions, readiness                    | `src/lib/strategy/confirmation.ts`                            |
| Clarification interview (validator-derived questions, answers)   | `src/lib/strategy/interview.ts`                               |
| Market interest vs. instrument support                           | `src/lib/markets/support.ts`                                  |
| Guided builder, conversation, review, strategy-page confirmation | `src/components/strategy/builder/`                            |
| Model interpreter (server-side only)                             | `supabase/functions/strategy-interpret/`                      |
| Attachment allowlist (magic bytes)                               | `src/lib/services/strategyInterpretService.ts`                |
| Risk precedence                                                  | `src/lib/backtest/riskPrecedence.ts`                          |
| Durable confirmation and backtest gate                           | `supabase/migrations/0022_strategy_version_confirmations.sql` |

### Guided mode

The guided builder has six steps, and the trader can revisit any of them. `aria-current` marks the current step.

1. **Basics.** Name, instrument (grouped into MVP and outside-MVP) and timeframe.
2. **Context.** Sessions. Day-of-week filters are not offered, because the engine cannot apply them; the screen says so.
3. **Entry.** The existing `ConditionBuilder` with an AND/OR "How this reads" summary.
4. **Exit.** Stop and target as typed distances, plus exit signals.
5. **Risk.** Optional risk percentage and daily loss limit.
6. **Review.**

The block catalogue is `builderVocabulary`. `builderVocabulary.test.ts` proves every entry compiles and fires on probe bars.

### Text mode

The trader writes free text, up to 8,000 characters, and can attach up to four chart images.

**Reading.** When a model is configured, `strategy-interpret` reads the text. Otherwise the keyword parser reads it, and the screen says so. Attachments go through `chart-vision`. Each attachment's outcome is stored as `interpreted`, `unconfigured`, `error` or `rejected`.

**Questions.** Questions come from the deterministic review items for this draft, plus any questions the model proposed, which are labelled as model questions. Each question says why it matters and what happens if the trader answers "I don't know". Answers update the same draft and are never asked again.

**What the trader's answers can never do:**

- A subjective term is never turned into a rule. The trader can build it as a block, exclude it, or keep it untested.
- A model-supplied number that is not in the trader's own words becomes a review item. The trader must accept it or edit it (`modelNumberItems`).

**Switching modes** loses nothing. A text reading merged into a draft built from blocks adds rules. It keeps the trader's explicit choices and records any conflict for the trader to settle.

## 2. Lifecycle and database contract (0022)

| State              | Meaning                                                                                                                              | Backtest-eligible                                              |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| Unresolved draft   | On screen, in localStorage (`fortaflow:strategy-builder-draft:v1`), with a resume/discard banner and a `beforeunload` warning        | —                                                              |
| Saved, unconfirmed | A `strategy_versions` row with no confirmation                                                                                       | **No.** Refused by the UI, `backtestService` and the database. |
| Confirmed          | An append-only `strategy_version_confirmations` row bound to the version and to `md5(definition)`, holding the trader's dispositions | Yes                                                            |

### The confirmation RPC

`confirm_strategy_version(version, reviewed_definition, dispositions)` is SECURITY DEFINER with `search_path` set to empty. It fails or returns as follows:

| Case                                                                    | Result                               |
| ----------------------------------------------------------------------- | ------------------------------------ |
| Caller is not signed in                                                 | `42501`                              |
| Version not found, or not the caller's                                  | `P0002` (existence is not revealed)  |
| `reviewed_definition` differs from the stored definition (stale review) | `55000`                              |
| A disposition is malformed                                              | `22023`                              |
| Repeat call                                                             | Idempotent: returns the existing row |

### Confirmation rows

Confirmation rows cannot be written directly: authenticated users have SELECT only, so a direct insert gets `42501`. The rows are immutable.

### The backtest gate

`backtests_require_confirmation` is a BEFORE INSERT trigger. It refuses an API-role backtest of an unconfirmed version with `55000`. A version the caller cannot see is left to the foreign key (`23503`), the same convention 0021 uses. Operators (the owner and `service_role`) are exempt, as in 0021.

### Other properties

- A new version starts unconfirmed. It never inherits a confirmation.
- 0021's immutability guarantees are unchanged.
- `strategy_versions.authoring` (jsonb, at most 64 KiB, an object) stores the authoring record with each version, including:
  - mode and modes used;
  - interpreter and model name;
  - provenance;
  - original text;
  - the conversation;
  - attachment outcomes;
  - assumptions.
- File: md5 `d2dfbf81f89c14e41b162605d8f917ff`, 19,742 bytes.
- Rollback: `supabase/rollback/0022_rollback.sql`.
- Check: `supabase/checks/0022_strategy_version_confirmations_check.sql` (9 items).

## 3. Preferences and risk (FFB-053)

### Preference saves

- **Atomic save.** `savePreferences` writes markets, styles and risk in one `UPDATE … RETURNING`. An update that matches no row is a failure: PostgREST answers 200 with `[]` in that case.
- **Onboarding.** A failed preferences save no longer completes onboarding. The answers stay on screen, the reason is shown in place, and "Try again" repeats the same ending.

### Settings: trading preferences

The read is strict (`readPreferences`): a failed read shows the error and a retry, never defaults. The panel also has:

- an unsaved-changes indicator, a discard button and a `beforeunload` guard;
- an in-place save failure with a retry.

Each market of interest shows what FortaFlow can actually backtest for it. Interest is not support: Equities and Futures enable nothing.

### Starting balance

`starting_equity` stays NULL unless the trader supplies it. Settings opens the field empty and says it is not set.

### Risk precedence for a backtest run

The order is:

1. the trader's typed override;
2. the strategy's declared risk;
3. the profile risk;
4. a labelled fallback, which says when the profile is still loading.

The value is derived on each render, never seeded into state. A late query therefore cannot overwrite what the trader typed, and switching strategy keeps the override. "Use the default" clears the override.

### Market boundary

MVP backtesting covers forex (EUR/USD, GBP/USD, USD/JPY) and crypto (BTC/USD, ETH/USD). XAU/USD and US100 can be run but are labelled outside MVP validation. `dataRightsApproved` is false everywhere; there is no licensing decision.

The manual workflow, including the journal and the builder, needs no broker.

## 4. Acceptance matrix (AC-SB-01..24)

Status legend:

- **Covered locally**: an automated test proves it on the local stack.
- **Partial**: some of it is proven, and the gap is named.

None of these rows is hosted-verified.

| AC                                            | Status                        | Evidence                                                                                                                                                                                                                                       |
| --------------------------------------------- | ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 01 guided without text                        | Covered locally               | Journey B (B1); G2–G3 (keyboard)                                                                                                                                                                                                               |
| 02 step-by-step                               | Covered locally               | B1–B6                                                                                                                                                                                                                                          |
| 03 entry/exit from blocks                     | **Partial**                   | Time stop and UTC day-end exit are now persisted and asserted in Journey B (B10); a day-of-week filter remains unsupported/unverified and must be disclosed as unavailable.                                                                    |
| 04 AND/OR understood                          | Covered locally               | B3 ("How this reads"), B5, B8                                                                                                                                                                                                                  |
| 05 catalogue = engine                         | Covered locally               | `builderVocabulary.test.ts` (compiles and fires on probe bars)                                                                                                                                                                                 |
| 06 invalid/unsupported visible, never dropped | Covered locally               | G7. Malformed rule reported (`authoring.test.ts`). Parser instrument rule removed. `invalid-distance` blocks.                                                                                                                                  |
| 07 back/edit without loss                     | Covered locally               | B4 (mode switch and back), step navigation, draft resume                                                                                                                                                                                       |
| 08 same contract as text                      | Covered locally               | B7 vs. A14/C10 (same `strategy_versions` and `authoring` shape)                                                                                                                                                                                |
| 09 free text first                            | Covered locally               | A (text before any form)                                                                                                                                                                                                                       |
| 10 provisional reading, original kept         | Covered locally               | A13 (original text verbatim), C10                                                                                                                                                                                                              |
| 11 checked against schema/engine              | Covered locally               | Mock output passed through the real `asInterpretation`/`asDraft` (C). `detectAmbiguity` uses the compiler.                                                                                                                                     |
| 12 targeted questions                         | Covered locally               | A3 ("Why:"), A4; `authoring.test.ts` interview tests                                                                                                                                                                                           |
| 13 answer naturally, keep draft               | **Partial**                   | Journey A now rejects a contradictory free-text timeframe answer in place, then accepts and records the trader's wording beside its interpretation. Broader free-text answers across every validator question are not yet supported or proven. |
| 14 attach images                              | Covered locally (images)      | C1–C2. Other file types are refused by their bytes, with a reason.                                                                                                                                                                             |
| 15 disclose unsupported/failed/unconfigured   | Covered locally               | A2 (no model), C1, C6 (refused file recorded)                                                                                                                                                                                                  |
| 16 conflicts shown                            | Covered locally               | C7 (chart vs. text instrument)                                                                                                                                                                                                                 |
| 17 never invent; interpretation ≠ fact        | Covered locally (mock model)  | A16, C8 (`modelNumberItems`). Placeholders are assumptions. **A live model is not verified.**                                                                                                                                                  |
| 18 edit before confirm                        | Covered locally               | Review's "Edit" sends the trader to the blocks; B4                                                                                                                                                                                             |
| 19 same schema/review/confirm/backtest        | Covered locally               | A, B and C all confirm through the same RPC and run through the same gate                                                                                                                                                                      |
| 20 no eligibility without confirmation        | Covered locally (DB-enforced) | F1–F4, F13 control; `version_confirmation.sql`                                                                                                                                                                                                 |
| 21 edit ⇒ new confirmation                    | Covered locally (SQL)         | `version_confirmation.sql` C ("new version does not inherit"). Not exercised in the browser.                                                                                                                                                   |
| 22 backtest references confirmed version      | Covered locally               | A19–A21, F13                                                                                                                                                                                                                                   |
| 23 traceability                               | Covered locally               | A13–A14, C10–C12 (authoring and dispositions stored)                                                                                                                                                                                           |
| 24 automated coverage                         | **Partial**                   | Unit, SQL and browser suites (below). No isolated React component tests were added; components are covered by browser journeys.                                                                                                                |

### Sprint 03 requirements beyond AC-SB

| Requirement                                                                                                                                                     | Evidence                                  |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- |
| A failed preferences save is a real failure with retry; onboarding not falsely completed                                                                        | D2–D7 (390px)                             |
| Settings editor: loading, error, retry, dirty, save failure                                                                                                     | E1–E8                                     |
| Market interest ≠ instrument support                                                                                                                            | E3–E4                                     |
| Risk precedence, visible source, late query never overwrites, reset, switch keeps override                                                                      | B11–B14, E9–E11, `riskPrecedence.test.ts` |
| Starting balance unset unless supplied                                                                                                                          | D8, E5                                    |
| Manual workflow without a broker                                                                                                                                | D9                                        |
| No backtest bypass (route, forged request, cross-tenant)                                                                                                        | F2–F10, F13                               |
| Responsive and keyboard                                                                                                                                         | G1–G8                                     |
| Explicit reload persistence; preferences cross-tenant denial; interest ≠ supported instrument; CSV row ownership, exact values and duplicate re-import handling | Journey H1–H10                            |

## 5. Test inventory and results (final run, local)

| Gate                      | Command                                                                                                                                                  | Result                                                                                                        |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Unit/integration          | `bun test tests`                                                                                                                                         | exit 0: 1845 pass, 0 fail                                                                                     |
| Typecheck                 | `npm run typecheck`                                                                                                                                      | exit 0                                                                                                        |
| Edge typecheck            | `npm run check:edge`                                                                                                                                     | exit 0                                                                                                        |
| Test typecheck            | `npm run check:tests`                                                                                                                                    | exit 2: **51 errors** (inherited baseline 46). See the note below.                                            |
| Lint (changed files)      | `eslint <40 files changed vs 715863c>`                                                                                                                   | exit 0, 0 problems                                                                                            |
| Lint (repo)               | `npm run lint`                                                                                                                                           | exit 1: 264 inherited errors in untouched files (fixed on PR #14)                                             |
| Format                    | `prettier --check <changed files>`                                                                                                                       | exit 0                                                                                                        |
| Build                     | `npm run build`                                                                                                                                          | exit 0                                                                                                        |
| Connector                 | `pytest` (connector/)                                                                                                                                    | exit 0: 251 passed, 8 skipped                                                                                 |
| SQL chain                 | fresh 0001–0019 → 0020 → 0021 → 0022; re-apply; refuse on 0019                                                                                           | all exit 0; refusal exit 3 as designed                                                                        |
| SQL suites @0022          | rls, rls_core, function_privileges, parent_ownership, fk_indexes, advisor_hardening, ensure_rls, evidence_immutability, version_confirmation (37 checks) | all exit 0                                                                                                    |
| SQL suites @0021          | evidence_immutability, parent_ownership (staging-runner level)                                                                                           | exit 0                                                                                                        |
| Parity                    | evidence_rollback_parity @0020; confirmation_rollback_parity @0021                                                                                       | exit 0                                                                                                        |
| Two-tenant probe (PR #12) | @0022                                                                                                                                                    | pass=69 fail=0                                                                                                |
| Checks                    | 0022 @0022 9/9; 0022 @0021 0/9 (as designed); 0021 @0022 7/7                                                                                             | as expected                                                                                                   |
| Real rollback of 0022     | rollback file, single transaction; table and column gone; 0021 suite passes; re-apply; suite passes                                                      | all exit 0                                                                                                    |
| Browser                   | `tests/browser/sprint03` journeys A–H on a fresh database                                                                                                | **104/104 checks**, every journey exit 0 (A 23/23, B 15/15, C 14/14, D 9/9, E 11/11, F 13/13, G 9/9, H 10/10) |

**The `check:tests` note.** The five extra errors are all `TS2307` "Cannot find module '@/…'". This is the inherited path-alias gap in `tsconfig.tests.json` (PR #14 fixes it at source), now reached through the new tests' imports. No new error of any other class.

### Defects found and fixed during acceptance

| Defect                                                                                                                        | Found by          |
| ----------------------------------------------------------------------------------------------------------------------------- | ----------------- |
| Parser read "RSI crosses above 30" as a level                                                                                 | Journey A         |
| The placeholder "Instrument equals EUR/USD" condition survived after the trader chose another instrument, and was asked about | Journey A         |
| The strategy-page DNA query errored for every never-run strategy (pre-existing)                                               | Journey A console |
| A malformed interpreter reply crashed the builder; the engine now reports such rules                                          | Journey C         |
| `strategy-interpret` named unnamed text readings "Chart strategy"                                                             | Journey C         |
| The interpreter docstring claimed a model-number check that did not exist; it now exists                                      | Journey C review  |
| Settings risk could not be saved at all: a `step`/`min` mismatch made 0.5 and 1.5 invalid to the browser                      | Journey E         |
| SQL fixtures assumed 0022, and the 0021 check read NOT OK at 0022                                                             | SQL chain         |

## 6. Not verified, and what each needs

| Item                                                   | Needs                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Hosted acceptance (Staging)                            | Not run. Staging currently reads migrations 0001–0019 with zero Edge Functions; run the reviewed owner-operated sequence 0020 → 0021 → 0022 and then authenticated browser acceptance. The READY Vercel Preview is not Supabase acceptance.                                        |
| `strategy-interpret` deployed and a live model reading | Deployment, plus an `ANTHROPIC_API_KEY` Edge secret on Staging. Without it the function answers `configured:false` and the UI uses the labelled keyword parser.                                                                                                                    |
| Hosted Auth, chart-vision and market-data behaviour    | The local stack mocks them (see `tests/browser/sprint03/README.md`)                                                                                                                                                                                                                |
| Remaining partial ACs                                  | AC-SB-03 day-of-week filter; AC-SB-13 broader free-text answers across validator question types; AC-SB-24 isolated React component tests. Time stop/UTC day-end exit and one contradictory timeframe free-text resolution are locally covered, but do not close the full criteria. |
