/**
 * Coinbase portfolios to `ProviderAccount`.
 *
 * WHY A PORTFOLIO IS THE ACCOUNT AND A COINBASE "ACCOUNT" IS NOT
 * Coinbase uses the word "account" for a per-currency wallet: a BTC wallet, a USD
 * wallet, each with its own uuid and one balance. A trader with three assets has three of
 * them and thinks of it as one account. The thing that is actually tradable — that fills
 * belong to, that orders are placed against, that has its own equity — is the
 * **portfolio**.
 *
 * So the mapping is `portfolio → ProviderAccount` and `coinbase account → Balance`. The
 * alternative, one `ProviderAccount` per currency wallet, would give a trader with ten
 * assets ten accounts on the connections screen, ten sync jobs, and a fills query
 * repeated ten times for one set of results.
 *
 * THE SCOPE CAVEAT THAT DECIDED THE ADAPTER'S SHAPE
 * A CDP key is created under one portfolio, and Coinbase's own reference notes that CDP
 * keys "default to the key's permissioned portfolio" while marking the
 * `retail_portfolio_id` filter deprecated and legacy-only. So `GET /portfolios` may
 * return every portfolio a *user* has, or only the one the *key* holds — the two are
 * indistinguishable without a live key of each kind, and this adapter assumes neither. It
 * maps whatever the listing returns, one account row per portfolio. A trader whose second
 * portfolio does not appear needs a second key, which is what the descriptor's
 * limitations tell them.
 */

import type { AccountSegment, Environment, ProviderAccount } from "../../../core/types.ts";
import type { CoinbasePortfolio } from "../payloads.ts";
import { text } from "../scalars.ts";

/**
 * Which segment a portfolio type is.
 *
 * `portfolio` is the honest answer for Coinbase's retail portfolios, and it is in the
 * union for venues shaped exactly like this: a Coinbase portfolio holds spot balances and
 * — where the trader has enabled US futures — a futures balance too, in one container.
 * Calling it `spot` would be a claim that its futures rows do not exist.
 *
 * `INTX` is the international derivatives venue, which is perpetuals only, so that one is
 * `futures` and is genuinely narrower.
 */
export function segmentOf(portfolioType: string | undefined): AccountSegment {
  return (portfolioType ?? "").toUpperCase() === "INTX" ? "futures" : "portfolio";
}

/**
 * One portfolio as an account row.
 *
 * `currency` is null rather than guessed at `USD`. A Coinbase portfolio has no single
 * denomination — it holds every asset the trader owns — and the fiat figures in the
 * breakdown are labelled with their own currency. A wrong account currency propagates
 * into every converted figure downstream, so absent is the safe value.
 */
export function toProviderAccount(
  portfolio: CoinbasePortfolio,
  environment: Environment,
): ProviderAccount | null {
  const externalId = text(portfolio.uuid);
  // No uuid means nothing can be keyed on it: `provider_accounts` conflicts on
  // `(user_id, connection_id, external_id)`, so a blank id would collide with the next
  // blank one and two portfolios would overwrite each other.
  if (!externalId) return null;

  // Deleted portfolios stay in the listing. Syncing one creates an account a trader
  // cannot find in Coinbase's own interface and whose history stops without explanation.
  if (portfolio.deleted === true) return null;

  const label = text(portfolio.name);

  return {
    externalId,
    label: label || `Coinbase ${text(portfolio.type).toLowerCase() || "portfolio"}`,
    segment: segmentOf(portfolio.type),
    currency: null,
    settleAsset: null,
    environment,
    login: null,
    server: null,
    raw: portfolio,
  };
}

/** Every mappable portfolio in a listing, deleted and unidentifiable ones dropped. */
export function toProviderAccounts(
  portfolios: CoinbasePortfolio[] | undefined,
  environment: Environment,
): ProviderAccount[] {
  const accounts: ProviderAccount[] = [];
  for (const portfolio of portfolios ?? []) {
    const mapped = toProviderAccount(portfolio, environment);
    if (mapped) accounts.push(mapped);
  }
  return accounts;
}
