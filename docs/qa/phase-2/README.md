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
- **Browser:** Playwright Chromium, full-page captures at 1440 px (desktop), 768 px
  (tablet) and 390 / 375 px (mobile), downscaled to at most 1200 px wide and saved as JPEG.

## Index

| File                                  | Screen                                                             |
| ------------------------------------- | ------------------------------------------------------------------ |
| `01`–`16`                             | Redesigned screens, desktop, dark                                  |
| `11-compare-ids-link-desktop`         | Compare opened from a `?ids=` link holding one unknown id          |
| `19-compare-tied-rows-desktop`        | Compare: level values marked "tied", firm leader crowned           |
| `19b-compare-not-ranked-desktop`      | Compare: a run with no trades, so nothing is ranked or marked best |
| `17-copilot-styling-only-desktop`     | Copilot — shared styling only, layout unchanged                    |
| `18-journal-new-styling-only-desktop` | New journal entry — page header and panel styling only             |
| `20`–`23`                             | Mobile (390 / 375 px)                                              |
| `30`–`32`                             | Light theme (desktop and tablet)                                   |
| `40`–`42`                             | **Before**: the same screens on `main` (`e86b97f`), for comparison |
