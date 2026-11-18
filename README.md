# FortaFlow

### Analyze. Test. Evolve.

FortaFlow is being built as a crypto and forex strategy-research platform. Its purpose is to help traders turn trading ideas into explicit rules, evaluate those rules against historical market data, inspect the results, and connect research with a trading journal.

> **Project status — 19 November 2026**
>
> The repository contains substantial application and Quant Engine implementation, but the MVP has **not passed full release acceptance**. Do not interpret a source module, a passing unit suite, or a READY hosting deployment as proof that a complete user workflow is accepted. Commercial historical-data rights, saved-run reproducibility, instrument-correct money calculations, execution-cost configuration, evidence integrity, and authenticated Staging acceptance remain open.
>
> The latest full source/documentation reconciliation is recorded in the [18 November 2026 audit](https://app.notion.com/p/41c1ae148ede81b9a138d0ada580449c). A final verification addendum is being recorded for 19 November 2026.

---

## Product scope

The current MVP is a **research and validation product**, not an automated execution terminal. Its intended core workflow is:

**Strategy idea → structured rules → historical backtest → result review → comparison and iteration → journal**

MVP scope covers crypto/forex strategy research and validation plus manual and CSV trade-journal workflows. The MVP does **not** place, modify, or close live orders. Read-only broker/MetaTrader connectivity is a separate, conditional integration and must not be represented as accepted until its Staging end-to-end tests pass. MT4/MT5 EA export and connected execution are separate future tracks with their own explicit safety and release gates.

## Current implementation and acceptance status

The following distinctions are important. “Present in source” does not mean “fully wired”, “verified in Staging”, or “ready for customers”.

| Area | Current evidence | Acceptance position |
| --- | --- | --- |
| Strategy authoring | Strategy routes, editable condition-builder UI, clarification UI, and chart-image import surfaces are present in source. | Partial. The current text parser is deterministic pattern/keyword extraction; it is not a general-purpose LLM interpreter. Explicit rule confirmation and edge-case UAT remain open. |
| Quant Engine | A deterministic TypeScript backtesting engine, trade outputs, metrics, diagnostics, and tests are present. | Partial. Quant review and full end-to-end acceptance remain open. The TypeScript engine remains the MVP's numerical authority; AI must not invent financial values. |
| Charts and results | Price/result charting and backtest result views are present in source. | Partial. Saved runs do not yet preserve an immutable copy or retrievable fingerprinted snapshot of the exact candle inputs used; charts that fetch history again cannot prove an exact replay. |
| Historical market data | Binance public REST and Yahoo chart adapters are present. | Blocked for commercial/customer use until written data rights cover the intended dataset, display, staging/test users, retention, replay, export, and redistribution. A working endpoint is not a commercial data licence. |
| Risk sizing and costs | Instrument defaults, sizing logic, and some engine-level cost assumptions exist. | Partial. A complete versioned contract/tick-value/lot-step/currency-conversion model and end-to-end user-configured spread, commission, and slippage are not accepted. Forex money figures must not be treated as broker-grade until these gates pass. |
| Strategy versions and saved results | Strategy snapshots and saved backtest/trade records exist. | Integrity acceptance is open. The 19 November verification reconfirmed that authenticated owners can still update/delete their own version and result records through the Data API. Do not describe these records as tamper-resistant evidence yet. |
| Journal | Manual journal and CSV import code are present. | Partial. Exact strategy-version attribution, provenance/correction history, and full import idempotency/timezone acceptance remain open. |
| Alerts and live monitoring | Alert intent/status and related UI/service code are present. | Not accepted as live alerting. A scheduled market-condition evaluator is not currently demonstrated end-to-end. |
| AI assistant | The current MVP default is the existing Anthropic integration (Claude Sonnet 5). | Explanatory and research assistance only. Deterministic backend calculations remain authoritative for returns, risk and other numeric outputs. |
| Broker / MT5 connector | Read-only connector source and backend functions exist. | Not accepted as a shipped integration. Authenticated pairing, ingestion, freshness, reconnect, tenant isolation and Staging browser evidence remain outstanding. It is not a live-order execution path. |

## Product vision (not a claim of current release readiness)

The longer-term product direction includes deeper Strategy Intelligence, statistical strategy DNA, richer comparison, continuously monitored market conditions, more automated journal workflows, and AI-assisted research. These are roadmap capabilities and should be labelled as planned or conditional until their individual requirements and release evidence pass.

## Architecture and technology

- **Application:** TanStack Start, React, TypeScript, Vite.
- **Backend:** Supabase Postgres, Auth, Storage and Edge Functions.
- **Hosting:** Vercel.
- **Quantitative engine:** deterministic TypeScript modules and tests.
- **AI:** existing Anthropic/Claude integration is the current MVP baseline; no unverified model ID or second-provider requirement should be introduced.
- **Development and validation:** Bun scripts, TypeScript checks, ESLint, and unit/integration/hosted acceptance suites.

## Release and safety boundaries

FortaFlow is not ready for a public MVP, paid/commercial backtesting, or a broad beta based on the current evidence.

Before widening access, the release gates include:

1. Written commercial rights for the actual market-data products, including any staging and tester use.
2. Immutable strategy-version and finalized-run evidence, with a secure server-authoritative write lifecycle.
3. Retention of the exact backtest input dataset or an immutable, verifiable replay source.
4. Complete instrument metadata, currency-correct sizing, and trader-configurable execution costs.
5. Authenticated two-tenant Staging browser and Storage API acceptance, plus correct Staging Auth and Edge Function configuration.
6. Executed test, typecheck, lint, edge-check and build results tied to an exact commit, followed by the approved BTCUSDT and EURUSD golden paths.

No release gate should be marked complete from source presence alone. Production database, Auth, Edge Function and secret changes require their own controlled approval; Staging verification comes first.

## Live deployment

**FortaFlow:** https://fortaflow-ai-trader.vercel.app

A READY Vercel deployment establishes hosting/build status only. It does not establish product, security, quantitative, data-licensing or authenticated end-to-end acceptance.

## Documentation

The canonical product requirements, roadmap, acceptance criteria, risk register, backlog and implementation evidence live in the FortaFlow Notion workspace. The 18 November audit above is the current cross-reference for the reviewed main commit; check for a newer dated addendum before relying on this README as a release-status record.

---

### Analyze. Test. Evolve.

FortaFlow is being built to help traders move from **ideas to evidence, evidence to insight, and insight to better strategies**.
