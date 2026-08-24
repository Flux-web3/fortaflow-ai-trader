/**
 * The Coinbase Advanced Trade module, as the registry consumes it.
 *
 * One export, `coinbaseModule`, pairing the descriptor with a synchronous factory. Everything
 * else here is re-exported for tests rather than for the registry — the registry needs the
 * pair and nothing more.
 */

import type { ProviderModule } from "../../core/adapter.ts";
import { COINBASE_DESCRIPTOR } from "./descriptor.ts";
import { coinbaseModule } from "./adapter.ts";

export { coinbaseModule };
export const descriptor: ProviderModule["descriptor"] = COINBASE_DESCRIPTOR;

export { COINBASE_DESCRIPTOR, PROVIDER_ID } from "./descriptor.ts";
export { CoinbaseAdapter, createCoinbaseAdapter } from "./adapter.ts";
export { CoinbaseClient, PATHS } from "./client.ts";
export { importCdpKey, requestUri, signCdpJwt } from "./jwt.ts";
export { parseProductId, precisionFromIncrement } from "./symbols.ts";
export default coinbaseModule;
