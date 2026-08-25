/**
 * Numeric and time coercion, local to this adapter.
 *
 * `core/normalise.ts` is documented in `core/types.ts` as the eventual home of `epochMs()`
 * and `dedupeKey()` but is not on disk yet, and the mapping layer cannot wait for it. These
 * functions are deliberately trivial and deliberately private to the MetaTrader adapter so
 * that when core publishes its own, replacing them is a delete rather than a negotiation.
 *
 * They exist at all because of where their input comes from. Nothing here is reading a
 * vendor's HTTP response any more: the connector on the trader's machine serialises what
 * MQL5 handed it, the `connector` Edge Function stores that object untouched in a `jsonb`
 * column, and these functions run when a mapper reads it back out. Two properties of that
 * path are what the guards are for.
 *
 * FIRST, EVERY FIELD IS ALWAYS PRESENT AND OFTEN NULL. The connector's `_map()` assigns
 * every key in its spec unconditionally, coercing an attribute the terminal did not publish
 * to `None`. So a mapper sees `null`, not `undefined` — and `Number(null)` is `0`, not
 * `NaN`. That is the dangerous direction: a `NaN` is visible the moment it reaches a sum,
 * whereas a zero that means "the terminal said nothing" is indistinguishable from a zero the
 * terminal actually reported, forever.
 *
 * SECOND, THE VALUES CROSSED TWO SERIALISERS. Python `json.dumps` on the way out, Postgres
 * `jsonb` on the way back, PostgREST between. Numbers survive that intact today, and the
 * string branch below is a seam guard rather than a claim about the connector: it costs one
 * `typeof` and it means a value that arrives quoted is read rather than silently zeroed.
 */

import type { IsoInstant } from "../../core/types.ts";

/**
 * A finite number, or null. Never `NaN`, and never a zero that was not reported.
 *
 * A zero that reaches here is a real zero and is returned as one. That is not a detail to
 * be tidied away: a commission of nothing, a swap of nothing and a floating profit of
 * exactly nothing are all facts a broker reports, and a helper that treated them as absent
 * would erase the difference between a free trade and an unpriced one. The only field where
 * MetaTrader's zero means "unset" is a price level, and that case is `level()` below —
 * separated deliberately so the inversion applies to two fields and not to twenty.
 *
 * `Number.isFinite` still earns its place. `JSON.parse` rejects a bare `NaN` or `Infinity`
 * outright, so a non-finite float from Python fails the whole ingest request rather than
 * landing here as a number — but `Number("Infinity")` is `Infinity`, so the string branch
 * can produce one, and an infinity in a numeric column poisons every aggregate over it.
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

/**
 * A price level, where MetaTrader spells "not set" as `0.0`.
 *
 * THIS IS THE OPPOSITE COERCION TO `num()`, AND IT IS ONLY CORRECT FOR STOP AND LIMIT
 * LEVELS. MQL5's structures are flat C structs with no nullable fields, so `POSITION_SL` on
 * a position with no stop loss reads back as `0.0` — the same value a position stopped at
 * zero would carry, except that no instrument trades at zero and so the second reading never
 * occurs. Returned verbatim, that zero says the trader has a stop at the bottom of the price
 * scale: a long with no protection would be reported as a long protected all the way down,
 * and every risk figure computed from it — risk per trade, R multiple, distance to stop —
 * would be wrong in the direction that makes an unprotected account look safe.
 *
 * The previous version of this file solved the mirror image of the same problem: MetaApi
 * serialised an unset stop as `""`, `Number("")` is `0`, and `num()` refused empty strings
 * to stop exactly that. The failure mode is unchanged, the spelling of "unset" is not, so
 * the guard moved rather than disappeared. `""` still maps to null in `num()`, but it does so
 * now because an empty string is not a number, not because a broker meant something by it.
 *
 * The connector already applies this rule at the source (`_level()` in
 * `connector/fortaflow_connector/adapters/mt5.py`), and it is applied again here on purpose.
 * The two guards are on opposite sides of a network boundary and of a schema migration:
 * anything that writes a `provider_*` row without going through that connector — a fixture,
 * a backfill script, a second platform adapter — reaches the mappers without ever having met
 * the first one.
 *
 * Note what is NOT claimed: a zero here is read as "no level set", not as "the level is
 * unknown". Those are the same for a stop loss and the distinction has no consumer yet, but
 * if one appears it needs a third state on the wire, not a fourth reading of `0.0`.
 */
export function level(value: unknown): number | null {
  const parsed = num(value);
  return parsed === null || parsed === 0 ? null : parsed;
}

/** A finite number with a floor under it, for the fields a row cannot be built without. */
export const numOr = (value: unknown, fallback: number): number => num(value) ?? fallback;

/** Magnitude, for the fields FortaFlow stores unsigned with the side on a separate column. */
export const magnitude = (value: unknown): number => Math.abs(num(value) ?? 0);

/**
 * An ISO instant, or null.
 *
 * The connector converts every time field before it leaves the machine: `time` is epoch
 * seconds and `timeMsc` is epoch milliseconds, and both arrive here as ISO-8601 UTC ending
 * in `Z`. So this parses one shape and re-emits it canonically, which is close to a no-op
 * and is kept because the input is a `jsonb` value rather than a typed column.
 *
 * Two things it must get right. Epoch `0` never reaches it — the connector maps a zero
 * timestamp to `None`, because MQL5 uses `0` for "never" on fields like `ORDER_TIME_EXPIRATION`
 * and `new Date(0)` would date a good-till-cancelled order's expiry to January 1970, putting
 * it outside every window the UI queries. And the millisecond fields keep their milliseconds:
 * the connector builds them with integer arithmetic, so its microsecond component is always a
 * whole number of milliseconds and the round trip through `Date` truncates nothing real. That
 * matters because two deals on the same position can share a second, and a sub-second ordering
 * is the only thing that distinguishes them.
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
