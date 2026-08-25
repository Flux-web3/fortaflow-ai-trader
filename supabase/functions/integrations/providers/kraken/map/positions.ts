/**
 * Kraken `OpenPositions` → `Position`.
 *
 * MARGIN ONLY, AND THAT IS THE WHOLE SCOPE. Kraken Spot's `OpenPositions` reports
 * *margin* positions on the spot exchange — leveraged spot, settled in the quote asset.
 * It is not futures. Kraken Futures is a separate API on a separate host with separate
 * keys, and this adapter does not implement it; `descriptor.ts` declares that absence
 * rather than letting a trader assume one key covers both. An account with no margin
 * trading returns `{}` here, which is a legitimate empty result and not an error.
 *
 * `type` IS `buy`/`sell`, NOT `long`/`short`. Kraken describes the position by the trade
 * that opened it, so a `buy` position is long and a `sell` position is short. The domain
 * type insists `quantity` is positive and `side` carries direction, so nothing is signed
 * here.
 *
 * THERE IS NO ENTRY PRICE FIELD. Kraken sends `cost` — "opening cost of position (quote
 * currency)" — and `vol`, and the entry price is `cost / vol`. That division is done here
 * because a trader's P&L is read against an entry price and leaving it null when it is
 * exactly derivable would be unhelpful; both operands stay in `raw` so the figure is
 * reproducible. `vol === 0` is guarded: a fully closed position can be reported with zero
 * volume and dividing would produce `Infinity`.
 *
 * `net` IS UNREALISED, `value` IS CURRENT VALUE, `margin` IS COMMITTED MARGIN. Kraken's
 * own field notes: `value` is "current value of remaining position", `net` is "unrealised
 * profit/loss of remaining position", `margin` is "initial margin consumed". So `net` is
 * `unrealisedPnl` — *not* `realisedPnl`, which is the mistake to avoid, because `vol_closed`
 * being non-zero makes it tempting to read `net` as the closed portion's result. It is
 * not: Kraken says "remaining position". Realised P&L on the closed part shows up on the
 * closing *fills* (`trade-2.net`), which `map/executions.ts` already records, so putting
 * it here as well would double-count it in any total.
 *
 * MARK PRICE IS DERIVED, LIQUIDATION PRICE IS ABSENT. `value / vol` is the current price
 * of the remaining position, which is what `markPrice` means. Kraken publishes no
 * liquidation price on this endpoint — margin calls are driven by the account-level
 * margin level from `TradeBalance` — so `liquidationPrice` is null. An invented figure on
 * that field would be read as a hard number by anyone sizing a stop.
 */

import type { MarginMode, Position, PositionSide } from "../../../core/types.ts";
import { dataIntegrityError } from "../../../core/errors.ts";
import { flags, isoFromSeconds, num, numOr0, str } from "../scalars.ts";
import type { KrakenSymbolTable } from "../symbols.ts";

/**
 * An `OpenPositions` entry. `value` and `net` appear only when the request asked for
 * `docalcs=true`, which `client.ts` always does — they are the only current-price figures
 * on the endpoint and a position without them has no mark price or unrealised P&L.
 *
 * `net` arrives sign-prefixed, as `"+154186.9728"`. `num()` handles the leading `+`;
 * a regex that expected a bare decimal would drop every profitable position to null.
 */
export interface KrakenPosition {
  ordertxid?: string;
  posstatus?: string;
  pair?: string;
  time?: number;
  type?: string;
  ordertype?: string;
  cost?: string;
  fee?: string;
  vol?: string;
  vol_closed?: string;
  margin?: string;
  value?: string;
  net?: string;
  /** Rollover fee schedule as prose, e.g. "0.0100% per 4 hours". */
  terms?: string;
  rollovertm?: string;
  misc?: string;
  oflags?: string;
  [key: string]: unknown;
}

/** `buy` → long, `sell` → short, anything else refused rather than guessed. */
function sideOf(value: unknown, id: string): PositionSide {
  if (value === "buy") return "long";
  if (value === "sell") return "short";
  throw dataIntegrityError(
    `Kraken position ${id} has type "${String(value)}", which is neither buy nor sell, so ` +
      `it was not saved rather than being saved on a guessed direction.`,
    { providerId: "kraken", capability: "positions" },
  );
}

/**
 * `numerator / denominator`, or null when the division would not mean anything.
 *
 * Every derived figure in this file is a quotient over `vol` or `margin`, and both can be
 * zero — a fully closed position reports `vol: "0.00000000"`. `Infinity` is not a price,
 * and `NaN` in a numeric column is worse than an absent one, so the guard is here once
 * rather than at each call site. The tiny rounding pass absorbs float noise: Kraken's
 * `cost / margin` is exact by construction (104610.52842 / 20922.10568 is precisely 5),
 * and without it that lands as 4.999999999999999 in a leverage column.
 */
function quotient(numerator: number | null, denominator: number): number | null {
  if (numerator === null || denominator === 0 || !Number.isFinite(denominator)) return null;
  const value = numerator / denominator;
  if (!Number.isFinite(value)) return null;
  return Math.round(value * 1e8) / 1e8;
}

/**
 * WHY THIS FILE AGGREGATES AND THE OTHER MAPPERS DO NOT.
 *
 * `OpenPositions` is keyed by the transaction id of the order that *opened* each position,
 * so a trader who bought XBT on margin three times has three entries with the same pair
 * and the same side. `CONFLICT_KEYS.positions` is
 * `(user_id, account_id, provider_symbol, side)` — no external id — because that is what a
 * position's identity is on most providers. Writing Kraken's three entries through that
 * key would upsert them onto one row and leave whichever arrived last, reporting a third
 * of the trader's real exposure as if it were all of it. Silently.
 *
 * So the entries are consolidated here into one position per (pair, side), which is also
 * what the trader sees on Kraken's own positions screen. The arithmetic is additive and
 * exact: quantities, costs, margins, values and unrealised P&L sum; the entry price
 * becomes `Σcost / Σvol`, which is the volume-weighted average entry rather than an
 * average of averages; `openedAt` is the earliest opening time. Every original entry,
 * with its own txid, survives in `raw.positions`, so the constituent legs are recoverable.
 *
 * `externalId` is the single txid when a group has exactly one member and null when it has
 * several — the domain type reserves null for "identified only by symbol and side", which
 * is precisely what an aggregate is.
 */
interface PositionGroup {
  pair: string;
  side: PositionSide;
  vol: number;
  closed: number;
  cost: number;
  margin: number;
  fee: number;
  value: number | null;
  net: number | null;
  openedAtSeconds: number | null;
  txids: string[];
  entries: Array<KrakenPosition & { txid: string }>;
}

/** Sum that stays null once any member is missing — a partial total is a wrong total. */
const addOptional = (total: number | null, next: number | null): number | null =>
  total === null || next === null ? null : total + next;

/**
 * Kraken's margin is cross, and that is from the mechanics rather than from a field.
 *
 * The endpoint publishes no margin-mode flag. What Kraken documents is that margin level
 * is computed across the whole account — it is `ml` on `TradeBalance`, one number for the
 * account, not one per position — and that all positions draw on the same collateral. A
 * margin call liquidates against that account-level figure, so no position here is
 * isolated in the sense the domain type means. `unknown` would be the safer-looking answer
 * and the less accurate one: it would leave every Kraken margin position displaying no
 * risk mode at all when the mode is determinable from how the account works.
 */
const MARGIN_MODE: MarginMode = "cross";

/**
 * Group the response by (pair, side), accumulating as we go.
 *
 * `posstatus: "closed"` entries are dropped. Kraken should not return them from
 * `OpenPositions` at all, but the field exists and a closed leg contributes nothing to
 * open exposure while its cost would inflate the group's average entry price.
 */
function groupPositions(positions: Record<string, KrakenPosition>): PositionGroup[] {
  const groups = new Map<string, PositionGroup>();
  for (const [txid, entry] of Object.entries(positions)) {
    if (!entry || typeof entry !== "object") continue;
    if (entry.posstatus === "closed") continue;
    const pair = str(entry.pair) ?? "";
    const side = sideOf(entry.type, txid);
    // U+0000 as the separator, written as an escape rather than embedded raw: a
    // raw NUL makes this file binary to git and to ripgrep, which then report
    // "Binary file matches" and skip its contents during a search. The delimiter
    // itself has to be something a Kraken pair name cannot contain, which rules
    // out `/` and `.`; the runtime value is unchanged by the spelling.
    const key = `${pair}\u0000${side}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        pair,
        side,
        vol: 0,
        closed: 0,
        cost: 0,
        margin: 0,
        fee: 0,
        value: 0,
        net: 0,
        openedAtSeconds: null,
        txids: [],
        entries: [],
      };
      groups.set(key, group);
    }
    group.vol += numOr0(entry.vol);
    group.closed += numOr0(entry.vol_closed);
    group.cost += numOr0(entry.cost);
    group.margin += numOr0(entry.margin);
    group.fee += numOr0(entry.fee);
    group.value = addOptional(group.value, num(entry.value));
    group.net = addOptional(group.net, num(entry.net));
    const seconds = num(entry.time);
    if (seconds !== null && seconds > 0) {
      group.openedAtSeconds = group.openedAtSeconds === null
        ? seconds
        : Math.min(group.openedAtSeconds, seconds);
    }
    group.txids.push(txid);
    group.entries.push({ txid, ...entry });
  }
  return [...groups.values()];
}

/**
 * `OpenPositions` → `Position[]`, one row per (pair, side).
 *
 * `quantity` is `vol - vol_closed`, and that reading is worth defending because getting it
 * backwards misstates exposure. Kraken reports `vol` and `vol_closed` as separate fields
 * and qualifies `value` and `net` as belonging to the "remaining position" — both of which
 * only make sense if `vol` is the volume the position was *opened* with rather than what is
 * left of it. `cost` is likewise documented as the "opening cost", which is why the entry
 * price divides by `vol` and the mark price divides by the remainder. Should Kraken ever
 * contradict that, `raw.positions` holds both original strings for every leg, so the
 * correction is one line here and is retroactively verifiable against stored rows.
 *
 * A group whose remainder is zero is dropped rather than written as a flat position: it is
 * closed, and its history lives in the closing fills.
 *
 * `updatedAt` is null because the endpoint has no update timestamp — it is a snapshot, and
 * `rollovertm` is the *next* rollover charge, not the last change. The engine stamps its
 * own observation time on the row it writes; inventing one from `rollovertm` would date a
 * reading to the future.
 */
export function toPositions(
  positions: Record<string, KrakenPosition>,
  symbols: KrakenSymbolTable,
): Position[] {
  const rows: Position[] = [];
  for (const group of groupPositions(positions)) {
    const remaining = Math.max(group.vol - group.closed, 0);
    if (remaining === 0) continue;
    const parts = symbols.parse(group.pair);
    rows.push({
      providerSymbol: group.pair,
      symbol: parts.normalised,
      instrumentKind: parts.kind,
      externalId: group.txids.length === 1 ? group.txids[0] ?? null : null,
      side: group.side,
      quantity: remaining,
      entryPrice: quotient(group.cost, group.vol),
      markPrice: quotient(group.value, remaining),
      liquidationPrice: null,
      unrealisedPnl: group.net,
      realisedPnl: null,
      leverage: quotient(group.cost, group.margin),
      marginMode: MARGIN_MODE,
      margin: group.margin,
      openedAt: isoFromSeconds(group.openedAtSeconds),
      updatedAt: null,
      raw: {
        positions: group.entries,
        aggregate: {
          legs: group.txids.length,
          volume: group.vol,
          volume_closed: group.closed,
          volume_remaining: remaining,
          cost: group.cost,
          margin: group.margin,
          fee: group.fee,
          value: group.value,
          net: group.net,
        },
      },
    });
  }
  return rows.sort((left, right) =>
    left.providerSymbol === right.providerSymbol
      ? left.side.localeCompare(right.side)
      : left.providerSymbol.localeCompare(right.providerSymbol)
  );
}

/** Kraken's `misc` flags on a position, for a caller that wants them without `raw`. */
export const positionFlags = (position: KrakenPosition): Set<string> => flags(position.misc);
