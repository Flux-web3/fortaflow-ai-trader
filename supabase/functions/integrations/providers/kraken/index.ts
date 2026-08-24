/**
 * Kraken as `providers/index.ts` holds it: the claim, and the way to build the thing that
 * must honour it.
 *
 * `create` is synchronous and does nothing but construct. That is `AdapterFactory`'s
 * contract — "a factory that awaited something would be a factory that could fail before any
 * capability check had run" — and it is also why `KrakenAdapter` reads its credentials on
 * first use rather than in its constructor. Registering this module cannot fail because a
 * connection's fields are blank, cannot make a network call, and cannot validate a key; all
 * three happen when a method is called, where the error can name the capability it broke.
 *
 * The descriptor is exported alongside so the connect form can read `authFields` before any
 * credential exists.
 */

import type { ProviderModule } from "../../core/adapter.ts";
import { KRAKEN_DESCRIPTOR } from "./descriptor.ts";
import { krakenModule } from "./adapter.ts";

/**
 * Re-exported, not rebuilt.
 *
 * `adapter.ts` owns the pair, because `providers/index.ts` imports the other providers'
 * modules from their `adapter.ts` and two `krakenModule` values built independently is one
 * more thing that can drift.
 */
export { krakenModule };
export const descriptor: ProviderModule["descriptor"] = KRAKEN_DESCRIPTOR;

export { KRAKEN_DESCRIPTOR } from "./descriptor.ts";
export { createKrakenAdapter, KrakenAdapter } from "./adapter.ts";
export { ENDPOINTS, KRAKEN_BASE_URL, KRAKEN_BUDGETS, KrakenClient } from "./client.ts";
export { canonicalForm, krakenSignature, signPrivateRequest } from "./sign.ts";
export { KrakenSymbolTable, normaliseAsset, parseAsset } from "./symbols.ts";
export default krakenModule;
