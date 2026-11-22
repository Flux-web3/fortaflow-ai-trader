import type { ProviderId } from "./symbols.ts";

/**
 * No live provider is enabled until its exact FortaFlow operation has an approved
 * entitlement. Yahoo is restricted (P5); Binance REST is pending review (P4).
 *
 * The owner-only Auth gate is an independent access-control layer, not a licence.
 * Keep the route closed until P4 is reviewed and a separate change explicitly enables it.
 */
export function isMarketDataProviderEnabled(_provider: ProviderId): boolean {
  return false;
}
