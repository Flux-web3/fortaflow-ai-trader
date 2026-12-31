import type { ProviderId } from "./symbols.ts";

/**
 * Which price source this function may ask, by the owner's decisions D-1 and D-2 (R-16).
 *
 * Yahoo's terms forbid automated collection without permission, so it is never asked: its adapter is gone, and no
 * setting brings it back. Binance's public API is for the owner's own use only: `index.ts` refuses everybody but
 * MARKET_DATA_OWNER_USER_ID, and everybody while that is not set. That check limits access. It is not a licence.
 */
export function mayAsk(provider: ProviderId): provider is "binance" {
  return provider === "binance";
}
