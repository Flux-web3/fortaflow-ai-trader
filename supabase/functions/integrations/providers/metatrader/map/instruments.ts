/**
 * Instruments — derived from the symbols the account actually traded, because there is no
 * specification to read.
 *
 * THIS FILE LOST ITS INPUT, AND THAT IS THE HEADLINE.
 * The previous version mapped MetaApi's `SymbolSpecification`: contract size, digits, volume
 * step and minimum volume, straight from the broker's own symbol table. The connector sends no
 * such block. `connector/fortaflow_connector/adapters/mt5.py` reads `account_info()`,
 * `positions_get()`, `orders_get()`, `history_orders_get()` and `history_deals_get()`, and
 * nothing else — there is no symbols collection on the wire, so nothing on this side has a
 * `contractSize`, a `digits` or a `volumeStep` to read. Every numeric field below is therefore
 * null, and `core/types.ts` is explicit that this is the correct way to say so: "Where a
 * provider does not publish a figure the field is null and the caller keeps the full precision
 * rather than guessing a scale."
 *
 * WHAT THAT COSTS, STATED PLAINLY. `contractSize` is the conversion from the lots on every
 * execution row to a notional in the base asset, and with it null nobody downstream can perform
 * that conversion — not the UI, not a report, not a backtest comparison. The old header called
 * the instrument list "the unit definition for every quantity this adapter stores", and that
 * definition is now absent. Quantities remain correct in lots, which is the unit the trader sees
 * on their own terminal, and are not convertible to units of the base asset. `descriptor.ts`
 * carries a limitation note claiming FortaFlow "syncs each symbol's contract size"; on this
 * transport it does not.
 *
 * WHY THE MODULE STILL EXISTS. `descriptor.ts` declares the `instruments` capability and
 * `validateModule()` in `providers/index.ts` asserts the corresponding method is present, so the
 * adapter must answer `fetchInstruments`. Answering it with the symbols the account demonstrably
 * traded is more useful than answering with nothing: it gives every position, order and
 * execution row an instrument to join to, with a parsed base and quote and an instrument kind,
 * which is what most consumers of this table actually want from it.
 *
 * HOW TO GET THE REAL FIGURES BACK, AND IT IS A SMALL CHANGE IN ONE PLACE. `symbol_info` is
 * already on the connector's read-only allowlist (`connector/fortaflow_connector/mt5_readonly.py`
 * lines 81 and 115), so publishing specifications needs no security review and no new
 * permission — only a `_SYMBOL` spec and a symbols block in `mt5.py`'s `read()`, called for the
 * symbols the batch already mentions rather than for the broker's whole list. When that lands,
 * this file goes back to mapping a payload and `precisionOf()` — deleted here because there is no
 * volume step left to measure — comes back with it. Its one non-obvious detail, worth not
 * rediscovering: count the decimals in `String(step)` rather than taking `Math.log10`, because
 * `Math.log10(0.001)` is -2.9999999999999996, and handle an `e-7` mantissa explicitly because
 * counting characters after the dot answers 0 for it.
 */

import type { Instrument } from "../../../core/types.ts";
import { symbolPartsFromName } from "../symbols.ts";

/**
 * One instrument per distinct symbol name observed, in the order first seen.
 *
 * The caller collects the names from the rows it has just mapped — positions, orders and deals
 * all carry `symbol` — so the catalogue is exactly the account's traded universe and nothing
 * more. Deduplication is by the provider's spelling, not by the normalised form: `EURUSD` and
 * `EURUSD.pro` are two addressable symbols on brokers that offer both account types, they are
 * separate rows in `provider_instruments`, and collapsing them would make the row that a
 * position joins to ambiguous.
 *
 * Empty names are dropped. A `Instrument` with `providerSymbol: ""` is a row nothing can ever
 * join to, and a balance-operation deal legitimately carries no symbol.
 */
export function mapInstruments(providerSymbols: Iterable<string>): Instrument[] {
  const seen = new Set<string>();
  const instruments: Instrument[] = [];

  for (const providerSymbol of providerSymbols) {
    const name = providerSymbol.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    instruments.push(instrumentFromSymbol(name));
  }

  return instruments;
}

/**
 * A symbol name as an instrument, with every figure the terminal did not publish left null.
 *
 * `symbolPartsFromName` does the only real work: it strips the broker's suffix, splits a
 * six-character forex pair into base and quote, recognises the metals and indices, and decides
 * the instrument kind. That is the same function the position, order and execution mappers use
 * through `symbolRef`, which is what keeps this row's `normalised` value identical to the
 * `symbol` on every row that joins to it. Deriving the parts differently here would produce a
 * catalogue that silently fails to match its own data.
 */
export function instrumentFromSymbol(providerSymbol: string): Instrument {
  return {
    ...symbolPartsFromName(providerSymbol),
    /** Verbatim, suffix and all: this is what the terminal knows the symbol as. */
    providerSymbol,
    /**
     * Null, all four, and not for want of a place to put them. See the header: the connector
     * publishes no symbol specification, so there is no contract size, no `digits`, no volume
     * step and no minimum volume anywhere on this transport. A default would be worse than a
     * null in each case — 100,000 is the contract size of a *standard forex lot* and is wrong
     * for gold, for an index CFD and for every share CFD, and a guessed price precision would
     * round a JPY pair's fifth decimal off a real fill price.
     */
    contractSize: null,
    pricePrecision: null,
    quantityPrecision: null,
    minQuantity: null,
    /**
     * True for every derived instrument, which is an assertion rather than a reading, and
     * `active` is not nullable so one of the two has to be asserted.
     *
     * The evidence for it is that the symbol was observed on this account: the trader holds a
     * position on it, has an order resting on it, or filled a deal on it. The first two mean it
     * is live now. The third does not — a deal from three years ago may name a symbol the broker
     * has since delisted, and such a row will be reported as active here.
     *
     * `false` is the worse error by a distance. The old version of this file made the same call
     * for the same reason on an absent `tradeMode`: rendering a live instrument as inactive greys
     * out a row the trader is still in, and doing it to everything — which is what a blanket
     * `false` would do — would hide the broker's entire symbol list. There is no field to
     * consult, so this is the honest default and the header says the field is unreadable.
     */
    active: true,
    /**
     * Null, because there is no provider payload for this row. Everywhere else in this adapter
     * `raw` holds the object the terminal produced; an instrument here is derived from a name
     * that appeared on some *other* row, and that row keeps its own `raw`. Echoing the name back
     * as a fabricated one-field object would dress a derivation up as a payload.
     */
    raw: null,
  };
}
