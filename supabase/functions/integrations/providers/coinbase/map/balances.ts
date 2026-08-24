/**
 * Coinbase holdings to `Balance`, and portfolio totals to `AccountSnapshot`.
 *
 * TWO SOURCES, DELIBERATELY
 * A portfolio's holdings can be read two ways, and this file maps both because neither
 * works everywhere.
 *
 * `GET /portfolios/{uuid}` returns `spot_positions`, which carry cost basis and unrealised
 * P&L as well as size — richer, one request, and scoped to the account being synced. It is
 * the preferred source.
 *
 * `GET /accounts` returns the per-currency wallets. It is flat, paginated, carries no cost
 * basis, and is not scoped to a portfolio. It is the fallback for a key whose scope makes
 * the breakdown a 403.
 *
 * THE FREE/LOCKED SPLIT DIFFERS BETWEEN THEM
 * A wallet reports `available_balance` and `hold`, and its total is their sum — that is one
 * of the few providers where the sum is right, because a Coinbase wallet holds nothing that
 * is not in one of the two.
 *
 * A spot position reports `total_balance_crypto` and `available_to_trade_crypto`, so the
 * *locked* amount is the difference rather than a field. Clamped at zero, because the two
 * figures are computed at different points in Coinbase's pipeline and a rounding
 * disagreement should not produce a negative hold.
 *
 * WHY THE FIAT FIELDS ARE NOT USED FOR SIZE
 * `total_balance_fiat` is the holding's USD value, not its size. Writing it into
 * `Balance.total` would report 0.5 BTC as a balance of 30,000 BTC. The crypto-denominated
 * fields are the sizes; the fiat ones are valuations and belong to the snapshot.
 */

import type { AccountSnapshot, Balance } from "../../../core/types.ts";
import type { CoinbaseAccount, PortfolioBalances, SpotPosition } from "../payloads.ts";
import { amount, amountCurrency, magnitude, num, text } from "../scalars.ts";

/** One per-currency wallet as a balance, or null when it has no asset code. */
export function fromAccount(account: CoinbaseAccount): Balance | null {
  const asset = text(account.currency).toUpperCase();
  // Without a currency the row cannot be attributed to an asset, and `balances` conflicts
  // on `(user_id, account_id, asset)` — a blank asset would collide with the next one.
  if (!asset) return null;

  const free = magnitude(amount(account.available_balance));
  const locked = magnitude(amount(account.hold));

  return {
    asset,
    free,
    locked,
    // The sum, which for a Coinbase wallet is the whole holding: available plus held is
    // everything the wallet contains. There is no separate wallet total to read.
    total: free + locked,
    raw: account,
  };
}

/** One breakdown holding as a balance, or null when it has no asset code. */
export function fromSpotPosition(position: SpotPosition): Balance | null {
  const asset = text(position.asset).toUpperCase();
  if (!asset) return null;

  const total = magnitude(position.total_balance_crypto);
  const free = magnitude(position.available_to_trade_crypto);

  return {
    asset,
    free,
    // Derived, not reported. Clamped so that a rounding disagreement between Coinbase's
    // two figures cannot surface as a negative hold.
    locked: Math.max(total - free, 0),
    total,
    raw: position,
  };
}

/** Every mappable wallet in a listing, unidentifiable ones dropped. */
export function toBalances(accounts: CoinbaseAccount[] | undefined): Balance[] {
  const balances: Balance[] = [];
  for (const account of accounts ?? []) {
    const mapped = fromAccount(account);
    if (mapped) balances.push(mapped);
  }
  return balances;
}

/** Every mappable holding in a breakdown, unidentifiable ones dropped. */
export function toBalancesFromBreakdown(positions: SpotPosition[] | undefined): Balance[] {
  const balances: Balance[] = [];
  for (const position of positions ?? []) {
    const mapped = fromSpotPosition(position);
    if (mapped) balances.push(mapped);
  }
  return balances;
}

/**
 * Portfolio totals as an `AccountSnapshot` — the equity curve's raw material.
 *
 * BALANCE VERSUS EQUITY ON AN EXCHANGE
 * The distinction is borrowed from margin trading, where `balance` is settled cash and
 * `equity` is that plus open profit. Coinbase reports `total_balance` as the portfolio's
 * whole marked-to-market value, which is already the equity figure, so both fields are set
 * from it and the unrealised components are reported alongside rather than added again.
 * Adding them would double-count every open perp.
 *
 * `marginUsed`/`marginFree`/`leverage` are null: Coinbase publishes no portfolio-level
 * margin figures in this response, and a computed guess in a field a trader reads as fact
 * is worse than an honest blank.
 */
export function toAccountSnapshot(
  balances: PortfolioBalances | undefined,
  observedAt: string,
  fallbackCurrency = "USD",
): AccountSnapshot {
  const total = balances?.total_balance;
  // Both perp and futures P&L, summed only when present, so a spot-only portfolio reports
  // null rather than a misleading zero.
  const perp = num(balances?.perp_unrealized_pnl?.value);
  const futures = num(balances?.futures_unrealized_pnl?.value);
  const unrealised = perp === null && futures === null ? null : (perp ?? 0) + (futures ?? 0);

  return {
    providerName: "Coinbase Advanced Trade",
    currency: amountCurrency(total) ?? fallbackCurrency,
    balance: amount(total),
    equity: amount(total),
    leverage: null,
    marginUsed: null,
    marginFree: null,
    unrealisedPnl: unrealised,
    observedAt,
    raw: balances ?? null,
  };
}
