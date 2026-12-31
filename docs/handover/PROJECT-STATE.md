# Project state

FortaFlow turns a trading idea into versioned rules, tests them on historical prices with every cost stated, and compares the result with the trader's journal and connected accounts. It does not trade.

## How it is built

```mermaid
flowchart LR
  subgraph Independent[Works on its own]
    WEB[Website on Vercel]
    LOCAL[Personal data page: files stay in the browser]
    BT[Backtest engine, runs in the browser]
  end
  WEB --> BT
  WEB --> LOCAL
  WEB --> AUTH[Supabase Auth]
  WEB --> DB[(Postgres with row security)]
  WEB --> IMG[Storage: journal-images]
  WEB --> F{Edge functions}
  F --> MD[market-data] --> P[Binance and Yahoo]
  F --> AI[coach, chart-vision, strategy-interpret] --> AN[Anthropic]
  F --> INT[integrations] --> EX[Binance, Bybit, OKX, Kraken, Coinbase]
  F --> BR[broker] --> CT[cTrader]
  PC[Connector on the trader's PC] --> CON[connector function] --> DB
  PC --> MT[MetaTrader 5]
  INT --> DB
  BR --> DB
```

| Part           | Where                                      | Notes                                                                                          |
| -------------- | ------------------------------------------ | ---------------------------------------------------------------------------------------------- |
| Website        | `src/`, TanStack Start, Vite, Bun 1.4.4    | Routes in `src/routes`, services in `src/lib/services`                                         |
| Engine         | `src/lib/backtest`, `src/lib/stress`       | Runs in the browser. There is no backtest queue                                                |
| Local research | `src/lib/vie`                              | Imports price files into the browser, checks rights, runs a personal backtest. Used by `/data` |
| Functions      | `supabase/functions`                       | Deno. See `WORKER-INVENTORY.md`                                                                |
| Database       | `supabase/migrations`, `supabase/rollback` | 0001 to 0034, no 0025 here (it is in #34)                                                      |
| Connector      | `connector/`                               | Python, Windows, official MetaTrader5 package, read-only                                       |
| Release tools  | `scripts/ops`                              | Backup, restore, migrations, drills                                                            |

More detail: `docs/integrations/architecture.md`, `docs/integrations/metatrader.md`, `docs/quant/`, `docs/strategy-builder-v1.md`. `docs/mvp-implementation-map.md` is history: it was written before the MVP was built.

## What is live

| Where     | Live                                                                                                                                                     | Not live                                             |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Website   | `main` at `c33cd09` (23 December 2026), Vercel project `fortaflow-ai-trader`                                                                             | Everything in #35                                    |
| Database  | Supabase `mviixxdgkwjbkqnsozkr`: 25 rows in the migration ledger, latest 0024                                                                            | 0026 to 0034                                         |
| Functions | connector v5, integrations v7, broker v10, coach v7, chart-vision v3, market-data v9, strategy-interpret v1                                              | `account-data`, `vie-alerts`, and all newer versions |
| Backup    | **None.** The free plan has none and the manual one has never been made                                                                                  |                                                      |
| Staging   | **None.** The old project no longer exists. By their comments, the Vercel preview settings still point to it, so sign-in on a preview will probably fail | Read 31 December, not tried                          |

## Features

| Area                                                                          | Status                                                                                     |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Sign-up, Strategy Builder, versions, backtests, stress, Monte Carlo, compare  | Deployed                                                                                   |
| Journal, analytics, exchange and cTrader connections, AI coach, chart reading | Deployed. No real cTrader or MetaTrader account has been proven end to end by us           |
| Personal data (VIE v1, FFB-092 and FFB-131)                                   | Deployed at `/data`. **Older notes saying it is not connected to the interface are wrong** |
| Journal attribution (SPR-08), volume alerts (FFR-070)                         | Merged, switched off. Their migrations 0026 and 0027 are not applied                       |
| Run reliability, export, deletion, measurement (SPR-09)                       | Tested, in #35                                                                             |
| MetaTrader 5: disconnect stops the computer at once                           | Tested, in #35                                                                             |
| Strategy DNA corrections, same-bar notice                                     | Tested, in #35                                                                             |
| Sign-in check of the three AI functions                                       | Tested, in #35                                                                             |
| Ordinary alerts                                                               | Saved only. Nothing watches the market, and the app says so                                |
| MAVI (forex and metals volume)                                                | Drafts #32 and #33. Needs broker details from the owner                                    |
| MetaTrader gateway run by FortaFlow                                           | Draft #34. Needs a Windows host                                                            |
| Strategy Passport, Event Intelligence                                         | Not started                                                                                |

## Documents outside this repository

The product documents are in Notion under **"FORTAFLOW — Product Doc"**: 01 Product & Scope, 03 Engineering & Governance (security, risk register, data governance), 04 Delivery, QA & Evidence (backlog `FFB-…`, sprint registry `SPR-…`), 05 Commercial, and an archive. The new account needs the owner's Notion connection. Where Notion and the code disagree, the code shows what is true and Notion what was wanted. `docs/operations/spr-09-proposed-notion-updates.md` lists updates that were proposed and not made.
