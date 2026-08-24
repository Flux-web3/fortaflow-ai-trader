/**
 * `GET /api/v5/account/positions` → `Position[]`.
 *
 * THE TRAP: `posSide` IS `"net"` MORE OFTEN THAN IT IS A DIRECTION.
 * OKX has two position modes. In `long_short_mode` a position row carries
 * `posSide: "long"` or `"short"` and `pos` is a positive size. In `net_mode` — which is
 * the default, and the only mode a SPOT/MARGIN or Simple-mode account has —
 * `posSide` is the literal string `"net"` and the direction lives in the *sign of `pos`*:
 * negative is short.
 *
 * `Position.side` is a required `"long" | "short"` and `quantity` is specified positive,
 * so a mapper that read `posSide` alone would record every short on a net-mode account
 * as a long. That is not a subtle discrepancy: it inverts the sign of the trader's
 * exposure and of every P&L attribution downstream of it. The sign of `pos` is therefore
 * the authority whenever `posSide` is not one of the two directions, and
 * `payloads.ts` flags `posMode` as load-bearing for exactly this reason.
 *
 * WHY ZERO-SIZE ROWS ARE DROPPED
 * OKX keeps returning a position row for a short while after it closes, with `pos: "0"`.
 * Positions are a snapshot that is overwritten on every sync rather than appended, so a
 * zero row would show the trader a closed position as open until the next sync happened
 * to omit it. The executions that built and closed it are the history; this is only the
 * present tense.
 */

import type { MarginMode, Position, PositionSide } from "../../../core/types.ts";
import type { OkxSymbolTable } from "../symbols.ts";
import { isoFromMs, magnitude, num, text } from "./scalars.ts";

/** One position row. Strings throughout, and `""` wherever the field does not apply. */
export interface OkxPositionRow {
  instType?: string;
  instId?: string;
  /** OKX's own position id. Stable for the life of the position. */
  posId?: string;
  /** `"long"`, `"short"`, or `"net"` — see the note above. */
  posSide?: string;
  /** Size in contracts for derivatives, in the base currency for MARGIN. Signed in net mode. */
  pos?: string;
  /** The currency `pos` is denominated in, on MARGIN positions. */
  posCcy?: string;
  availPos?: string;
  /** Average entry price. */
  avgPx?: string;
  markPx?: string;
  liqPx?: string;
  /** Unrealised P&L, in the settlement currency. */
  upl?: string;
  uplRatio?: string;
  /** Realised P&L attributed to this position by OKX. */
  realizedPnl?: string;
  pnl?: string;
  fee?: string;
  fundingFee?: string;
  lever?: string;
  /** `"cross"` or `"isolated"`. */
  mgnMode?: string;
  /** Margin committed, on an isolated position. Blank on cross. */
  margin?: string;
  imr?: string;
  mmr?: string;
  mgnRatio?: string;
  /** The settlement currency of the position. */
  ccy?: string;
  /** Creation time, Unix ms as a string. */
  cTime?: string;
  uTime?: string;
  [key: string]: unknown;
}

/**
 * Direction, from `posSide` where OKX states one and from the sign of `pos` where it
 * does not. Defaults to long only when the size is zero — and a zero-size row is
 * dropped before it gets here.
 */
export function sideOf(row: OkxPositionRow): PositionSide {
  const declared = text(row.posSide).toLowerCase();
  if (declared === "long") return "long";
  if (declared === "short") return "short";
  return (num(row.pos) ?? 0) < 0 ? "short" : "long";
}

/** `"cross"`/`"isolated"`, or `"unknown"` for anything else rather than a guess. */
function marginModeOf(value: string | undefined): MarginMode {
  const normalised = text(value).toLowerCase();
  if (normalised === "cross") return "cross";
  if (normalised === "isolated") return "isolated";
  return "unknown";
}

/**
 * One row as a `Position`.
 *
 * `margin` reads `margin` first and falls back to `imr`: OKX populates the former only
 * on isolated positions and the latter is the committed initial margin on a cross one,
 * which is the same quantity under a different name. `externalId` is null rather than
 * synthesised when `posId` is absent — `dedupeKey()` in `core/normalise.ts` falls back
 * to (account, symbol, side), and inventing an id would defeat it.
 */
export function toPosition(row: OkxPositionRow, symbols: OkxSymbolTable): Position {
  const instId = text(row.instId);
  return {
    ...symbols.ref(instId, row.instType),
    externalId: text(row.posId) || null,
    side: sideOf(row),
    quantity: magnitude(row.pos),
    entryPrice: num(row.avgPx),
    markPrice: num(row.markPx),
    liquidationPrice: num(row.liqPx),
    unrealisedPnl: num(row.upl),
    // `realizedPnl` is OKX's own attribution for this position and already nets fees and
    // funding. `pnl` beside it is the realised P&L of the *last* close on the position,
    // not the total, so preferring it would understate anything closed in stages.
    realisedPnl: num(row.realizedPnl) ?? num(row.pnl),
    leverage: num(row.lever),
    marginMode: marginModeOf(row.mgnMode),
    margin: num(row.margin) ?? num(row.imr),
    openedAt: isoFromMs(row.cTime),
    updatedAt: isoFromMs(row.uTime),
    raw: row,
  };
}

/** Every open position, with the closed-but-still-reported rows dropped. */
export function toPositions(
  rows: OkxPositionRow[] | undefined,
  symbols: OkxSymbolTable,
): Position[] {
  const positions: Position[] = [];
  for (const row of rows ?? []) {
    if (!text(row.instId)) continue;
    if (magnitude(row.pos) === 0) continue;
    positions.push(toPosition(row, symbols));
  }
  return positions;
}
