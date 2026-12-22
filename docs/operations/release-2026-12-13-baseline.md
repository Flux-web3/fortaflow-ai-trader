# 13 December 2026 release — verified baseline (audit of 18 December 2026)

This records what was verified about the 13 December release, and how. Status words are
used strictly: **Implemented** (code exists), **Tested** (tests ran, evidence below),
**Merged** (on `main`), **Deployed** (on Production). They are not interchangeable.

The first audit pass had no Notion access and reconciled only the repository, GitHub, Vercel
and the Production Supabase project. Notion became readable later the same day. It is the
source for the requirement text quoted below (AC-011.5, FFR-023, FFB-011, FFB-134). The
proposed Notion edits are in `docs/quant/proposed-notion-updates.md` (§ "18 Dec baseline");
whether each was applied is recorded there.

## 1. Identity

| Item                | Value                                                                                                      | Evidence                                                           |
| ------------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Repository          | `Flux-web3/fortaflow-ai-trader`, default branch `main`                                                     | GitHub API                                                         |
| Visibility          | **public** (already, before this audit)                                                                    | GitHub API `visibility: public`                                    |
| Release commit      | `e86b97f` — "Release: Strategy Builder V1, engine 1.5.0, @fortaflow/engine package and live signals (#31)" | merge commit of PR #31, merged 13 Dec 00:56 UTC                    |
| Production web      | Vercel `dpl_DakS1hrMJf7q5doyoznBuZYV3pPD`, READY, source `main` @ `e86b97f`                                | Vercel API                                                         |
| Production database | Supabase `mviixxdgkwjbkqnsozkr`, migrations `0000`–`0024`                                                  | `list_migrations` matches `supabase/migrations/` on `main` exactly |
| Changes since       | none: `main` is still `e86b97f`; no later Production deployment                                            | `git log`, Vercel                                                  |

`e86b97f` is a true merge (parents `3610902`, `db22a37`), so the history of the
research-workspace → strategy-builder → quant-reliability stack is on `main`.

## 2. Security review for a public repository

The repository was already public. A full-history scan was run over all 341 commits on all
31 remote branches (`git log --all -p`), for: private-key bodies, JWTs, Supabase
`sb_secret_`/service-role values, AWS/GitHub/Slack/Google/OpenAI/Anthropic key formats,
database URLs with passwords, hard-coded password/token/API-key assignments, and committed
`.env` files.

- **No real credential found.** Matches were test fixtures (`inv-5551234-S3cret!`,
  `service-key-must-not-leak`, `sb_secret_abcdef123456`), placeholders (`sk-ant-your-key-here`)
  and documentation of key formats (`-----BEGIN EC PRIVATE KEY-----` as prose).
- Only `.env.example` (placeholders) was ever committed; `.gitignore` excludes `.env*`.
- Project refs `mviixxdgkwjbkqnsozkr` (Production) and `zmcuxkxtlnxqyigsxhdk` appear in docs.
  A project ref is public by design (it is in every client bundle); it is not a credential.
- Commit author e-mails are the owner's GitHub address and `noreply@anthropic.com`.
- GitHub Actions artifacts: none stored.

**For the owner to confirm:** Production Supabase has an Edge Function `tickscalper-authorize`
(v3, `verify_jwt: false`) whose source is **not in this repository**. It may belong to
another product sharing the project. Nothing was changed.

## 3. CI

- The last three runs (13 Dec, on `db22a37`) **never started**: "The job was not started
  because recent account payments have failed or your spending limit needs to be
  increased." No CI evidence exists for anything after 7 Dec.
- Standard GitHub-hosted runners are free for public repositories, so the billing block
  should not apply now, but this is **unproven until a run starts**. This PR is the first
  test of it.
- The workflow only ran on pushes to the merged `research-workspace` branch and diffed the
  quality gate against the merged `fx-mavi` branch. This change retargets both to `main`.
- **Run 50408573149** (PR #35, head `833332e`, 18 Dec) **started**, so the billing block no
  longer applies:
  - Job "tests, types, edge, build, quality gate": **success**, 23:14:39–23:16:38 UTC. Every
    step passed.
  - Job "local Supabase …": **cancelled at the 45-minute timeout**.
    - `supabase/setup-cli@v1` took 43 minutes (23:14:48–23:57:59). Its tarball download
      logged "Request timeout" after 6 minutes, then retried. The same step took 2 s on 30 Nov.
    - In the remaining time, these passed in CI: start+seed, migration reset 0001→0024,
      Auth/RLS plus the SQL suites, and parity 3 of 4.
    - The job was cancelled during parity, so the browser E2E steps were skipped.
    - "Mocked UI regression" then failed only because Chromium had not been installed. It is
      not a UI defect.
  - Fixes:
    - install CLI 3.2.0 from the release tarball, verified against the SHA-256 in the
      release's `checksums.txt`, with a 5-minute step timeout and curl retries;
    - the mocked step now runs on `!cancelled()` rather than `always()`.
  - The result of the re-run is recorded in PR #35. Until a run passes, the Supabase-job
    evidence is **local only**.

## 4. Local regression baseline on `e86b97f` (manual, not CI)

Run in the audit container (Linux, Bun 1.4.4, local Supabase CLI stack). Manual validation;
it is not a CI result.

| Check                                           | Command                              | Result                                                                                                  |
| ----------------------------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------- |
| Unit / integration                              | `bun test tests`                     | 2,376 pass, 22 skip, 0 fail (exit 0)                                                                    |
| Typecheck                                       | `bun run typecheck`                  | exit 0                                                                                                  |
| Edge typecheck                                  | `bun run check:edge`                 | exit 0                                                                                                  |
| Build                                           | `bun run build`                      | exit 0                                                                                                  |
| Lint / test typing                              | quality gate vs `origin/main`        | ESLint 274 = baseline, `check:tests` 51 = baseline; passed                                              |
| Migrations from empty                           | `stack.sh start`                     | `0000`→`0024` applied, seed ok                                                                          |
| Real Auth + two-user RLS                        | `stack.sh test`                      | 20 pass, 0 fail                                                                                         |
| SQL suites                                      | `stack.sh test`                      | 9 PASS; `advisor_hardening` §3D and `ensure_rls` §3 are known local-environment differences, not passes |
| Rollback parity                                 | `stack.sh parity`                    | 4/4                                                                                                     |
| Research workspace E2E (Chromium, real auth)    | `scripts/e2e/research-workspace.mjs` | 34/34                                                                                                   |
| Strategy Builder E2E (Chromium, real auth)      | `scripts/e2e/strategy-builder.mjs`   | 13/13                                                                                                   |
| Stored-run report / compare / stress (Chromium) | `scripts/e2e/stored-run-report.mjs`  | 7/7 (synthetic runs)                                                                                    |

No regression against the pre-release CI evidence recorded on PR #31.

## 5. Shipped features — what is actually proven

| Feature                            | Implemented      | Tested                                  | Merged | Deployed         | Note                                                                    |
| ---------------------------------- | ---------------- | --------------------------------------- | ------ | ---------------- | ----------------------------------------------------------------------- |
| Strategy Builder V1                | yes              | unit + E2E 13/13                        | yes    | yes (web + 0024) | model-assisted interpretation not extended to staged strategies         |
| Engine 1.5.0 / `@fortaflow/engine` | yes              | unit                                    | yes    | yes              | package not published to a registry                                     |
| Backtesting                        | yes              | unit + stored-run E2E                   | yes    | yes              | server runs do not retain bars (disclosed)                              |
| Stress testing (st-1)              | yes              | unit + E2E                              | yes    | yes              | composite score withdrawn (AC-011.5)                                    |
| Monte Carlo                        | yes              | **none before this PR**; 30 tests added | yes    | yes              |                                                                         |
| Strategy DNA                       | yes              | **none before this PR**; 13 tests added | yes    | yes              | F-1, F-2 fixed on this branch (not merged/deployed)                     |
| Trading journal                    | yes              | unit                                    | yes    | yes              | no browser E2E                                                          |
| Alerts                             | **storage only** | unit                                    | yes    | yes              | saved intents only: no evaluator, scheduler or delivery; see alerts doc |

### Defects found

- **F-1 — Strategy DNA "Trades to recover a trough" is fabricated in some cases.**
  `buildDNAProfile` counts the initial run-up as a recovery and, when it finds none, shows
  `max(3, 2 × longest losing streak)`. Four straight losses display **8**; the sample in
  `tests/analysis/strategyDna.test.ts` displays 2 although equity never regains its peak.
  **Fixed (approved 18 Dec), commit `bb5bc9f`:**
  - `recoveryFromDeepestTrough` returns `recovered` with a measured count, `not-recovered`, or
    `no-drawdown`.
  - The UI shows "Not recovered in this sample" or "No drawdown in this sample". No estimate
    is ever shown.
  - Implemented and tested: 7 regression tests, mutation-checked, browser-checked locally.
    Not merged and not deployed.
- **F-2 — Strategy DNA still uses the withdrawn composite robustness score.** AC-011.5
  removed the score and band from stress testing, but the DNA strengths and weaknesses
  still print "Retains only N% … (overfit risk)".
  **Fixed (approved 18 Dec), commit `bb5bc9f`:**
  - Removed the score, its band, the bullets, the dead `buildStressTest` and the unused
    `stressTestService`.
  - Regression tests assert that none of these returns.
  - Downstream consumers checked:
    - the DNA route is the only UI consumer;
    - production `stress_tests` has 0 rows, so there is no saved output to migrate;
    - the `stress_tests.robustness_score` and `band` columns remain unused. Dropping them
      needs a migration and approval.
  - The unused `src/lib/stress/readiness.ts` has comments that still reference
    `buildStressTest`.
  - Implemented and tested. Not merged and not deployed.
- **F-3 — MetaApi is live in Production.** The `broker` function (v9) provisions MT
  accounts through MetaApi, which the MT5 decision rules out. FFB-134 (PR #34) is the
  replacement. Full investigation: `docs/operations/f3-broker-function-metaapi.md`.
  - One production connection holds a MetaApi account id (status error, never synced).
  - The broker password was sent to MetaApi.
  - The server never enforces investor-only.
  - Nothing has been changed. Removal steps need approval.

## 6. Open stop/target decision (same-bar ambiguity)

**Where:** fill model fm-1 (`src/lib/backtest/engine.ts`, exit reason
`stop-same-bar-as-target`), `docs/quant/costs-and-fill-model.md`,
`packages/engine/README.md` ("pending the owner's approval").

**Question:** when one bar's range touches both the stop and the target, which filled first?
OHLC bars do not record the order.

**Current behaviour (shipped):** the stop is assumed. Recorded per trade and shown in the
trade log as "Stop (bar also hit target)".

| Option                                                                              | Effect                                                                                                                          |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| A. Stop first (current)                                                             | Conservative; never overstates results. Biased against wide-target strategies on high timeframes.                               |
| B. Target first                                                                     | Optimistic; can turn losing strategies profitable on paper. Not recommended.                                                    |
| C. Resolve from a lower timeframe, fall back to A                                   | Most accurate where lower-timeframe data exists; needs the data, costs more compute, and changes results (engine version bump). |
| D. Open-proximity heuristic                                                         | Arbitrary; hard to explain.                                                                                                     |
| E. Keep A and report a sensitivity band (count of ambiguous trades, result under B) | Keeps results honest and shows how much depends on the assumption.                                                              |

**Recommendation:** approve A as the default and add E. Consider C later, once
licensed lower-timeframe data exists. The quantitative brief, with affected trade counts and
metric impact, is in `docs/quant/same-bar-decision-brief.md`. **The owner's decision is
pending. The rule is unchanged.**

**Affects:** backtests and everything derived from them (stress, Monte Carlo, DNA, the
future planned-versus-actual comparison). It does not affect live signals or alerts. It
blocks nothing today, because A is already shipped and disclosed. It must be settled before
the planned-versus-actual work states a gap between backtest and actual results.

## 7. Unmerged work to preserve

Every branch below has commits that are not on `main`. None should be deleted.

| PR                | Branch                                       | Commits not on `main` | State                                                                                                                                                             |
| ----------------- | -------------------------------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #34               | `…-mt-gateway`                               | 4                     | FFB-134 MT5 managed gateway; migration 0025 local only; not proven on a real terminal                                                                             |
| #33               | `…-mavi-ffb106`                              | 3                     | MAVI provider ledger and rights matrix                                                                                                                            |
| #32               | `…-mavi-ffb105`                              | 2                     | MAVI canonical instrument contract                                                                                                                                |
| #30               | `…-strategy-builder-v1`                      | 1                     | docs-only head; the code is on `main`                                                                                                                             |
| #29, #23          | `…-r16-edge-fix`, `…-market-data-owner-gate` | 41, 40                | R-16 market-data rights narrowing; not deployed (Production `market-data` is v9)                                                                                  |
| #20               | `…-cors`                                     | 13                    | exact-origin CORS                                                                                                                                                 |
| #17               | `…-auth-gate`                                | 3                     | auth UI gate                                                                                                                                                      |
| #16, #15          | `…-ffb090`, `…-ensure-rls`                   | 12, 8                 | content landed through 0020/0021; remaining commits are runners and evidence docs                                                                                 |
| #14               | `…-ci`                                       | 3                     | hard lint gates (removes the baseline ratchet)                                                                                                                    |
| #12               | `…-qa-harness`                               | 11                    | staging two-tenant QA harness                                                                                                                                     |
| #21, #22, #24–#26 | VIE / personal-data / FFB-131 branches       | 16–79                 | The release commit says #21, #22, #26 are merged, but these branches still have commits not on `main`. Whether they are superseded or still needed is unresolved. |
| #18, #19, #13     | sprint-03, spr-04, docs reconciliation       | 37, 0, 2              | #19 is fully on `main`                                                                                                                                            |

#32, #33 and #34 target branches that are now merged into `main`. They should be retargeted
to `main` (by merging `main` into them, not by rebasing) before review.
