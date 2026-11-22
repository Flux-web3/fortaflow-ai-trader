# SPR-20 / FFB-092 — VIE canonical instrument, event and adapter contract (proposal v0)

Status (22 Nov 2026): **proposal for review; not implemented.** It's blocked by the Phase 0 gate (see `spr20-provider-rights-matrix.md`). No VIE code, migration, function or provider activation exists or is claimed. When Phase 0 passes, this becomes `src/lib/vie/contracts/v1` with the tests in §7.

## 1. Relationship to existing code (reuse, no second system)

| Existing                                                                                                                            | What it is                                                                                                            | Decision                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/marketData/types.ts` `Candle` = `[openTime, o, h, l, c, volume]`; `supabase/functions/market-data` (Binance klines, Yahoo) | historical-bars POC for backtests; `volume` is **base-asset** volume; quote volume and taker-buy fields are discarded | **unchanged.** FFB-092 forbids changing it without an impact assessment. VIE gets its own versioned contract module. A future adapter may map klines into the VIE contract, never the reverse. |
| `market-data/symbols.ts` `resolveSymbol` / `ProviderId`                                                                             | backtest symbol resolution (`binance`, `yahoo`)                                                                       | not reused for VIE identity: it's instrument-string based and venue-implicit. VIE identity is venue-qualified (§2).                                                                            |
| TypeScript Quant Engine (`src/lib/backtest`)                                                                                        | sole numerical authority                                                                                              | turnover, baselines and statistics stay in TypeScript; no new engine, no AI arithmetic                                                                                                         |
| Zod (project standard)                                                                                                              | runtime validation                                                                                                    | contracts ship as Zod schemas plus inferred types                                                                                                                                              |

No new infrastructure (database, queue, Redis or worker) is part of SPR-20.

## 2. Instrument identity

```ts
type VenueId = "binance" | "bybit" | "okx"; // grows only by reviewed contract change
type ProductType = "spot" | "linear_perpetual" | "inverse_perpetual";
type ContractStatus = "supported" | "unsupported"; // inverse_perpetual => unsupported (MVP)

interface CanonicalInstrument {
  id: string; // `${venue}:${productType}:${venueInstrumentId}`; never a bare ticker
  venue: VenueId;
  productType: ProductType;
  venueInstrumentId: string; // exactly as the venue publishes it (e.g. "BTCUSDT")
  baseAsset: string; // "BTC"
  quoteAsset: string; // "USDT"
  settlementAsset: string; // spot: quote; linear: e.g. "USDT"; inverse: base
  contractMultiplier: Decimal | null; // null for spot; required for perpetuals
  quantityUnit: "base" | "contracts";
  priceDecimals: number;
  quantityDecimals: number;
  tickSize: Decimal;
  minQuantity: Decimal;
  notional: "price_x_quantity" | "price_x_quantity_x_multiplier" | "unsupported";
  symbolMapVersion: string; // version of the venue→canonical map used
  metadataVersion: string; // effective metadata snapshot (versioned, dated)
  effectiveFrom: string; // ISO-8601
  status: ContractStatus;
}
```

Rules:

- BTCUSDT on Binance and on Bybit are two instruments, and so are Spot and perpetual on the same venue. `id` includes venue and product.
- An unknown venue symbol is **rejected**, never guessed (no fuzzy or ticker matching).
- `inverse_perpetual` parses but is `unsupported`. Any turnover request on it fails closed until conversion semantics are validated separately.
- `Decimal` is a string-backed exact decimal at the boundary, so provider precision is never lost to float parsing. Arithmetic happens in the Quant Engine with explicit rounding rules.

## 3. Events

```ts
type DataQuality =
  | "ok"
  | "missing"
  | "measured_zero"
  | "incomplete"
  | "delayed"
  | "stale"
  | "invalid"
  | "duplicated"
  | "out_of_order"
  | "sequence_gap"
  | "desynchronised"
  | "unsupported"
  | "unlicensed";

interface Provenance {
  provider: "kaiko" | "coinapi" | "tardis" | "venue_direct";
  venue: VenueId;
  channel: string; // e.g. "kaiko-stream:trades:v2"
  sourceSchemaVersion: string;
  sourceEventId: string | null;
  rawRef: string | null; // pointer to the permitted raw payload, or null if retention is not licensed
  entitlementId: string; // the approved rights row (§5) this event was ingested under
}

interface EventBase {
  instrumentId: string;
  sourceTimeMs: number; // exchange/source event time
  receiveTimeMs: number; // FortaFlow ingestion time; both always kept
  sequence: { value: string; scope: string } | null;
  quality: DataQuality;
  provenance: Provenance;
}

interface TradeEvent extends EventBase {
  kind: "trade" | "aggregate_trade";
  price: Decimal;
  quantity: Decimal;
  quantityUnit: "base" | "contracts";
  quoteNotional: Decimal | null; // null unless instrument notional semantics are known
  aggressor: "buy" | "sell" | "unknown";
  rawAggressorField: { name: string; value: string | boolean | null };
}
interface CandleEvent extends EventBase {
  kind: "candle";
  intervalMs: number;
  openTimeMs: number;
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  baseVolume: Decimal | null;
  quoteVolume: Decimal | null; // null = missing, never 0
  takerBuyBase: Decimal | null;
  takerBuyQuote: Decimal | null; // never inferred from candles
}
interface BookSnapshot extends EventBase {
  kind: "book_snapshot";
  bids: Level[];
  asks: Level[];
}
interface BookDelta extends EventBase {
  kind: "book_delta";
  bids: Level[];
  asks: Level[];
} // qty 0 = remove
interface PerpObservation extends EventBase {
  kind: "funding" | "open_interest" | "mark_price" | "index_price" | "liquidation";
  value: Decimal;
  unit: string;
}
```

## 4. Units and numeric rules

- **Primary comparable measure:** quote-currency turnover (`quoteNotional`) per instrument per window. It's computed only when `notional ≠ "unsupported"`:
  - spot: `price × quantity`;
  - linear perpetual: `price × quantity × multiplier`;
  - inverse perpetual: rejected.
- **Windows:** `[start, end)` in UTC milliseconds on `sourceTimeMs`. Lateness is tracked against `receiveTimeMs` and marked `delayed`/`stale` against a per-channel freshness budget.
- **Missing vs zero:** an absent value is `null` with quality `missing`. `measured_zero` exists only where the source asserts zero (e.g. a window with a confirmed empty trade set).
- **Aggressor side:** per-adapter mapping from the preserved raw field. For example:
  - Binance aggTrade `m=true` (buyer is maker) ⇒ seller-initiated;
  - Bybit `S` ⇒ the taker side.

  Each mapping must be fixture-proven. Candle volume never implies direction. If the field is unknown or malformed, `aggressor = "unknown"` and every flow feature (CVD, imbalance) is unavailable.

- **Order book:** state is valid only after a snapshot. A delta with a sequence gap, a missing delta or an invalid snapshot puts the book in `sequence_gap`/`desynchronised`. Book features are unavailable until a correct resync.
- **No substitution:** a feature records the instrument, the field and the entitlement it was computed from. A source switch creates a new provenance, so an existing feature series never silently changes meaning.

## 5. Entitlement gate (enforceable, not documentation)

```ts
interface Entitlement {
  id: string;
  provider: Provenance["provider"];
  venue: VenueId;
  productType: ProductType;
  datasets: string[];
  channels: string[];
  territories: string[];
  purposes: Array<"ingest" | "store" | "derive" | "display" | "alert" | "replay" | "export">;
  retentionDays: number | null;
  effectiveFrom: string;
  expiresAt: string | null;
  evidenceRef: string; // the written confirmation; required
  decision: "approved" | "restricted" | "awaiting" | "rejected" | "unsupported";
}
function authorise(
  e: Entitlement | undefined,
  purpose,
  at: Date,
): { ok: true } | { ok: false; reason: "unlicensed" | "expired" | "purpose_not_granted" };
```

Every ingestion, persistence, derivation, display, alert, replay and export path calls `authorise`. Anything other than `decision: "approved"` within its dates and for that purpose fails closed, and the event or output is marked `unlicensed`. The registry starts **empty**, matching the matrix: no row is approved.

## 6. Adapter conformance contract

An adapter exports:

- `version`;
- `parseInstrument(raw)`, which returns `CanonicalInstrument` or throws `UnknownSymbol`/`UnsupportedContract`;
- `parseTrade` / `parseCandle` / `parseBook*` / `parsePerp*`, each returning an event with its quality state;
- `aggressorMapping`, which is documented and fixture-referenced.

A shared conformance suite runs against every adapter with its golden fixtures. **A mock-provider test is not real adapter conformance.** Real conformance additionally records the actual endpoint/channel, schema, geography, date, rate conditions and the written permission relied on.

## 7. Conformance test inventory (to implement when unblocked)

| #   | Test                                     | Expected                                         |
| --- | ---------------------------------------- | ------------------------------------------------ |
| 1   | Same ticker on Binance and Bybit         | two distinct `id`s                               |
| 2   | Spot vs perpetual, same venue and ticker | distinct; never merged                           |
| 3   | Linear vs inverse                        | inverse is `unsupported`; turnover throws        |
| 4   | Base, quote and settlement               | asserted per product                             |
| 5   | Multiplier and quantity unit             | missing multiplier on a perpetual is rejected    |
| 6   | Precision                                | string decimals round-trip exactly               |
| 7   | Missing vs measured zero                 | `null` + `missing` ≠ `0` + `measured_zero`       |
| 8   | Event vs receive time                    | both retained, independently                     |
| 9   | Duplicate / out-of-order                 | flagged `duplicated` / `out_of_order`            |
| 10  | Missing or malformed aggressor field     | `unknown`; flow features unavailable             |
| 11  | Unknown symbol                           | `UnknownSymbol`, no guess                        |
| 12  | Unapproved or expired entitlement        | `authorise` denies; output `unlicensed`          |
| 13  | Provider restriction enforced            | purpose-level denial (e.g. `export` not granted) |
| 14  | Source switch                            | new provenance; existing series unchanged        |
| 15  | Inverse turnover                         | explicit rejection                               |

Fixtures are **synthetic** until a licence permits storing provider data for testing.

## 8. Entry conditions for implementation

1. Phase 0 passed: Staging security and acceptance gates evidenced.
2. This proposal has been reviewed and the changes accepted.
3. Real-adapter conformance needs at least one approved entitlement. Synthetic fixtures and contract code (items 1–15) may proceed as soon as condition 1 holds.
