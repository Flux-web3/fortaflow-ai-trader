/**
 * `GET /api/v5/account/balance` → `Balance[]` and `AccountSnapshot`.
 *
 * THE SHAPE: ONE ROW, MANY DETAILS. The endpoint returns a single-element array whose
 * one object carries the account-wide figures — `totalEq`, `imr`, `mgnRatio` — and a
 * `details[]` with one entry per currency held. So the balance list comes from
 * `details` and the snapshot comes from the row above it, which is why one payload
 * feeds two mappers here.
 *
 * `total` IS READ, NOT COMPUTED. `core/types.ts` is explicit that `total` must come from
 * the provider rather than from `free + locked`, and OKX is exactly the case that rule
 * was written for: `eq` on a unified account includes unrealised derivatives profit and
 * cross-margin collateral that appear in neither `availBal` nor `frozenBal`. Adding the
 * two components would produce a number that disagrees with the figure on OKX's own
 * screen, and the trader would be right and we would be wrong.
 *
 * `cashBal` is preferred over `eq` for `total` because it is the wallet figure — what is
 * actually held in the currency — while `eq` folds in the mark-to-market of open
 * positions margined in it. A balance row that moved because a perpetual ticked is a
 * balance row that cannot be reconciled against a ledger. `eq` is the fallback for the
 * account levels where `cashBal` is not populated.
 */

import type { AccountSnapshot, Balance, IsoInstant } from "../../../core/types.ts";
import { num, numOr } from "./scalars.ts";

/** One entry in `details[]`. Every value is a decimal string; see `scalars.ts`. */
export interface OkxBalanceDetail {
  ccy?: string;
  /** Equity in the currency, including unrealised P&L on positions margined in it. */
  eq?: string;
  /** Cash balance. The wallet figure, and what `total` is taken from. */
  cashBal?: string;
  /** Available balance — spendable now. */
  availBal?: string;
  /** Available equity, populated instead of `availBal` on margin account levels. */
  availEq?: string;
  /** Frozen balance: held by open orders and by pending withdrawals. */
  frozenBal?: string;
  ordFrozen?: string;
  /** Unrealised P&L on positions margined in this currency. */
  upl?: string;
  liab?: string;
  interest?: string;
  eqUsd?: string;
  uTime?: string;
  [key: string]: unknown;
}

/** The single top-level row. Account-wide figures, all USD-valued where noted. */
export interface OkxBalanceRow {
  uTime?: string;
  /** Total equity of the account, valued in USD. */
  totalEq?: string;
  /** Equity usable as margin, in USD. Blank on account level 1. */
  adjEq?: string;
  /** Initial margin requirement, USD. Blank outside multi-currency/portfolio margin. */
  imr?: string;
  /** Maintenance margin requirement, USD. */
  mmr?: string;
  mgnRatio?: string;
  /** Margin frozen for pending orders, USD. */
  ordFroz?: string;
  notionalUsd?: string;
  details?: OkxBalanceDetail[];
  [key: string]: unknown;
}

/**
 * Every currency with a non-zero holding.
 *
 * Zero rows are dropped. OKX returns a `details` entry for a currency the account once
 * held and has since emptied, and writing those would leave a trader's balance list
 * full of dust rows for assets they no longer own. "Non-zero" is judged across all
 * three figures rather than on `total` alone, because a currency whose entire holding
 * is frozen by an open order has `cashBal` populated and would survive either way —
 * but one that only carries unrealised P&L would not, and that is a real holding.
 */
export function toBalances(details: OkxBalanceDetail[] | undefined): Balance[] {
  const balances: Balance[] = [];
  for (const detail of details ?? []) {
    const asset = (detail.ccy ?? "").trim().toUpperCase();
    if (!asset) continue;

    const free = numOr(detail.availBal ?? detail.availEq, 0);
    const locked = numOr(detail.frozenBal ?? detail.ordFrozen, 0);
    const total = num(detail.cashBal) ?? num(detail.eq) ?? free + locked;

    if (free === 0 && locked === 0 && total === 0) continue;
    balances.push({ asset, free, locked, total, raw: detail });
  }
  return balances;
}

/**
 * The account header.
 *
 * `currency` is `"USD"` because that is the unit OKX values `totalEq`, `imr` and `mmr`
 * in — stated in the V5 documentation for each field — and not because the account is
 * denominated in dollars. A unified account has no denomination; see `map/accounts.ts`.
 *
 * `balance` is null rather than `totalEq`. Equity and balance are different numbers on
 * a leveraged account, and the only way to produce a cash balance here would be to sum
 * `details[].cashBal` across currencies — which would mean adding BTC to USDT to EUR,
 * or converting them at a rate this adapter does not have. Reporting equity twice under
 * two labels would tell a trader with a large floating loss that they have none.
 *
 * `unrealisedPnl` is null for the same reason: `upl` is per-currency and summing it
 * across denominations produces a number that means nothing.
 *
 * `observedAt` comes from the caller's clock rather than from `uTime`, because it
 * records when *we* looked. `uTime` is when OKX last recalculated the account, which on
 * a quiet account can be hours earlier and would make a fresh reading look stale.
 */
export function toAccountSnapshot(
  row: OkxBalanceRow | undefined,
  observedAt: IsoInstant,
): AccountSnapshot {
  return {
    providerName: "OKX",
    currency: "USD",
    balance: null,
    equity: num(row?.totalEq),
    // Not reported account-wide. OKX sets leverage per instrument and per margin mode,
    // so it appears on `Position` instead, where it is a fact rather than an average.
    leverage: null,
    marginUsed: num(row?.imr),
    // `adjEq` is the equity usable as margin and `imr` is what is already committed, so
    // the free figure is their difference — computed only when OKX supplied both, since
    // either being blank (which is the norm below multi-currency margin) would make a
    // subtraction against zero read as "all margin is free".
    marginFree: freeMargin(row),
    unrealisedPnl: null,
    observedAt,
    raw: row ?? null,
  };
}

function freeMargin(row: OkxBalanceRow | undefined): number | null {
  const adjusted = num(row?.adjEq);
  const initial = num(row?.imr);
  if (adjusted === null || initial === null) return null;
  return adjusted - initial;
}
