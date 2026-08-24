/**
 * Coinbase products to `Instrument`.
 *
 * WHY THIS EXISTS AT ALL
 * The instrument list is what lets a fill from eighteen months ago render with the right
 * number of decimal places, and what tells the UI that `BTC-27JUN25-CDE` was a dated future
 * rather than a spot pair. Coinbase's `GET /market/products` is public and unpaginated, so
 * the whole list arrives in one request.
 *
 * PRECISION COMES FROM INCREMENTS, NOT FROM A PRECISION FIELD
 * Coinbase publishes no `pricePrecision`. It publishes `quote_increment` — the smallest
 * price step, as a decimal string — and the decimal places of that string *are* the
 * precision. `precisionFromIncrement()` in `symbols.ts` does the counting, including for the
 * exponential spellings (`1e-8`) that appear on the low-value assets.
 *
 * `price_increment` is preferred over `quote_increment` where present: on the derivatives
 * products they differ, and the price increment is the one that governs the price field.
 *
 * ACTIVE IS THREE FLAGS, NOT ONE
 * A product is tradable when `status` is `online` *and* neither `is_disabled` nor
 * `trading_disabled` is set. Coinbase uses all three, and reading only `status` marks a
 * halted market as live. `view_only` is deliberately not included: a view-only product is
 * still a market whose history a trader may hold, and hiding it would hide their fills.
 */

import type { Instrument } from "../../../core/types.ts";
import type { CoinbaseProduct } from "../payloads.ts";
import { num, text } from "../scalars.ts";
import { parseProductId, precisionFromIncrement } from "../symbols.ts";

/** Tradable now, by all three of Coinbase's flags. */
function isActive(product: CoinbaseProduct): boolean {
  if (product.is_disabled === true) return false;
  if (product.trading_disabled === true) return false;
  const status = text(product.status).toLowerCase();
  // An empty status is treated as active: absence of the field is not evidence of a halt,
  // and marking every product inactive because one response omitted a flag would empty the
  // instrument table.
  return status === "" || status === "online";
}

/**
 * One product, or null when it has no id.
 *
 * Dropped rather than thrown — a single unnamed product should not fail an instrument
 * refresh, and an instrument row is a cache of a public listing rather than a record of
 * something the trader did, so losing one costs nothing that cannot be re-fetched.
 */
export function toInstrument(product: CoinbaseProduct): Instrument | null {
  const productId = text(product.product_id);
  if (!productId) return null;

  const parts = parseProductId(productId, product.product_type);
  const priceIncrement = text(product.price_increment) || text(product.quote_increment);

  return {
    ...parts,
    providerSymbol: productId,
    // Spot has no contract size by definition; dated futures publish theirs in the nested
    // `future_product_details`. Perpetuals report none, and null is the honest answer there
    // rather than an assumed 1.
    contractSize: num(product.future_product_details?.contract_size),
    pricePrecision: precisionFromIncrement(priceIncrement),
    quantityPrecision: precisionFromIncrement(text(product.base_increment)),
    minQuantity: num(product.base_min_size),
    active: isActive(product),
    raw: product,
  };
}

/**
 * Every mappable product.
 *
 * Aliases are kept. Coinbase lists `BTC-USDC` and its alias in the same response, and a fill
 * can reference either spelling, so dropping the alias would leave a fill with no
 * instrument.
 */
export function toInstruments(products: CoinbaseProduct[] | undefined): Instrument[] {
  const instruments: Instrument[] = [];
  for (const product of products ?? []) {
    const mapped = toInstrument(product);
    if (mapped) instruments.push(mapped);
  }
  return instruments;
}
