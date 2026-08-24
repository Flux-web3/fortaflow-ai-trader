/**
 * Numeric and time coercion for Kraken's payloads.
 *
 * Local to this adapter and deliberately trivial, for the same reason
 * `providers/metatrader/scalars.ts` is: `core/normalise.ts` is named in
 * `core/types.ts` as the eventual home of `epochMs()` but is not on disk, and the
 * mapping layer cannot wait for it. When core publishes its own, this file is a
 * delete rather than a negotiation.
 *
 * WHAT KRAKEN ACTUALLY SENDS, AND WHY THAT MATTERS
 * Money arrives as decimal *strings* — `price: "30010.00000"`, `fee: "0.00000"`,
 * `vol: "0.02000000"` — which is the good case, because the string is exact. The
 * domain types in `core/types.ts` declare these fields as `number`, so the conversion
 * happens exactly once, here, and the untouched string survives in the row's `raw`
 * column. That is the arrangement the whole layer depends on: a trader disputing a
 * figure is shown Kraken's own characters, not our float. Every mapper in this
 * provider passes the entire provider object through to `raw` for that reason.
 *
 * Time arrives as a float count of *seconds*: `time: 1688667796.8802`. Two traps in
 * that one value. Multiplying by 1000 and rounding gives 1688667796880 rather than
 * 1688667796880.2, which is correct — a millisecond is the finest resolution an ISO
 * string carries and `provider_executions.executed_at` is a timestamptz. But treating
 * the number as milliseconds, which is what every other exchange sends, dates the fill
 * to January 1970 and hides fifty years of history behind a sort.
 */

import type { IsoInstant } from "../../core/types.ts";

/**
 * A finite number, or null. Never `NaN`.
 *
 * Empty string maps to null rather than to zero because Kraken returns `""` for
 * `misc`, for an unset `limitprice` and for `subtype` on most ledger entries, and
 * `Number("")` is `0` — which would report an untriggered stop as a stop at zero.
 */
export function num(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** A number where the schema promises one and a zero is the honest default. */
export const numOr0 = (value: unknown): number => num(value) ?? 0;

/** Kraken's decimal string, kept verbatim, or null. For `raw` and for comparisons. */
export function decimal(value: unknown): string | null {
  if (typeof value === "string" && value.trim() !== "") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

/**
 * Float seconds → ISO instant. Null for anything unusable, including Kraken's `0`.
 *
 * Zero is not the epoch here: Kraken writes `starttm: 0` and `expiretm: 0` to mean
 * "not set", and rendering those as 1970-01-01 would put a phantom start date on every
 * ordinary order.
 */
export function isoFromSeconds(value: unknown): IsoInstant | null {
  const seconds = num(value);
  if (seconds === null || seconds <= 0) return null;
  const ms = Math.round(seconds * 1000);
  if (!Number.isSafeInteger(ms)) return null;
  return new Date(ms).toISOString();
}

/** Epoch seconds from an ISO instant, for Kraken's `start`/`end` window bounds. */
export function secondsFromIso(value: string): number {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

/** A string field, trimmed, or null. Kraken uses `""` where most APIs omit the key. */
export function str(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

/** Kraken's comma-delimited `misc`/`oflags` fields as a set of flags. */
export function flags(value: unknown): Set<string> {
  const raw = str(value);
  if (raw === null) return new Set();
  return new Set(
    raw
      .split(",")
      .map((flag) => flag.trim())
      .filter((flag) => flag !== ""),
  );
}
