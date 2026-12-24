/**
 * FFB-105 — how existing source fields map onto MAVI measure types (read-only).
 *
 * The crypto VIE contract labels a candle's volume field with a 4-value `VolumeSemantics`
 * ("traded" | "quoted_size" | "tick_volume" | "none"), and provider datasets document what
 * their `volume` / `trade_count` columns mean. This module classifies those into MAVI's
 * typed measures WITHOUT changing the VIE contract. "none" becomes `unavailable` — never a
 * measured zero — and a provider's quote-update counter is quote activity, never trades.
 */
import type { VolumeSemantics } from "../vie/events";
import type { MeasureType, MeasureUnit, SemanticsBasis } from "./measures";

export interface Classification {
  measureType: MeasureType | null;
  unit: MeasureUnit | null;
  /** When `measureType` is null, the field carries no usable activity measure. */
  state: "classified" | "unavailable";
  semanticsBasis: SemanticsBasis;
  note: string;
}

/** A VIE candle volume label, for a broker feed or a non-broker source. */
export function classifyVieVolume(
  sem: VolumeSemantics,
  source: { brokerFeed: boolean },
): Classification {
  switch (sem) {
    case "traded":
      return {
        measureType: "EXECUTED_TRADE_VOLUME",
        unit: "base_units",
        state: "classified",
        semanticsBasis: "source_documented",
        note: "Executed quantity on this venue/product only.",
      };
    case "quoted_size":
      return {
        measureType: "ORDER_BOOK_DEPTH",
        unit: "base_units",
        state: "classified",
        semanticsBasis: "vendor_statement",
        note: "Quoted (displayed) size, not traded volume. How a bar aggregates quoted size is not documented, so it is not comparable across sources.",
      };
    case "tick_volume":
      return source.brokerFeed
        ? {
            measureType: "BROKER_TICK_ACTIVITY",
            unit: "tick_count",
            state: "classified",
            semanticsBasis: "source_documented",
            note: "Broker price-update count: a feed-activity proxy, never executed volume.",
          }
        : {
            measureType: "QUOTE_ACTIVITY",
            unit: "quote_update_count",
            state: "classified",
            semanticsBasis: "source_documented",
            note: "Quote-update count from a non-broker source.",
          };
    case "none":
      return {
        measureType: null,
        unit: null,
        state: "unavailable",
        semanticsBasis: "source_documented",
        note: "The source provides no activity measure; a zero in the payload is a placeholder, not a measurement.",
      };
  }
}

/**
 * Market History dataset columns, as documented by the provider (24–25 Nov 2026 emails, see
 * docs/mavi/canonical-contract.md). Vendor statements — not yet validated against samples.
 */
export const MARKET_HISTORY_FIELDS: Readonly<
  Record<string, Record<"volume" | "trade_count", Classification>>
> = Object.freeze({
  "fx/global": {
    volume: classifyVieVolume("quoted_size", { brokerFeed: false }),
    trade_count: {
      measureType: "QUOTE_ACTIVITY",
      unit: "quote_update_count",
      state: "classified",
      semanticsBasis: "vendor_statement",
      note: "Counts quote updates, not trades (provider, 23 Nov 2026).",
    },
  },
  "fx/history": {
    volume: classifyVieVolume("none", { brokerFeed: false }),
    trade_count: {
      measureType: "QUOTE_ACTIVITY",
      unit: "quote_update_count",
      state: "classified",
      semanticsBasis: "vendor_statement",
      note: "Counts quote updates, not trades (provider, 23 Nov 2026).",
    },
  },
  "commodities/global": {
    // SWFX CFD quotes for XAUUSD/XAGUSD (provider, 25 Nov 2026): "volume is quoted volume,
    // not exchange volume". trade_count semantics for this dataset were not stated.
    volume: classifyVieVolume("quoted_size", { brokerFeed: false }),
    trade_count: {
      measureType: null,
      unit: null,
      state: "unavailable",
      semanticsBasis: "unvalidated",
      note: "Not documented for this dataset; not used until the provider states its meaning.",
    },
  },
});
