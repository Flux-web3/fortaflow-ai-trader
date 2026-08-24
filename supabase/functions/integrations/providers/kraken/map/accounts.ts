/**
 * Kraken account identity and `TradeBalance` → `AccountSnapshot`.
 *
 * KRAKEN HAS NO ACCOUNT ID, SO ONE IS SYNTHESISED AND MUST NEVER CHANGE.
 * `ProviderAccount.externalId` is "half of the uniqueness key the account row is upserted
 * on", and Kraken Spot publishes nothing that can serve as one: there is no endpoint that
 * names the account, and the API key itself must never be stored in an id. So the constant
 * `"spot"` is used — the same approach `core/types.ts` prescribes for Binance's unnamed
 * spot wallet — and changing it later would orphan every row ever written against it,
 * silently doubling a trader's history rather than updating it.
 *
 * ONE ACCOUNT, NOT SEVERAL, AND THAT IS A DELIBERATE LIMIT.
 * A Kraken key can address named sub-wallets and, for institutional accounts, subaccounts,
 * but selecting one is undocumented for the authenticated reads this adapter uses and — the
 * decisive part — the signature covers only the request body, so there is no confirmed way
 * to prove a call was scoped to a particular wallet. Kraken Futures is a separate API on a
 * separate host with its own keys and is not implemented at all. Both absences are declared
 * in `descriptor.ts` rather than approximated here, because a futures position missing from
 * a portfolio is better than a spot balance labelled as futures.
 *
 * `TradeBalance` IS A MARGIN VIEW, AND ITS FIELDS ARE TWO-LETTER.
 * From Kraken's schema: `eb` equivalent balance (all assets valued in the requested
 * currency), `tb` trade balance (assets available for margin), `m` margin amount of open
 * positions, `n` unrealised net P&L of open positions, `c` cost basis of open positions,
 * `v` current floating valuation, `e` equity (`tb + n`), `mf` free margin (`e - m`), `ml`
 * margin level (`e / m` as a percentage), `uv` unexecuted value.
 *
 * `equity` MAPS TO `e` AND `balance` TO `tb`, NOT TO `eb`. This is the field pair worth
 * getting right. `tb` is the collateral figure Kraken itself computes margin against, and
 * `e` is that plus unrealised P&L — exactly the broker semantics of balance and equity that
 * `AccountSnapshot` was shaped around for MetaTrader. `eb` includes assets that cannot be
 * used as margin, so using it as `balance` would make `equity - balance` stop equalling
 * unrealised P&L and quietly break every derived figure. `eb` is preserved in `raw`.
 *
 * `ml` IS A PERCENTAGE AND IS ABSENT WITH NO OPEN POSITIONS. Kraken omits `ml` entirely
 * when `m` is zero — there is no margin level when nothing is margined — so it is read as
 * optional rather than defaulted to zero, which would read as an account on the brink of
 * liquidation. It has no home on `AccountSnapshot`; it stays in `raw`, where the account
 * health view can find it.
 */

import type { AccountSnapshot, Environment, ProviderAccount } from "../../../core/types.ts";
import { num } from "../scalars.ts";

/** A `TradeBalance` result. Every field is a decimal string; `ml`/`uv` are conditional. */
export interface KrakenTradeBalance {
  /** Equivalent balance — all assets valued in the requested currency. */
  eb?: string;
  /** Trade balance — the assets that can serve as margin. */
  tb?: string;
  /** Margin amount of open positions. */
  m?: string;
  /** Unrealised net profit/loss of open positions. */
  n?: string;
  /** Cost basis of open positions. */
  c?: string;
  /** Current floating valuation of open positions. */
  v?: string;
  /** Equity: `tb + n`. */
  e?: string;
  /** Free margin: `e - m`. */
  mf?: string;
  /** Margin level as a percentage. Absent when there is no margin. */
  ml?: string;
  /** Unexecuted value — the value of open orders not yet filled. */
  uv?: string;
  [key: string]: unknown;
}

/**
 * The synthesised account id. A constant, forever — see this file's header.
 *
 * `"spot"` rather than `"kraken"` because it names the *segment*, which is what would
 * distinguish it if Kraken Futures were ever added as a second account under the same
 * connection. That keeps the door open without claiming anything about futures today.
 */
export const KRAKEN_ACCOUNT_ID = "spot";

/** Kraken's own naming for the wallet a spot key sees. */
export const KRAKEN_ACCOUNT_LABEL = "Spot";

/**
 * The one account a Kraken Spot key exposes.
 *
 * `segment: "spot"` even though the same key reads margin positions: Kraken's margin
 * trading happens *on* the spot exchange against the spot wallet rather than in a separate
 * margin account, so there is one wallet and one segment. `currency` is null because the
 * wallet is multi-currency — the valuation currency belongs to the snapshot, which is
 * computed per request, not to the account.
 *
 * `login` and `server` are null: those are MetaTrader concepts. `capabilities` is omitted
 * entirely rather than set, because an absent list means "everything the descriptor
 * declares", which is correct here — there is only one account and the descriptor is
 * already scoped to it.
 *
 * `environment` is a parameter rather than a constant because `environmentOf()` in
 * `core/adapter.ts` is what decides it from the connection, and Kraken has no sandbox for
 * the Spot REST API to contradict it with. There is a demo environment for Kraken Futures;
 * that API is not implemented, so nothing here can reach it.
 */
export function toAccount(environment: Environment): ProviderAccount {
  return {
    externalId: KRAKEN_ACCOUNT_ID,
    label: KRAKEN_ACCOUNT_LABEL,
    segment: "spot",
    currency: null,
    settleAsset: null,
    environment,
    login: null,
    server: null,
    raw: { synthesised: true, reason: "Kraken Spot publishes no account identifier." },
  };
}

/**
 * `TradeBalance` → `AccountSnapshot`.
 *
 * `currency` is the asset the caller *asked* Kraken to value the account in — Kraken echoes
 * no currency back, so passing it through from the request is the only way the figure is
 * labelled at all. `client.ts` asks for `ZUSD`, Kraken's own default.
 *
 * `observedAt` is supplied by the caller from the injected clock. This module never reads
 * the wall clock: a snapshot's timestamp is the one field that decides which of two
 * readings is current, and a mapper that stamped its own would be untestable and would
 * drift from the timestamp the sync engine records the run under.
 *
 * `leverage` is null. Kraken sets no account-wide leverage cap — leverage is chosen per
 * order, from the `descr.leverage` on the order that opened each position — so there is no
 * account figure to report and `m`/`e` would only give a snapshot of current usage rather
 * than a limit.
 *
 * Every field goes through `num`, which returns null rather than zero for an absent value.
 * On an account with no margin activity Kraken omits `ml` and can return `"0.0000"` for
 * `m`, `n` and `mf`; a real zero is preserved and a genuinely missing field stays null, so
 * "no positions" never looks like "we failed to read it".
 */
export function toAccountSnapshot(
  balance: KrakenTradeBalance,
  currency: string,
  observedAt: string,
): AccountSnapshot {
  return {
    providerName: "Kraken",
    currency,
    balance: num(balance.tb),
    equity: num(balance.e),
    leverage: null,
    marginUsed: num(balance.m),
    marginFree: num(balance.mf),
    unrealisedPnl: num(balance.n),
    observedAt,
    raw: { ...balance, valuation_currency: currency },
  };
}
