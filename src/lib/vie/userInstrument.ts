/**
 * Builds the canonical instrument a user declares for their own file (personal import UI).
 *
 * Venue- and product-qualified like every VIE instrument; nothing is inferred from the
 * file. Only Spot and linear perpetuals are offered: inverse contracts stay unsupported.
 * Symbols and assets are upper-cased and validated by `defineInstrument`.
 */
import { decimal } from "./decimal";
import { type CanonicalInstrument, defineInstrument, type VenueId } from "./instrument";

export interface DeclaredInstrument {
  venue: VenueId;
  productType: "spot" | "linear_perpetual";
  symbol: string;
  baseAsset: string;
  quoteAsset: string;
}

export const INTERVAL_OPTIONS = [
  { label: "1 minute", value: "1m", ms: 60_000 },
  { label: "5 minutes", value: "5m", ms: 300_000 },
  { label: "15 minutes", value: "15m", ms: 900_000 },
  { label: "1 hour", value: "1h", ms: 3_600_000 },
  { label: "4 hours", value: "4h", ms: 14_400_000 },
  { label: "1 day", value: "1d", ms: 86_400_000 },
] as const;

export function declaredInstrument(d: DeclaredInstrument): CanonicalInstrument {
  const up = (s: string) => s.trim().toUpperCase();
  return defineInstrument({
    venue: d.venue,
    productType: d.productType,
    venueInstrumentId: up(d.symbol),
    baseAsset: up(d.baseAsset),
    quoteAsset: up(d.quoteAsset),
    settlementAsset: up(d.quoteAsset),
    contractMultiplier: d.productType === "spot" ? null : decimal("1"),
    quantityUnit: "base",
    priceDecimals: 8,
    quantityDecimals: 8,
    tickSize: decimal("0.00000001"),
    minQuantity: decimal("0.00000001"),
    symbolMapVersion: "user-declared-v1",
    metadataVersion: "user-declared",
    effectiveFrom: "2000-01-01T00:00:00Z",
  });
}

export function intervalLabel(ms: number): string {
  return INTERVAL_OPTIONS.find((o) => o.ms === ms)?.label ?? `${Math.round(ms / 60_000)} min`;
}
