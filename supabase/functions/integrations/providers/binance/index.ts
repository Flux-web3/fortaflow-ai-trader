/**
 * The Binance module, as the registry consumes it.
 *
 * One export, `binanceModule`, pairing the descriptor with a synchronous factory. Everything
 * else here is re-exported for tests rather than for the registry — the registry needs the
 * pair and nothing more.
 */

import type { ProviderModule } from "../../core/adapter.ts";
import { BINANCE_DESCRIPTOR } from "./descriptor.ts";
import { binanceModule } from "./adapter.ts";

export { binanceModule };
export const descriptor: ProviderModule["descriptor"] = BINANCE_DESCRIPTOR;

export {
  API_KEY_CREDENTIAL,
  API_SECRET_CREDENTIAL,
  BINANCE_DESCRIPTOR,
  PROVIDER_ID,
} from "./descriptor.ts";
export { BinanceAdapter, createBinanceAdapter } from "./adapter.ts";
export { BINANCE_HOSTS, BINANCE_TESTNET_HOSTS, toIntegrationError } from "./client.ts";
export { canonicalQuery, hmacSha256Hex, signQuery } from "./sign.ts";
export { BinanceSymbolTable, parseSymbolShape, toInstrument } from "./symbols.ts";
export default binanceModule;
