# MAVI FX foundation and rights-aware provider adapters (24 Nov 2026)

> **27 Nov 2026:** MAVI's canonical instrument and typed-observation contract (FFB-105) is defined in [docs/mavi/canonical-contract.md](../mavi/canonical-contract.md). The `fx_otc:fx_spot` pair identity below is unchanged. It remains the identity for personal, pair-level FX files, and MAVI observations do not attach to it (ADR §6).

Status: **Draft PR, personal and device-local only.** It is not merged and not deployed, and no live provider ingestion is enabled. It builds on PR #26 (`d72eb91`).

## Domain model

- **FX spot is first-class.** Venue `fx_otc` plus product `fx_spot` gives the identity `fx_otc:fx_spot:EURUSD`.
  - Crypto products can never use `fx_otc`, and FX can never use a crypto venue; both are rejected at definition time.
  - The data source (a provider or a user file) lives in provenance, not in the pair identity.
- **Pairs** (`src/lib/vie/fx.ts`):
  - canonical six-letter ISO-4217 codes, with a validated currency set;
  - class: major (the seven USD majors), minor (other G10 pairs) or exotic;
  - pip 0.0001 (0.01 when JPY is the quote currency), pipette = pip / 10, price decimals 5 (JPY 3);
  - display form `EUR/USD`.
- **Provider symbols** map only through explicit per-provider tables. `EUR/USD` and `EURUSD=X` are not canonical and are refused. Yahoo has no table (it is excluded).

## Data semantics (never collapsed)

| Field         | Meaning                                                                                               |
| ------------- | ----------------------------------------------------------------------------------------------------- |
| `priceSide`   | `trade` (exchange prints), `bid`, `ask` or `mid`. FX files must declare one; crypto bars are `trade`. |
| `baseVolume`  | Traded base units (crypto only).                                                                      |
| `quoteVolume` | Quoted size (e.g. Dukascopy FX).                                                                      |
| `tickVolume`  | Price-update count. It is never treated as volume.                                                    |
| volume `none` | Every volume field is null.                                                                           |

**Rules:**

- "Not provided" is always null, never 0.
- FX may not claim traded volume.
- A strategy that reads volume is refused on data without traded volume, so the bridge's placeholder zero is never evaluated.

## Time and sessions

- Every timestamp is UTC.
- The FX week runs from **Sunday 17:00 to Friday 17:00 America/New_York**, computed with `Intl`. It is DST-correct (22:00 UTC in winter, 21:00 UTC in summer) and tested on both sides of the change.
- Missing bars inside the closure are counted as **expected market closures**; others are **genuine gaps**. Crypto gaps are always genuine.
- **Not modelled:** holidays, venue maintenance windows, provider-specific session overrides.

## Engine integration and execution assumptions

- There is no second backtester. FX bars pass through the VIE bridge into the existing `runBacktest`, whose instrument spec already prices FX by pip (forex 0.0001; forex-jpy 0.01).
- Each run records the applied cost model (asset class, pip, spread, slippage, commission, precision), the price side, the engine version, start and completion, closures versus genuine gaps, and an input digest.
- Each run also records a **not modelled** list:
  - bid/ask execution;
  - swap/rollover financing;
  - lot/contract specification;
  - for bid- or ask-only data, the note that the configured spread approximates the other side.

## Importer reliability

- Strict CSV quoting; a UTF-8 BOM is accepted (fixes a regex bug).
- Explicit timestamp units.
- Rows are validated in 5,000-row chunks, with progress reporting and `AbortSignal` cancellation. A cancelled import saves nothing.
- An identical file for the same instrument and interval is refused rather than duplicated.
- **Superseded (research-workspace milestone):** imports now stream into the research store with measured, configurable limits (200 MB / 2,000,000 rows for CSV; JSON stays at 50 MiB, parsed whole). See [research-store.md](research-store.md). The in-memory importer keeps its 50 MiB / 250,000-row limits.

## Provider adapters

- **Contract** (`providers/contract.ts`): the rights check comes first, then the network through an injected `ProviderFetchPort`, then normalisation.
  - **No fetch port exists in this build, so live ingestion is disabled.**
  - Retries apply only to 429 and 5xx responses, and honour Retry-After.
  - There are no fallback providers.
- **Market History adapter:**
  - Covers datasets crypto/spot, crypto/perps (Binance and Bybit), fx/global, fx/crosses and fx/history, each with its own price, volume and tick semantics.
  - The payload field names are **assumed** from public docs and the provider's emails; they must be verified against a live response before a port is added.
  - Coverage is labelled `provider_statement`. Unknown per-instrument coverage stays unknown (`meets: null`).
  - The 10, 5 and 2.5-year tiers apply to every category alike.
- **Rights:**
  - P3A–P3C (crypto) are approved for personal use.
  - **P3D (FX) is `pending_review`, so FX ingestion is denied.**
  - Commercial use: none.

## Browser verification

`scripts/e2e/personal-data.mjs` drives the real app in Chromium against **stubbed** Supabase Auth/REST. It is not hosted acceptance.

**Result on 24 Nov 2026:** 19 of 19 scenarios passed.

- Sign-in and the signed-out redirect.
- Crypto and FX import, the validation report, explicit save, and duplicate refusal.
- Rejections: malformed CSV, a missing column, a non-CSV file, an oversized file, an unsupported pair.
- FX backtest with provenance.
- Persistence across reload and navigation.
- User B isolation on a shared device.
- Delete.

**Known limitation:** device-local storage is filtered by owner in the app, but the browser's IndexedDB is not isolated or encrypted per user. Another user of the same browser profile could read raw records with developer tools. There is no account-level sync and no server-side ownership enforcement.
