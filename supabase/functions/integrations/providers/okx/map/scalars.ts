/**
 * String-to-number and string-to-instant coercion for OKX V5, local to this adapter.
 *
 * WHY THIS FILE EXISTS AT ALL
 * V5 has no JSON numbers in the payloads this adapter reads. `fillSz: "0.00192834"`,
 * `fee: "-0.00000192834"`, `ts: "1597026383085"`, `pos: "-1"` — every one of them is a
 * string, which is OKX preserving decimal precision rather than an inconsistency. The
 * normalised model in `core/types.ts` specifies `number` for price, quantity, fee and
 * the balance fields, so the conversion has to happen somewhere. It happens here, once,
 * at the final assignment into a normalised row, and the provider's own strings travel
 * on untouched in each row's `raw`.
 *
 * It lives under `map/` rather than at the provider root because the mappers are its
 * only callers: `client.ts` hands whole rows through without reading a field, and
 * `symbols.ts` already carries its own private copies of the two it needs.
 *
 * `""` MAPS TO NULL AND NEVER TO ZERO. This is the trap the file is shaped around. OKX
 * returns an empty string for a field that does not apply to the instrument type rather
 * than omitting it — `px` on a market order, `liqPx` on a spot balance, `lever` on
 * SPOT — and `Number("")` is `0`. A market order recorded as having a limit price of
 * zero, or a position with a liquidation price of zero, is a number a trader will read
 * off a dashboard and act on.
 */

import type { IsoInstant } from "../../../core/types.ts";

/** A finite number, or null. Never `NaN`, never `0` from an empty string. */
export function num(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/** A finite number with a floor under it, for the fields a row cannot be built without. */
export const numOr = (value: unknown, fallback: number): number => num(value) ?? fallback;

/**
 * Magnitude.
 *
 * Every quantity in `core/types.ts` is specified positive with the direction on its own
 * column, and OKX signs `pos` negative for a short in net mode. Stripping the sign here
 * rather than at each call site is what stops a short position being stored as a
 * negative size that every consumer then has to know about.
 */
export const magnitude = (value: unknown): number => Math.abs(num(value) ?? 0);

/** A trimmed string, or `""` — the shape `Transaction.description` is specified as. */
export const text = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

/**
 * `"1597026383085"` → `"2020-08-10T02:26:23.085Z"`, or null.
 *
 * OKX timestamps are Unix milliseconds as a decimal string, everywhere, on every
 * endpoint. Guarded against a value that is not a plausible instant rather than merely
 * against `NaN`: `new Date(0).toISOString()` is a valid 1970 timestamp and would put a
 * fill fifty years in the past at the front of every sorted history, which reads as
 * corrupted data rather than as the missing field it actually is.
 */
export function isoFromMs(value: unknown): IsoInstant | null {
  const ms = num(value);
  if (ms === null || ms <= 0) return null;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

/** An ISO instant with a fallback, for the timestamps a row is keyed or sorted on. */
export const isoFromMsOr = (value: unknown, fallback: IsoInstant): IsoInstant =>
  isoFromMs(value) ?? fallback;

/**
 * OKX's booleans, which arrive as `"true"`/`"false"` strings on some endpoints and as
 * real JSON booleans on others.
 *
 * Returns null for anything else rather than false, because `reduceOnly` and `postOnly`
 * in `core/types.ts` are `boolean | null` precisely so that "the provider did not say"
 * is distinguishable from "the provider said no".
 */
export function flag(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return null;
  const normalised = value.trim().toLowerCase();
  if (normalised === "true") return true;
  if (normalised === "false") return false;
  return null;
}
