# ADR — MAVI canonical instrument and typed-observation contract (FFB-105)

**Date:** 27 Nov 2026.

**Status:** accepted for implementation in a Draft PR. It is not merged and not deployed. It is pending owner review, as FFB-105's "Next verification" asks for approval of the logical contract and fixtures.

**Scope:** EURUSD, XAUUSD and XAGUSD only. The contract is read-only and research-only.

**Code:** `src/lib/mavi/`. **Tests:** `tests/mavi/` (78). Traceability: [ffb-105-traceability.md](ffb-105-traceability.md).

## 1. Decision

MAVI gets **one** versioned contract module, `src/lib/mavi`, with two version tags:

| Contract           | Version tag  | Defines                                                                                                                 |
| ------------------ | ------------ | ----------------------------------------------------------------------------------------------------------------------- |
| Instrument         | `mavi-ic-1`  | `MaviInstrument`, `defineMaviInstrument`, `MaviRegistry` (effective-dated), `maviInstrumentId`                          |
| Market observation | `mavi-obs-1` | `MaviObservation`, seven measure types, seven observation states, `buildObservation`, storage/engine/display boundaries |

- This module is the only definition of a MAVI instrument or observation.
- Conversions (`conversions.ts`), reference mappings (`references.ts`) and source-field classification (`sourceSemantics.ts`) consume it. None of them redefines it.
- No database schema, migration, Edge Function, provider port or UI is added. Persistence and UI wiring are later items (§7).

## 2. Canonical identity

The identity is the **full tuple**, never a ticker:

```
mavi | sourceId | venueId | serverId or "-" | productType | venueInstrumentId | contractMonth or "-"
e.g. mavi|mt5|broker:example|example-live01|broker_cfd|XAUUSD|-
     mavi|cme_globex|comex|-|futures|GCZ6|2026-12
```

- **Same symbol, different broker server, vendor or venue = different instruments.** `XAUUSD` on two MT5 servers, and Market History's SWFX `XAUUSD`, are three identities. `candidatesForSymbol` lists every candidate and never picks one.
- **Broker identity is mandatory for broker CFDs**: the broker and the exact server. Two servers of one broker can carry different contract sizes.
- **Nothing is inferred from a name.** Contract size, tick, quantity limits, session and expiry are explicit inputs. Each carries `provenance`: `verified`, `unverified` or `synthetic`, plus a `ref`.
- A broker contract size can be marked `verified` only when its reference is the broker's own specification (MT5 symbol properties or the broker's contract sheet).
- **Effective dating.** Each identity has non-overlapping versions over `[effectiveFromMs, effectiveToMs)`.
  - `resolve(id, t)` returns the version in effect at `t`, or `null`. It never returns the nearest version.
  - A broker changing XAUUSD from 100 oz to 10 oz per lot is two versions of one identity.
  - A renamed symbol (a new `venueInstrumentId`) is a **new identity**. Linking it to its predecessor needs an explicit reference mapping, which is not built yet (§7).
- **Unsupported contracts are representable but fail closed.** `contractType: "unsupported"`, inverse futures, quanto settlement and unknown fields all throw at use (`requireSupportedContract`, `futuresNotional`).

## 3. Provider/venue instruments versus the broker-facing instrument; futures versus spot/CFD

| Product type | Venue kind                   | Examples                                                                 | Quantity unit        |
| ------------ | ---------------------------- | ------------------------------------------------------------------------ | -------------------- |
| `broker_cfd` | `broker`                     | the user's MT5 EURUSD/XAUUSD/XAGUSD                                      | lots                 |
| `venue_spot` | `venue` / `vendor_reference` | an FX venue's EURUSD; Market History SWFX XAUUSD (a vendor's CFD quotes) | base units / troy oz |
| `futures`    | `exchange`                   | CME 6E; COMEX GC, MGC, SI, SIL (per contract month)                      | contracts            |
| `otc_report` | `otc_report`                 | aggregated OTC turnover reports                                          | notional             |

- **Broker, venue and futures instruments never merge.** A futures contract is a _reference_ for a broker instrument, through a `ReferenceMapping`:
  - `relation`: `futures_reference` or `venue_reference`;
  - `basis`: `futures_vs_spot` or `venue_vs_broker`;
  - `permittedUse`: `activity_confirmation_or_divergence_only`.
- **Validation rejects:**
  - a reference to a different base/quote;
  - mixing GC and MGC (or SI and SIL) in one mapping;
  - a futures reference that isn't a futures contract;
  - a self-reference.
- **The basis is preserved, not netted away.** Series keys stay per instrument × measure × unit (`seriesKey`). A mapping cannot produce a merged series, and futures contracts are never presented as global spot volume.

## 4. Typed observations

- An observation attaches to **one resolved instrument version**. `buildObservation` rejects a mismatch of instrument, source, provider, venue or product, and a futures contract count whose multiplier is not the one in effect.
- **Seven measure types**, each with its meaning, permitted interpretation, units, window shape and applicable products:
  - `EXECUTED_TRADE_VOLUME`;
  - `VENUE_TRADE_FLOW`;
  - `BROKER_TICK_ACTIVITY`;
  - `QUOTE_ACTIVITY`;
  - `ORDER_BOOK_DEPTH` (point);
  - `OPEN_INTEREST` (point);
  - `AGGREGATED_TURNOVER` (needs a notional currency).
  - There is no generic "volume".
- **Seven states:** `measured`, `measured_zero`, `missing`, `unavailable`, `stale`, `invalid`, `partial`.
  - A measured `0` is refused unless the source asserts it (`measured_zero`).
  - Missing, unavailable and invalid carry `null`.
  - Coverage shortfall downgrades to `partial`; age beyond `maxAgeMs` downgrades to `stale`.
- **Metadata on every observation:**
  - source field and semantics basis;
  - event, provider-send, receive and processed timestamps, with timestamp quality;
  - coverage and freshness;
  - licence status and entitlement id;
  - source and schema versions.
- **MT5 rules:**
  - `tick_volume` is only `BROKER_TICK_ACTIVITY`.
  - `real_volume` is never tick activity. It is `EXECUTED_TRADE_VOLUME` only with `semanticsBasis: "validated_fixture"` for that broker × symbol × timeframe.
  - Unknown MT5 fields are refused.
- **Side:** buy/sell is aggressor side only with `aggressorAvailable`, a documented classification and an evidence reference. Otherwise the side values are refused.
- **Licence:** only `approved_personal`, `approved_commercial` or `synthetic_only` are admitted. `synthetic_only` is allowed only for `synthetic:*` providers, so a real provider cannot be passed off as a fixture.
- **Boundaries keep the states apart:**
  - `toStored`/`fromStored`: a lossless serialisation boundary. Not a database table.
  - `toEngineValue`: only measured and measured_zero become numbers; every other state is `usable:false` with a reason.
  - `describeObservation`: a display label per state and measure.
  - `comparabilityProblems`: refuses to compare across instrument, measure, unit, window or session calendar.

## 5. Versioning

- `mavi-ic-1` and `mavi-obs-1` are stamped on every instrument and observation.
- `fromStored` refuses an unknown schema version.
- A breaking change gets a new tag and an explicit upgrade function. A record is never reinterpreted in place.
- `symbolMapVersion` (the mapping from source symbol to identity) and `specVersion` (the metadata snapshot) are separate per-instrument versions. A spec change is a new effective-dated version (§2).

## 6. Compatibility with existing contracts

| Existing contract                                                                                        | Relationship                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Crypto VIE** (`src/lib/vie`: venues, products, events, quality states, entitlements)                   | **Unchanged** (AC-13; diff is empty). MAVI imports VIE's `decimal`, `entitlements` and `events` read-only (a test enforces that). New decimal operations live in `mavi/decimalMath.ts`, not in `vie/decimal.ts`. The 7-day baseline and crypto scope are untouched.                                                                                                                                                                                                                                                                              |
| **VIE FX pair identity** `fx_otc:fx_spot:EURUSD` ([mavi-fx-foundation.md](../vie/mavi-fx-foundation.md)) | Stays as the identity for **personal, pair-level FX bar files** whose source contract is unknown. It has no broker, server, lot size or venue, so MAVI observations never attach to it. To use such data under MAVI, an explicit mapping to a MAVI instrument is needed once the source is known. That mapping is not built, and no automatic promotion happens. `classifyVieVolume` maps VIE `VolumeSemantics` to MAVI measure types (`traded`→executed, `quoted_size`→depth, `tick_volume`→broker tick or quote activity, `none`→unavailable). |
| **Backtest registry ir-1 / sizing sz-1** (`src/lib/backtest/instruments.ts`)                             | **Unchanged** (diff is empty). ir-1 stays the backtest's sizing convention: 100,000 per FX lot, labelled "convention", not a broker sheet. MAVI does not feed sizing, and ir-1 is never treated as a broker's contract. Moving backtests onto MAVI broker specs is a separate, later decision.                                                                                                                                                                                                                                                   |
| **Market History adapter** (`src/lib/vie/providers/marketHistory.ts`)                                    | Unchanged. `MARKET_HISTORY_FIELDS` classifies its columns for MAVI: FX `volume` = quoted size (depth), `trade_count` = quote activity, `fx/history` volume unavailable, `commodities/global` `volume` = quoted volume with `vendor_statement` basis. None is executed volume.                                                                                                                                                                                                                                                                    |

## 7. Not in this decision (dependency-ordered follow-ups)

1. **Owner approval** of this logical contract and its fixtures (FFB-105 "Next verification").
2. **FFB-106:** provider rights and exact specs.
   - **Done in FFB-106 (30 Nov):** CME/COMEX contract size, quotation, tick and tick value, session, listing and termination rules were read on CME's pages and are now `verified` in `REFERENCE_PRODUCTS`. Concrete last-trade dates stay `unverified` (no holiday calendar).
   - Record commercial rights before any adapter.
3. **Broker specs:** the user's actual MT5 server symbol properties. All broker fixtures here are synthetic.
4. **Persistence:** a table/schema for observations. It needs a separately approved migration; none is added here.
5. **Engine and UI wiring:** Strategy Builder predicates (FFR-091), explorer and labels.
6. **Symbol-rename successor mappings** between identities.
7. **Holiday calendars:** not modelled. Sessions cover timezone and trading-day start only.

## 8. Addendum — FFB-106 qualification ledger (30 Nov 2026)

`src/lib/mavi/qualification.ts` adds a **qualification ledger**: provider × product × instrument × venue × dataset × channel, with a per-operation rights state and dated evidence. It deliberately **is not** an entitlement system:

- It reuses VIE's `OPERATIONS` vocabulary.
- It has no conversion to a `vie/entitlements` record, and no runtime module imports it (a test enforces this).
- The runtime gate stays the VIE entitlement registry, which denies by default.

Its measure semantics are this contract's `MEASURE_TYPES`. See [ffb-106-provider-qualification.md](ffb-106-provider-qualification.md).
