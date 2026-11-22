import type { ProviderId } from "./symbols.ts";

/** Yahoo remains disabled until express written permission is obtained and reviewed. */
export function isMarketDataProviderEnabled(provider: ProviderId): provider is "binance" {
  return provider === "binance";
}
