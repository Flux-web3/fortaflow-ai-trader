# SPR-20 / FFB-092 — VIE canonical instrument, event and adapter contract (proposal v1)

Status (22 Nov 2026, v1): **reviewed proposal.** v0 was reviewed on 22 Nov, and §9 lists the defects found and the corrections adopted. Under the owner's individual-first directive of 22 Nov, v1 is implemented as **synthetic- and personal-only code** on a separate Draft branch (`src/lib/vie/`). That code is not merged or deployed. Phase 0 has **not** passed, so nothing here reaches Staging or Production, and commercial activation stays blocked.

## 1. Relationship to existing code (reuse, no second system)

| Existing                                                                                                                            | What it is                                                                                                            | Decision                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/marketData/types.ts` `Candle` = `[openTime, o, h, l, c, volume]`; `supabase/functions/market-data` (Binance klines, Yahoo) | historical-bars POC for backtests; `volume` is **base-asset** volume; quote volume and taker-buy fields are discarded | **unchanged.** FFB-092 forbids changing it without an impact assessment. VIE gets its own versioned contract module. A future adapter may map klines into the VIE contract, never the reverse. |
| `market-data/symbols.ts` `resolveSymbol` / `ProviderId`                                                                             | backtest symbol resolution (`binance`, `yahoo`)                                                                       | not reused for VIE identity: it's instrument-string based and venue-implicit. VIE identity is venue-qualified (§2).                                                                            |
| TypeScript Quant Engine (`src/lib/backtest`)                                                                                        | sole numerical authority                                                                                              | turnover, baselines and statistics stay in TypeScript; no new engine, no AI arithmetic                                                                                                         |
| Zod (project standard)                                                                                                              | runtime validation                                                                                                    | v1: the bulk-ingestion hot path (100k+ CSV rows) uses hand-written validators returning typed results; Zod is kept for request boundaries. Rationale in §9.                                    |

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
  provider: string; // v1: a registered provider id (e.g. "binance_vision", "synthetic"), not a closed vendor enum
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
  openTimeMs: number; // v1: sourceTimeMs = openTimeMs + intervalMs (the instant the bar is final)
  final: boolean; // v1: an unfinished bar never enters a backtest
  volumeSemantics: "traded" | "quoted_size" | "none"; // v1: FX "volume" is not traded volume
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

## 5. Entitlement gate (v1: personal, commercial and synthetic tracks)

```ts
type EntitlementStatus =
  | "approved_personal"
  | "approved_commercial"
  | "restricted"
  | "pending_review"
  | "revoked"
  | "expired"
  | "synthetic_only";
type Profile = "personal" | "commercial" | "development";
type Operation =
  | "ingest"
  | "process"
  | "store"
  | "replay"
  | "derive"
  | "backtest"
  | "alert"
  | "display_personal"
  | "display_customer"
  | "export"
  | "redistribute"
  | "ai_process";
interface Entitlement {
  id: string;
  provider: string;
  venues: VenueId[] | "any";
  productTypes: ProductType[] | "any";
  datasets: string[];
  channels: string[];
  scope: { kind: "user"; userId: string } | { kind: "tenant_all" } | { kind: "project" };
  profiles: Profile[];
  environments: Array<"local" | "staging" | "production">;
  operations: Operation[];
  territories: string[] | "any";
  retentionDays: number | null;
  attribution: string | null;
  effectiveFrom: string;
  expiresAt: string | null;
  evidence: {
    kind: "contract" | "published_terms" | "provider_statement" | "search_snippet" | "internal";
    ref: string;
    checkedAt: string;
  };
  status: EntitlementStatus;
}
function authorise(registry, request): Decision; // Decision carries allow/deny, reason, matched id, evidence: an audit record
```

Rules:

- **Deny by default.**
- `approved_commercial` requires `evidence.kind === "contract"`. The registry refuses to load anything else.
- `approved_personal` requires `contract`, `published_terms` or `provider_statement` evidence, never a snippet. It authorises only `profile: "personal"` with a `user` scope that matches the requester, and never `display_customer`, `redistribute` or the commercial profile.
- `synthetic_only` authorises only provider `synthetic`, in any profile, and its output is labelled synthetic.
- `restricted`, `pending_review`, `revoked` and `expired` (or past `expiresAt`) deny.
- The default registry has **no `approved_commercial` row**.

## 6. Adapter conformance contract

An adapter exports:

- `version`;
- `parseInstrument(raw)`, which returns `CanonicalInstrument` or throws `UnknownSymbol`/`UnsupportedContract`;
- `parseTrade` / `parseCandle` / `parseBook*` / `parsePerp*`, each returning an event with its quality state;
- `aggressorMapping`, which is documented and fixture-referenced.

A shared conformance suite runs against every adapter with its golden fixtures. **A mock-provider test is not real adapter conformance.** Real conformance additionally records the actual endpoint/channel, schema, geography, date, rate conditions and the written permission relied on.

## 7. Conformance test inventory (v1; implemented on the FFB-092 branch)

v0 tests 1–15 are kept. v0 #3 and #15 overlapped: #3 now covers the parse decision (inverse parses but is `unsupported`), and #15 covers the turnover error. Additions:

| #   | Test                                                                                                            |
| --- | --------------------------------------------------------------------------------------------------------------- |
| 16  | Personal entitlement never satisfies the commercial profile or `display_customer`                               |
| 17  | `approved_commercial` without contract evidence is refused at registry load                                     |
| 18  | Synthetic entitlement authorises only synthetic data                                                            |
| 19  | Binance aggTrade `m=true` ⇒ `sell`, `m=false` ⇒ `buy`, garbage ⇒ `unknown` (fixture from the official doc row)  |
| 20  | Binance Vision spot µs timestamps (from 2025) and ms timestamps both normalise to ms                            |
| 21  | COIN-M kline column 7 is **not** read as quote volume (product-scoped mapping)                                  |
| 22  | Candle OHLC invariants (high ≥ max(open, close), low ≤ min(open, close), positive prices) → `invalid`           |
| 23  | Order book: delta before snapshot / sequence gap ⇒ `desynchronised`; resync restores                            |
| 24  | Gap detection marks missing bars without fabricating them                                                       |
| 25  | Engine bridge: an unlicensed or non-final candle never reaches `runBacktest`; a licensed series runs end to end |

## 8. Entry conditions (v1)

| Condition                                                       | State 22 Nov 2026                                                                                                        |
| --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Synthetic contracts, entitlement code, conformance tests        | **Allowed** by the owner's individual-first directive (22 Nov). Draft branch only; no deploy.                            |
| Personal-use local adapter (user-supplied Binance Vision files) | **Allowed.** Entitlement P1 rests on published terms read first-hand.                                                    |
| Phase 0 (Staging security and acceptance)                       | **Not passed.** It still blocks any Staging or Production use of VIE code.                                               |
| Real-adapter conformance against a live provider                | Needs an appropriately scoped written entitlement: `approved_personal` for personal use, `approved_commercial` for SaaS. |
| Commercial profile / SPR-21                                     | **Blocked:** no `approved_commercial` row, and Phase 0 unpassed.                                                         |

## 9. Review of v0 (22 Nov 2026): defects found and corrections adopted

| #   | v0 defect / ambiguity                                                                                                                            | v1 correction                                                                                                     |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| R1  | The single `decision: "approved"` conflated personal and commercial rights, and had no user/tenant scope, environment or AI-processing purpose   | §5 status set, profiles, scope, environments, operations (incl. `ai_process`, `display_customer`, `redistribute`) |
| R2  | `Provenance.provider` was a closed vendor enum, so a vendor leaked into the core contract                                                        | A registered provider id string                                                                                   |
| R3  | Which instant `sourceTimeMs` means for a candle was undefined                                                                                    | `sourceTimeMs = openTimeMs + intervalMs`; plus a `final` flag                                                     |
| R4  | No volume semantics: FX "volume" is quoted size or absent, not traded volume                                                                     | `volumeSemantics`                                                                                                 |
| R5  | Binance mapping lacked host/product scope. The kline layout is per endpoint (`api/v3`, `fapi/v1`, `dapi/v1`), and COIN-M column 7 is base volume | Mappings are keyed by product; test 21                                                                            |
| R6  | Binance Vision spot CSVs use µs timestamps from 2025-01-01 (official README); v0 assumed ms                                                      | Unit normalisation; test 20                                                                                       |
| R7  | Tests #3 and #15 duplicated each other; no test for personal ≠ commercial, OHLC invariants, book resync or the engine bridge                     | §7 split, plus tests 16–25                                                                                        |
| R8  | Zod per row is too slow for bulk CSV ingestion                                                                                                   | Hand-written validators on the hot path; Zod at request boundaries                                                |

Checked and correct in v0: Binance spot kline columns [5] base, [7] quote, [9]/[10] taker-buy base/quote; aggTrade `m` = "was the buyer the maker" ⇒ seller-initiated. These were verified against developers.binance.com and the binance-public-data README on 22 Nov. A technically correct mapping is **not** evidence of commercial rights.
