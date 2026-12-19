# Phase 2 redesign — QA screenshots

Evidence for the Phase 2 UI redesign pull request. These files live under `docs/`, are not
imported by the app and are not served by it.

## How they were taken

- **Backend:** the official local Supabase stack (`scripts/local-supabase/stack.sh`), real
  Auth, Postgres, RLS and migrations, signed in as the local seeded user `trader.a`. No
  Staging or Production project was contacted.
- **Data:** local seed data only (`seed.mjs`, `scripts/e2e/seed-stored-runs.ts`,
  `scripts/e2e/seed-showcase.ts`). Strategy names, runs and figures are synthetic test
  fixtures, **not** trading results. "Price source: Synthetic EUR/USD (local E2E)" on the
  compare page says so.
- **Market data:** edge functions do not run locally (they answer 503). For the backtest
  results trade chart and the stress test only, the browser's market-data request was
  intercepted and answered with synthetic bars so those panels could render. Nothing else
  was intercepted.
- **Integrations (screens `52`–`58`, `64`–`66`):** the `integrations` edge function is
  **mocked** in the browser (`scripts/e2e/fixtures/integrations-mock.mjs`). The exchange,
  broker and MetaTrader 5 connections, accounts, balances and sync jobs on those screens are
  synthetic responses, not a real provider. The two MetaTrader 4 / cTrader cards on
  `/accounts` are rows inserted into the **local** `broker_connections` table.
- **Personal data (`59`, `67`):** the real app; files would stay in the browser's
  IndexedDB. These shots show the empty library and the import form's validation message;
  the populated flow is covered by `scripts/e2e/personal-data.mjs` (19/19).
- **Browser:** Playwright Chromium, full-page captures at 1440 px (desktop), 768 px
  (tablet) and 390 / 375 px (mobile), downscaled to at most 1200 px wide and saved as JPEG.

## Index

| File                               | Screen                                                             |
| ---------------------------------- | ------------------------------------------------------------------ |
| `01`–`16`                          | Redesigned screens, desktop, dark                                  |
| `11-compare-ids-link-desktop`      | Compare opened from a `?ids=` link holding one unknown id          |
| `19-compare-tied-rows-desktop`     | Compare: level values marked "tied", firm leader crowned           |
| `19b-compare-not-ranked-desktop`   | Compare: a run with no trades, so nothing is ranked or marked best |
| `17-copilot-desktop`               | Copilot: conversation thread with a failed reply, context rail     |
| `18-journal-new-desktop`           | New journal entry: numbered sections and sticky trade summary      |
| `50-alert-new-desktop`             | New alert: setup split into IF/AND conditions, monitor warning     |
| `51-journal-import-review-desktop` | Journal import: stepper, matched columns, review counts            |
| `52-accounts-desktop`              | Accounts: exchanges section, account cards, "Add an account"       |
| `53`–`56`                          | Connect flow: provider, credentials, accounts, first sync (mocked) |
| `57-connection-detail-desktop`     | Connection detail: header actions, sections, facts rail (mocked)   |
| `58-connection-detail-failed-read` | Connection detail when the read fails: alert and retry             |
| `59-personal-data-desktop`         | Personal data: library, numbered import, privacy rail              |
| `60`–`67`                          | Phase 3 screens at 390 px                                          |
| `20`–`23`                          | Mobile (390 / 375 px)                                              |
| `30`–`32`                          | Light theme (desktop and tablet)                                   |
| `40`–`42`                          | **Before**: the same screens on `main` (`e86b97f`), for comparison |
