/**
 * Same-instrument identity for staged strategies (AC-002.21, AC-006.10).
 *
 * A reference resolves through explicit identity only:
 *  - a canonical id `venue:product:symbol` (vie/instrument.ts) is taken as written;
 *  - `PROVIDER:SYMBOL` resolves only through the explicit provider tables
 *    (`PROVIDER_FX_SYMBOLS`); a provider without a table is "unmapped", never guessed;
 *  - a bare symbol is the venue symbol, ignoring separators ("EUR/USD" = "EURUSD").
 */
import { PROVIDER_FX_SYMBOLS } from "../../vie/fx";
import { parseInstrumentId } from "../../vie/instrument";

export type InstrumentRef =
  | { kind: "symbol"; symbol: string; venue: string | null; productType: string | null }
  | { kind: "unmapped"; provider: string; symbol: string };

const bare = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, "");

export function resolveInstrumentRef(raw: string): InstrumentRef {
  const text = raw.trim();
  const canonical = parseInstrumentId(text);
  if (canonical) {
    return {
      kind: "symbol",
      symbol: bare(canonical.venueInstrumentId),
      venue: canonical.venue,
      productType: canonical.productType,
    };
  }
  const prefixed = /^([A-Za-z_][A-Za-z0-9_]*):(.+)$/.exec(text);
  if (prefixed) {
    const provider = prefixed[1]!.toLowerCase();
    const symbol = prefixed[2]!.trim();
    const table = PROVIDER_FX_SYMBOLS[provider];
    const pair = table?.[symbol] ?? table?.[symbol.toUpperCase()];
    if (pair)
      return { kind: "symbol", symbol: bare(pair), venue: "fx_otc", productType: "fx_spot" };
    return { kind: "unmapped", provider: prefixed[1]!, symbol };
  }
  return { kind: "symbol", symbol: bare(text), venue: null, productType: null };
}

/** True only when both resolve and name the same symbol on a compatible venue and product. */
export function sameInstrumentRef(a: string, b: string): boolean {
  const x = resolveInstrumentRef(a);
  const y = resolveInstrumentRef(b);
  if (x.kind !== "symbol" || y.kind !== "symbol") return false;
  if (x.symbol !== y.symbol) return false;
  if (x.venue && y.venue && x.venue !== y.venue) return false;
  if (x.productType && y.productType && x.productType !== y.productType) return false;
  return true;
}
