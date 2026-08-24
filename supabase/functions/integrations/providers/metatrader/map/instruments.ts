/**
 * Instruments — the broker's symbol specification as a FortaFlow instrument.
 *
 * This is the one payload that needs no guessing, and it is worth stating why the
 * adapter goes to the trouble of fetching it: without a specification, `contractSize` is
 * unknown, and without `contractSize` the 0.10 lots on an execution row cannot be turned
 * into a notional by anybody, ever. The history endpoints do not carry it. So the
 * instrument list is not a nice-to-have catalogue — it is the unit definition for every
 * quantity this adapter stores.
 *
 * Fetching it is expensive in the only currency MetaApi meters: `GET .../symbols` costs
 * 500 rate-limit credits, ten times any other read, and each `.../specification` costs
 * 50. A broker listing two thousand symbols would cost 100,050 credits to enumerate
 * fully against a per-application budget of 6,000 a minute per deployed account. That
 * arithmetic is why `client.ts` fetches specifications for the symbols a sync actually
 * saw rather than the whole list, and why this module takes what it is given rather than
 * asking for more.
 */

import type { Instrument } from "../../../core/types.ts";
import type { MetaApiSymbolSpecification } from "../payloads.ts";
import { num } from "../scalars.ts";
import { symbolPartsFromSpecification } from "../symbols.ts";

export const mapInstruments = (specs: readonly MetaApiSymbolSpecification[]): Instrument[] =>
  specs.map(mapInstrument);

export function mapInstrument(spec: MetaApiSymbolSpecification): Instrument {
  return {
    ...symbolPartsFromSpecification(spec),
    /** Verbatim, suffix and all: this is what a request has to be addressed with. */
    providerSymbol: spec.symbol,
    /**
     * Units of the base asset in one lot — 100,000 for a standard forex lot, 100 for
     * gold, 1 for a share CFD. This is the conversion every quantity in this adapter
     * needs and the reason instruments are synced at all.
     */
    contractSize: num(spec.contractSize),
    /** MetaTrader's `digits` is exactly a price precision: 5 on EURUSD, 2 on US30. */
    pricePrecision: num(spec.digits),
    quantityPrecision: precisionOf(spec.volumeStep),
    minQuantity: num(spec.minVolume),
    /**
     * `SYMBOL_TRADE_MODE_DISABLED` is the only mode that means the market is not
     * tradable. Close-only, long-only and short-only are restrictions on *direction*,
     * not delistings — a trader holding a close-only position still has a live
     * instrument and rendering it as inactive would grey out a row they are still in.
     *
     * An absent `tradeMode` counts as active. It is optional in MetaApi's schema, and
     * treating "not reported" as delisted would hide a broker's entire symbol list.
     */
    active: spec.tradeMode !== "SYMBOL_TRADE_MODE_DISABLED",
    raw: spec,
  };
}

/**
 * Decimal places implied by a volume step.
 *
 * MetaTrader publishes the step a broker accepts (`0.01` on a standard account, `0.1`
 * on some cent accounts, `1` on exchange-executed symbols) rather than a digit count, so
 * the count is counted. Anything not finite or not positive yields null and the caller
 * keeps full precision, which is what `core/types.ts` asks for where a provider does not
 * publish a figure.
 *
 * The string form is used rather than a logarithm because `Math.log10(0.001)` is
 * -2.9999999999999996 and `Math.round` on it is right by luck rather than by design.
 * Exponential notation is handled explicitly because `1e-7` stringifies with an `e` and
 * counting the characters after its dot would answer 0.
 */
export function precisionOf(step: unknown): number | null {
  const value = num(step);
  if (value === null || value <= 0) return null;

  const text = String(value);
  const exponent = /e-(\d+)$/i.exec(text);
  if (exponent?.[1]) {
    const mantissa = text.split(/e/i)[0] ?? "";
    const mantissaDecimals = mantissa.split(".")[1]?.length ?? 0;
    return Number(exponent[1]) + mantissaDecimals;
  }

  return text.split(".")[1]?.length ?? 0;
}
