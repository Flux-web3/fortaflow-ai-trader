/**
 * Numeric and time coercion, local to this adapter.
 *
 * `core/normalise.ts` is documented in `core/types.ts` as the eventual home of
 * `epochMs()` and `dedupeKey()` but is not on disk yet, and the mapping layer cannot
 * wait for it. These four functions are deliberately trivial and deliberately
 * private to the MetaTrader adapter so that when core publishes its own, replacing
 * them is a delete rather than a negotiation.
 *
 * They exist at all because MetaApi's JSON is not as typed as its documentation.
 * `volume` is a number in the schema and arrives as a string from at least one
 * broker's G1 bridge; `profit` is documented required and is absent on a
 * `DEAL_TYPE_BUY_CANCELED`. A mapper that wrote `deal.profit` straight into a
 * numeric column would put `NaN` in the database, and `NaN` in a sum makes every
 * downstream figure `NaN` with no indication of which row caused it.
 */

import type { IsoInstant } from "../../core/types.ts";

/**
 * A finite number, or null. Never `NaN`, which is the whole reason this exists.
 *
 * Empty string maps to null rather than to zero: MetaApi returns `""` for an unset
 * `stopLoss` at some brokers, and `Number("")` is `0`, which would report a stop at
 * the top of the price scale as a stop at zero.
 */
export function num(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** A finite number with a floor under it, for the fields a row cannot be built without. */
export const numOr = (value: unknown, fallback: number): number => num(value) ?? fallback;

/** Magnitude, for the fields FortaFlow stores unsigned with the side on a separate column. */
export const magnitude = (value: unknown): number => Math.abs(num(value) ?? 0);

/**
 * An ISO instant, or null.
 *
 * MetaApi serves `time` as ISO 8601 UTC and `brokerTime` as a space-separated local
 * string in the broker's own timezone with no offset. Only the first is parsed here.
 * The second is unparseable without knowing the broker's zone — the provisioning
 * account model exposes `brokerTimezone` for exactly that reason — and guessing UTC
 * for it would shift a whole history by up to twelve hours, which reads as a working
 * sync that has silently mislabelled every session.
 */
export function isoOrNull(value: unknown): IsoInstant | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) return null;
  return new Date(parsed).toISOString();
}

/** An ISO instant with a fallback, for the timestamps a row is keyed on. */
export const isoOr = (value: unknown, fallback: IsoInstant): IsoInstant =>
  isoOrNull(value) ?? fallback;

/** A trimmed string, or "" — the shape `Transaction.description` is specified as. */
export const text = (value: unknown): string => (typeof value === "string" ? value.trim() : "");
