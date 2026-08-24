/**
 * Numeric and time coercion for Coinbase's JSON, local to this adapter.
 *
 * WHY COINBASE NEEDS THIS MORE THAN MOST
 * Every monetary field in Advanced Trade is a **decimal string** — `"10000.00"`,
 * `"0.001"`, `"1.25"` — and not a JSON number. That is a deliberate and welcome choice
 * by Coinbase: a string cannot silently lose the last digit of a satoshi the way an
 * IEEE double can. It does mean nothing can be read straight out of the payload into a
 * numeric column.
 *
 * The domain types in `core/types.ts` specify `number` for price, quantity and fee, so
 * the conversion has to happen somewhere. It happens here, once, and the *exact string
 * Coinbase sent is preserved verbatim in the row's `raw` column* — which is what makes
 * a disputed figure answerable: the number is what we computed with, `raw` is what the
 * provider said, and the trader can be shown both.
 *
 * `core/normalise.ts` is named in `core/types.ts` as the eventual home for these. When
 * it lands, this file is a delete. It mirrors `providers/metatrader/scalars.ts`
 * deliberately, including the function names, so that the two can be replaced together.
 */

import type { IsoInstant } from "../../core/types.ts";

/**
 * A finite number, or null. Never `NaN`.
 *
 * Empty string maps to null rather than zero. Coinbase omits or blanks
 * `average_filled_price` on an order that never filled, and `Number("")` is `0` — which
 * would record a cancelled order as having filled at a price of zero and drag every
 * average that touches it down with it.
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

/** Magnitude, for the fields FortaFlow stores unsigned with the side on its own column. */
export const magnitude = (value: unknown): number => Math.abs(num(value) ?? 0);

/**
 * The `{ value, currency }` pair Coinbase wraps every balance in.
 *
 * Returns the amount only. The currency travels separately because the caller almost
 * always already knows it from the enclosing account, and the two disagreeing is a
 * condition worth surfacing rather than quietly resolving in favour of one of them.
 */
export function amount(value: unknown): number | null {
  if (!value || typeof value !== "object") return null;
  return num((value as { value?: unknown }).value);
}

/** The currency side of the same pair. */
export function amountCurrency(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const currency = (value as { currency?: unknown }).currency;
  return typeof currency === "string" && currency.trim() ? currency.trim() : null;
}

/**
 * An ISO instant, or null.
 *
 * Coinbase serves RFC 3339 with a `Z`, which `Date.parse` handles exactly. Re-emitted
 * through `toISOString()` rather than passed through, so that a provider that starts
 * sending offsets — `+00:00` instead of `Z`, which its own docs use in places — does not
 * produce two spellings of the same instant in a column the engine compares as text.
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
