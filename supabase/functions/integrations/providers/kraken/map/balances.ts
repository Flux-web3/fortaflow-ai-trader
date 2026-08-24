/**
 * Kraken `Balance` / `BalanceEx` → `Balance[]`.
 *
 * TWO ENDPOINTS, AND THE CHEAP ONE IS NOT ENOUGH.
 * `Balance` returns `{ asset: "amount" }` and nothing else — a total, with no way to
 * tell how much of it is committed to a working order. `BalanceEx` returns
 * `{ asset: { balance, hold_trade, credit?, credit_used? } }` for the same counter cost
 * of 1. `Balance.free`/`Balance.locked` exist in the domain type and reporting a
 * `locked` of zero when a trader has half their USD tied up in a resting limit order is
 * a wrong number, not a missing one. So `BalanceEx` is the primary read and `Balance` is
 * the fallback for a key or account where the extended form comes back empty.
 *
 * Kraken's own formula, quoted from the BalanceEx docs: "available balance = balance +
 * credit - credit_used - hold_trade". Note what that means for `total`: on an account
 * with a credit line, `balance` alone understates what the trader can actually deploy.
 * `total` here is `balance + credit - credit_used` and `locked` is `hold_trade`, so
 * `free = total - locked` reproduces Kraken's expression exactly. Credit is absent on
 * ordinary accounts — the docs say "only present if the account has a credit line" —
 * and absent reads as zero, which leaves the common case as plain `balance`.
 *
 * WHY `asset` IS KRAKEN'S VERBATIM KEY AND NOT THE NORMALISED NAME
 * `CONFLICT_KEYS.balances` is `(user_id, account_id, asset)`. A live account can hold
 * `USDT` and `USDT.F` at once — the second is the same token earning in Kraken Rewards —
 * and normalising both to `USDT` would make the second upsert overwrite the first,
 * understating the trader's holdings by whatever was earning. The verbatim key goes in
 * `asset`; the normalised name and the wallet qualifier travel in `raw`, which is what
 * `symbols.ts` documents at `parseAsset`.
 */

import type { Balance } from "../../../core/types.ts";
import { numOr0 } from "../scalars.ts";
import { parseAsset } from "../symbols.ts";

/** A `BalanceEx` entry. Every field is a decimal string; two are conditional. */
export interface KrakenExtendedBalance {
  balance?: string;
  hold_trade?: string;
  credit?: string;
  credit_used?: string;
  [key: string]: unknown;
}

/**
 * The `raw` payload for a balance row: Kraken's fields plus the derived names.
 *
 * The asset key is added explicitly because the API returns a *map* keyed by asset, so
 * an entry copied out on its own would otherwise lose the one field that identifies it.
 * `normalised` and `qualifier` are stored beside it rather than derived at read time so
 * that a query grouping `USDT` with `USDT.F` does not have to reimplement
 * `parseAsset()` in SQL.
 */
export interface BalanceRaw {
  asset: string;
  normalised: string;
  qualifier: string | null;
  balance: string | null;
  hold_trade: string | null;
  credit: string | null;
  credit_used: string | null;
}

const rawFor = (
  providerAsset: string,
  entry: KrakenExtendedBalance,
  altnames: ReadonlyMap<string, string> | undefined,
): BalanceRaw => {
  const parsed = parseAsset(providerAsset, altnames);
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  return {
    asset: parsed.provider,
    normalised: parsed.normalised,
    qualifier: parsed.qualifier,
    balance: text(entry.balance),
    hold_trade: text(entry.hold_trade),
    credit: text(entry.credit),
    credit_used: text(entry.credit_used),
  };
};

/**
 * `BalanceEx` → `Balance[]`, zero-balance assets dropped.
 *
 * A long-lived Kraken account accumulates dust rows for every token it has ever
 * touched; a live `Balance` response is routinely dozens of assets of which a handful
 * are non-zero. Writing them all would fill a trader's balance sheet with `0.0000000000`
 * lines. A row is kept when *any* of total, locked or credit is non-zero, so an asset
 * whose entire balance is held against an open order still appears — that one matters
 * precisely because it is not free.
 */
export function toBalances(
  result: Record<string, KrakenExtendedBalance>,
  altnames?: ReadonlyMap<string, string>,
): Balance[] {
  const balances: Balance[] = [];
  for (const [providerAsset, entry] of Object.entries(result)) {
    if (!entry || typeof entry !== "object") continue;
    const held = numOr0(entry.hold_trade);
    const total = numOr0(entry.balance) + numOr0(entry.credit) - numOr0(entry.credit_used);
    if (total === 0 && held === 0) continue;
    balances.push({
      asset: providerAsset,
      free: total - held,
      locked: held,
      total,
      raw: rawFor(providerAsset, entry, altnames),
    });
  }
  return balances;
}

/**
 * `Balance` → `Balance[]`, the fallback shape: `{ asset: "amount" }`.
 *
 * `locked` is 0 here and that is a limitation of the endpoint rather than a claim about
 * the account, which is why `BalanceEx` is tried first. Kept because a permission or a
 * schema change that breaks the extended call should degrade to a correct total rather
 * than to no balances at all — a trader seeing slightly less detail is a far better
 * outcome than a trader seeing an empty account.
 */
export function toBalancesSimple(
  result: Record<string, string>,
  altnames?: ReadonlyMap<string, string>,
): Balance[] {
  const balances: Balance[] = [];
  for (const [providerAsset, amount] of Object.entries(result)) {
    const total = numOr0(amount);
    if (total === 0) continue;
    balances.push({
      asset: providerAsset,
      free: total,
      locked: 0,
      total,
      raw: rawFor(providerAsset, { balance: amount }, altnames),
    });
  }
  return balances;
}


