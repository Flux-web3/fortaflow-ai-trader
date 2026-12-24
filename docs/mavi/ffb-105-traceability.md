# FFB-105 — acceptance criteria → evidence (27 Nov 2026)

Contract and decision: [canonical-contract.md](canonical-contract.md).

**Run with:** `bun test tests/mavi`. Result: 78 pass, 0 fail across four files:

| File                  | Tests |
| --------------------- | ----- |
| `instrument.test.ts`  | 16    |
| `measures.test.ts`    | 24    |
| `conversions.test.ts` | 25    |
| `references.test.ts`  | 13    |

**Evidence level:** every row below is **unit/contract evidence on synthetic or illustrative fixtures**.

- No real provider, broker or exchange data was read.
- No persistence, API route or UI exists for MAVI yet.
- So FFB-105 can at most move to "Tests Present". It is **not** Done/Verified (FFB-105 evidence rule).

## Acceptance criteria

| AC  | Criterion (abridged)                                                                                                  | Tests (file › describe › test)                                                                                                                                                                                                                                     | Status                                                                                                                                                                           |
| --- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | No untyped generic volume is accepted                                                                                 | measures › AC-1/AC-2 › "an untyped/generic 'volume' observation is rejected"; "units are per measure type; malformed units are refused"                                                                                                                            | Met (contract)                                                                                                                                                                   |
| 2   | Seven distinct, documented types                                                                                      | measures › AC-1/AC-2 › "seven distinct, documented measure types"; "measures only apply to their product types"; "open interest and depth are point-in-time; flows are intervals"                                                                                  | Met (contract)                                                                                                                                                                   |
| 3   | Identity distinguishes provider/venue, product, venue instrument, contract/expiry, symbol-map version, currency/quote | instrument › canonical identity (4 tests); measures › AC-3 › "wrong instrument, product, provider or venue is rejected"; "a contract count must carry the multiplier of the version in effect"; instrument › validation (7 tests)                                  | Met (contract)                                                                                                                                                                   |
| 4   | MT5 `tick_volume` and `real_volume` separate; `real_volume` not executed until validated                              | measures › AC-4/AC-5 › "tick_volume is broker tick activity only"; "real_volume is not executed quantity until validated for broker × symbol × timeframe"; "tick activity is a broker-feed measure only"                                                           | Met (contract); no real MT5 data                                                                                                                                                 |
| 5   | Price-update counters stay tick/quote activity; missing is never 0                                                    | measures › AC-4/AC-5 (as above); AC-5/AC-11 › "a zero must be source-asserted (measured_zero)…"; "missing / unavailable / invalid carry no value…"; references › "source fields classify into typed measures" (2 tests)                                            | Met (contract)                                                                                                                                                                   |
| 6   | Buy/sell is not aggressor side without documentation and fixture proof                                                | measures › AC-6 › "buy/sell values without a classification are refused"; "a documented field needs evidence, and fixture validation before it counts as aggressor", plus the first test in that block                                                             | Met (contract)                                                                                                                                                                   |
| 7   | Spot quote turnover = executed base qty × trade price, with explicit conversion timestamp                             | conversions › AC-7 (2 tests: 2,500,000 × 1.08345 = 2,708,625; non-executed refused); currency conversion (3 tests: pair, direction, skew, same-currency refusal)                                                                                                   | Met (contract)                                                                                                                                                                   |
| 8   | Futures notional: dated multiplier, quote convention, settlement currency; unknown/inverse fail closed                | conversions › AC-8 › five `test.each` cases (6E/GC/MGC/SI/SIL); "GC and MGC differ only by multiplier…"; "inverse/unsupported futures, quanto settlement and non-futures fail closed"; instrument › "unsupported contract types are representable but fail closed" | Met (contract). Multipliers from the MAVI spec; other CME fields unverified                                                                                                      |
| 9   | Effective-dated metadata: symbol changes, expiry, rolls, broker lot multipliers                                       | instrument › AC-9 (2 tests: resolve at instant; overlap refused); conversions › AC-9 (2 tests: 530,090 → 53,009 USD at the change; exchange multiplier never applies to broker); expiry and roll (2 tests)                                                         | **Partly met.** Expiry, roll and lot-multiplier changes are covered. A **symbol rename** yields a new identity, but no successor mapping exists yet (ADR §7.6)                   |
| 10  | EURUSD/6E, XAUUSD/GC-MGC, XAGUSD/SI-SIL stay separate, each with its own metadata                                     | references › AC-10 (4 tests incl. five `test.each` mappings and invalid mappings); conversions › sessions (3 tests)                                                                                                                                                | Met (contract)                                                                                                                                                                   |
| 11  | Missing/unavailable/zero/stale/invalid/partial distinguishable through storage, engine, API, UI                       | measures › AC-5/AC-11 › "all seven states are produced"; "storage boundary…"; "engine boundary…"; "display/API boundary…"; "incomplete coverage downgrades to partial; age beyond the limit to stale"                                                              | **Partly met.** Proven at contract boundaries (serialisation, engine value, display label). No database table, API route or UI component exists to carry them yet (ADR §7.4–7.5) |
| 12  | Golden/property fixtures: inversion, precision, multiplier, notional conversion, timestamps, same-symbol collisions   | conversions › currency conversion (inversion 1/155.25), precision/tick/step (3), property checks (3, deterministic PRNG); measures › timestamps and licence (2); instrument › "same symbol, different broker server, vendor or venue = different instruments"      | Met (contract)                                                                                                                                                                   |
| 13  | Crypto VIE contract unchanged                                                                                         | references › AC-13 (2 tests: enumerations identical; MAVI imports only `decimal`/`entitlements`/`events`); `git diff <base> -- src/lib/vie src/lib/backtest` empty (see PR)                                                                                        | Met                                                                                                                                                                              |

## Boundaries (tests)

| Boundary                                                                                     | Evidence                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Read-only: no order-write, credential or network code in `src/lib/mavi`                      | references › "no order-write, trading-credential or network code exists in src/lib/mavi"                                                                                             |
| Licence admitted only when approved or synthetic; synthetic only for `synthetic:*` providers | measures › "revoked, restricted, pending or expired entitlements are not admitted"                                                                                                   |
| MVP scope: EURUSD, XAUUSD and XAGUSD only                                                    | instrument › MAVI MVP scope (2 tests; GBPUSD, XPT and WTI refused)                                                                                                                   |
| No comparing different units, sessions or semantics                                          | measures › comparability (2); conversions › "raw quantities in different units are not compared"; "windows on different session calendars or at different phases are not comparable" |

## Expected values (independently computed)

Conversion expectations were computed with Python's `decimal` module, not taken from the code under test.

| Case                                                 | Result                                     |
| ---------------------------------------------------- | ------------------------------------------ |
| 6E: 3 × 125,000 × 1.08345                            | 406,293.75 USD                             |
| GC: 2 × 100 × 2,650.40                               | 530,080 USD                                |
| MGC: 7 × 10 × 2,650.40                               | 185,528 USD                                |
| SI: 4 × 5,000 × 31.215                               | 624,300 USD                                |
| SIL: 3 × 1,000 × 31.215                              | 93,645 USD                                 |
| 530,080 USD → EUR at 1/1.08345 (10 dp: 0.9229775255) | 489,251.93 EUR                             |
| 1/155.25 at 9 dp, half-even                          | 0.006441224                                |
| Broker 2 lots × 2,650.45                             | 530,090 USD at 100 oz; 53,009 USD at 10 oz |

## Fixture labelling

| Fixture                                                                        | Provider id                                           | What is real                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------ | ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BROKER_EURUSD`, `BROKER_XAUUSD_V1/V2`, `BROKER_XAGUSD`, `OTHER_SERVER_XAUUSD` | `synthetic:example-broker` (licence `synthetic_only`) | **Nothing.** Lot sizes (100,000; 100 → 10 oz; 5,000; 1 oz) and the 1 Jul 2026 change are invented to exercise the rules. They are not any broker's specification.                                                                                                                                                          |
| `SWFX_XAUUSD`                                                                  | `market_history` (licence `pending_review`)           | Classification only, from Market History's 25 Nov 2026 email: SWFX CFD bid quotes; `volume` is quoted volume. Contract fields are `unverified`. Observations from it are refused while the licence is pending.                                                                                                             |
| `E6_*`, `GC_*`, `MGC_*`, `SI_*`, `SIL_*`                                       | `synthetic:cme-reference-fixture`                     | FFB-106 (30 Nov): contract size, quotation, tick and session are **verified** on CME's specification pages. Last-trade instants are derived from CME's published rules but stay `unverified` (holiday calendar not modelled; MGC/SIL publish no time). The provider is still a synthetic fixture — no CME data or licence. |

## Market History "Option B" — reconciliation (repository record only; Notion not edited)

**Sources:** thread `1a2026125a90fb38`, read through Gmail. Pricing details are quoted from the provider.

### Timeline

| Date (UTC)    | Message                      | Content                                                                                                           |
| ------------- | ---------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| 22 Nov, 21:47 | provider, `1a2053acf1b642b3` | Display-licence proposal for crypto spot, crypto perpetuals and major FX (detailed below)                         |
| 24 Nov, 14:03 | owner, `1a20dde8d72627cf`    | Selects Option B "as our preferred baseline for the crypto and FX scope", and asks about metals and other markets |
| 25 Nov, 04:07 | provider, `1a210e329d0caa1f` | Metals, energy and indices offer (detailed below)                                                                 |

**22 Nov proposal.** Every option includes the display licence and the Growth plan (100M bars/month):

| Option | History   | Price      |
| ------ | --------- | ---------- |
| A      | 10 years  | $129/month |
| B      | 5 years   | $99/month  |
| C      | 2.5 years | $79/month  |

- Each option covers up to 500 monthly active users.
- There is no fee before production use by customers, and no commitment.

**25 Nov reply:**

- XAUUSD (from 2003-05-05) and XAGUSD (from 2003-08-08) are in `commodities/global`, as spot that never rolls.
- The prices are "the bid side of SWFX's own CFD quotes, not exchange prices or prints"; "`volume` is quoted volume, not exchange volume".
- UTC timestamps; quotes run around the clock; "a minute with no quote has no bar".
- The licence is the same as Option B. Adding metals, energy and indices puts Option B at **$125/month**, with 150M bars.

### What this means for FFB-105

- **Option B is the owner's preferred quote, not an accepted contract.**
  - No subscription was bought, no terms were accepted and no account was activated.
  - A preferred POC quote is not evidence of commercial rights.
  - The entitlement stays `pending_review`, so observations are refused (`SWFX_XAUUSD` fixture).
- **Semantics:**
  - SWFX metals are a **vendor's CFD bid quotes**, so the fixture uses `vendor_reference` / `venue_spot`, never an exchange or a futures contract.
  - `volume` is classified as `ORDER_BOOK_DEPTH` with `vendor_statement` basis, never `EXECUTED_TRADE_VOLUME`.
  - A minute without a bar is **missing**, never zero.
- **Discrepancy:** the governance register still records the metals and expanded-market question as unanswered, although the 25 Nov reply exists. This should be corrected in the register by its owner. Notion is read-only for this task, so it is recorded here only.

## FFB-106 / FFB-107 / FFB-133 dependencies

- **FFB-106 (rights and exact specs):**
  - CME/COMEX tick, quotation, session, listed months and last-trade rules;
  - the broker's own MT5 symbol properties;
  - recorded commercial rights per source.
  - Until then, every such field stays `unverified` or `synthetic`, and observations need an approved entitlement.
- **Validated `real_volume` and aggressor-side fixtures:** they need a real broker × symbol × timeframe sample, which is not available.
- **Adapters, persistence, Strategy Builder predicates and UI:** all are out of FFB-105, and all depend on the approval above.
