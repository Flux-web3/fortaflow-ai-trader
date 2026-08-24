/**
 * The Coinbase Advanced Trade adapter.
 *
 * READ-ONLY, STRUCTURALLY
 * Every path this adapter can reach is a GET, declared in `client.ts`'s `PATHS`. There is no
 * order-placement, cancellation, transfer or withdrawal path anywhere in this directory, and
 * the descriptor requests only the `view` scope. A CDP key granted trade or transfer rights
 * still works here; `verify()` warns about it, because a key holding a permission FortaFlow
 * never uses is a risk the trader took for nothing.
 *
 * THE ACCOUNT MODEL, WHICH IS THE THING PEOPLE GET WRONG
 * Coinbase calls a per-currency wallet an "account" — a BTC wallet, a USD wallet. Those are
 * `Balance` rows. The tradable account, the thing a sync job runs against and the thing that
 * has an equity curve, is the *portfolio*. Mapping Coinbase's accounts to FortaFlow's would
 * give a trader holding ten assets ten accounts and ten sync jobs for one Coinbase login.
 *
 * PORTFOLIO SCOPING
 * A CDP key is issued against one portfolio. Coinbase's own reference marks the
 * `retail_portfolio_id` filter "(Deprecated) ... Only applicable for legacy keys. CDP keys
 * will default to the key's permissioned portfolio." So `listAccounts()` reports whatever
 * `GET /portfolios` returns for this key — usually one — rather than assuming one key sees
 * every portfolio. The filter is still sent where a portfolio is known, because it is
 * harmless on a scoped key and correct on a legacy one.
 *
 * WHAT IS DELIBERATELY ABSENT
 * `fetchTransactions` is not implemented and the descriptor claims no `transactions`,
 * `deposits`, `withdrawals` or `fundingPayments`. Advanced Trade has no ledger endpoint —
 * that lives in the separate Coinbase App v2 API, on different paths, with a different
 * permission model. Implementing it against a guessed path was the alternative and is worse
 * than declaring the gap.
 */

import type {
  AccountSnapshot,
  Balance,
  Execution,
  Instrument,
  KeyPermissions,
  Order,
  Page,
  Position,
  ProviderAccount,
  SyncWindow,
  VerifyResult,
} from "../../core/types.ts";
import type { AccountRef, AdapterContext, ProviderAdapter, ProviderModule } from "../../core/adapter.ts";
import type { ProviderDescriptor } from "../../core/capabilities.ts";
import { environmentOf, requireCredential } from "../../core/adapter.ts";
import { dataIntegrityError } from "../../core/errors.ts";
import { COINBASE_DESCRIPTOR, KEY_ID_CREDENTIAL, PRIVATE_KEY_CREDENTIAL } from "./descriptor.ts";
import type { OrderQuery } from "./client.ts";
import { CoinbaseClient, MAX_PAGES_PER_CALL } from "./client.ts";
import { num } from "./scalars.ts";
import { toProviderAccounts } from "./map/accounts.ts";
import { toAccountSnapshot, toBalances, toBalancesFromBreakdown } from "./map/balances.ts";
import { toPositions } from "./map/positions.ts";
import { toOrder } from "./map/orders.ts";
import { toExecution } from "./map/fills.ts";
import { toInstruments } from "./map/instruments.ts";

/** Coinbase's `order_status` filter value for the working set. */
const OPEN_ORDER_STATUS = "OPEN";

export class CoinbaseAdapter implements ProviderAdapter {
  readonly descriptor: ProviderDescriptor = COINBASE_DESCRIPTOR;

  readonly #client: CoinbaseClient;

  constructor(private readonly context: AdapterContext) {
    this.#client = new CoinbaseClient(context);
  }

  /**
   * Check the key and report what it can see.
   *
   * Ordered deliberately. `/time` is public, so it runs first and unsigned: if it fails the
   * problem is the network or Coinbase, and saying so beats blaming the trader's key. Then
   * `/key_permissions` — the first signed call, so the first thing that can reject a bad
   * key, and the cheapest possible one. Then `/portfolios` for the account list.
   *
   * A missing credential is caught before any request is made, because a request that
   * cannot be signed is a request not worth sending.
   */
  async verify(): Promise<VerifyResult> {
    requireCredential(this.context, KEY_ID_CREDENTIAL);
    requireCredential(this.context, PRIVATE_KEY_CREDENTIAL);

    const warnings: string[] = [];
    let skewMs: number | null = null;
    try {
      skewMs = await this.#skew();
    } catch (error) {
      // Non-fatal: the clock check is a diagnostic, not a gate. CDP tokens carry a 120
      // second window, so a skew that would break signing is worth reporting but a failure
      // to measure it is not worth failing a verify over.
      warnings.push(`Coinbase's server time could not be read: ${describe(error)}`);
    }

    const permissions = await this.fetchPermissions();
    if (permissions.trade === true) {
      warnings.push(
        "This API key can place trades. FortaFlow only ever reads — consider issuing a " +
          "view-only key so the key cannot move your money if it is ever exposed.",
      );
    }
    if (permissions.transfer === true) {
      warnings.push(
        "This API key can transfer funds. FortaFlow never transfers anything — a view-only " +
          "key is strongly recommended.",
      );
    }

    const accounts = await this.listAccounts();
    if (accounts.length === 0) {
      warnings.push(
        "The key is valid but no portfolio came back with it. A CDP key is scoped to the " +
          "portfolio it was created against, so check which portfolio you issued it from.",
      );
    }

    return {
      ok: true,
      accounts,
      warnings,
      permissions,
      providerName: "Coinbase Advanced Trade",
      serverTimeSkewMs: skewMs,
    };
  }

  async listAccounts(): Promise<ProviderAccount[]> {
    const response = await this.#client.portfolios();
    return toProviderAccounts(response.portfolios, environmentOf(this.context));
  }

  /**
   * Coinbase's clock in epoch milliseconds.
   *
   * Reads `epochMillis` first, then `epochSeconds`, then the ISO string — the endpoint and
   * the published schema disagree on the spelling and both appear in the wild. See the note
   * on `ServerTimeResponse`.
   */
  async serverTime(): Promise<number> {
    const body = await this.#client.serverTime();
    const millis = num(body.epochMillis) ?? num(body.epoch_millis);
    if (millis !== null) return millis;

    const seconds = num(body.epochSeconds) ?? num(body.epoch_seconds);
    if (seconds !== null) return seconds * 1000;

    const iso = typeof body.iso === "string" ? Date.parse(body.iso) : Number.NaN;
    if (Number.isFinite(iso)) return iso;

    throw dataIntegrityError(
      "Coinbase's /time response carried no readable timestamp in any of the three fields " +
        "it is documented to use.",
      { providerId: "coinbase" },
    );
  }

  /**
   * What the key may do, from Coinbase's own introspection endpoint.
   *
   * `withdraw` is null rather than false: Coinbase reports `can_transfer` and no separate
   * withdrawal flag, so claiming the key cannot withdraw would be asserting something the
   * provider never said. `read` is true when `can_view` is set or absent — the call itself
   * succeeded, which required at least view access.
   */
  async fetchPermissions(): Promise<KeyPermissions> {
    const body = await this.#client.keyPermissions();
    const scopes: string[] = [];
    if (body.can_view === true) scopes.push("view");
    if (body.can_trade === true) scopes.push("trade");
    if (body.can_transfer === true) scopes.push("transfer");

    return {
      read: body.can_view !== false,
      trade: body.can_trade ?? null,
      withdraw: null,
      transfer: body.can_transfer ?? null,
      scopes,
      introspected: true,
    };
  }

  /**
   * The public product list.
   *
   * Unsigned and unpaginated — `client.products()` uses the public transport path, so this
   * works before a key is even entered, which is what makes an instrument cache warmable
   * independently of any connection.
   */
  async fetchInstruments(_account: AccountRef): Promise<Instrument[]> {
    const response = await this.#client.products();
    return toInstruments(response.products);
  }

  /**
   * Balances for one portfolio.
   *
   * The breakdown is tried first: one request, scoped to the portfolio, and it carries cost
   * basis and unrealised P&L that the flat wallet listing does not. If it fails — a scoped
   * key, a portfolio type that has no breakdown — the paginated `/accounts` listing is the
   * fallback. Falling back on *any* error rather than only on 403 is deliberate: the
   * fallback is strictly cheaper in information than what it replaces, so preferring it to
   * an empty result is right whatever went wrong.
   */
  async fetchBalances(account: AccountRef): Promise<Balance[]> {
    try {
      const response = await this.#client.portfolioBreakdown(account.externalId);
      const positions = response.breakdown?.spot_positions;
      if (positions && positions.length > 0) return toBalancesFromBreakdown(positions);
      // An empty breakdown is ambiguous — a genuinely empty portfolio looks the same as one
      // this key cannot see into — so the listing settles it.
    } catch (error) {
      this.context.log.debug("coinbase breakdown unavailable, falling back to /accounts", {
        reason: describe(error),
      });
    }

    const balances: Balance[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < MAX_PAGES_PER_CALL; page += 1) {
      const response = await this.#client.accounts(cursor);
      balances.push(...toBalances(response.accounts));
      cursor = response.cursor;
      if (response.has_next !== true || !cursor) break;
    }
    return balances;
  }

  /**
   * Portfolio equity as one figure set.
   *
   * `observedAt` comes from the injected clock rather than from Coinbase: the figure is a
   * snapshot of when *we* looked, and Coinbase's breakdown carries no timestamp of its own.
   */
  async fetchAccountSnapshot(account: AccountRef): Promise<AccountSnapshot> {
    const response = await this.#client.portfolioBreakdown(account.externalId);
    return toAccountSnapshot(
      response.breakdown?.portfolio_balances,
      this.context.clock.iso(),
      account.currency ?? "USD",
    );
  }

  /** Open derivatives positions. Spot holdings are balances, not positions. */
  async fetchPositions(account: AccountRef): Promise<Position[]> {
    const response = await this.#client.portfolioBreakdown(account.externalId);
    return toPositions(
      response.breakdown?.perp_positions,
      response.breakdown?.futures_positions,
    );
  }

  /**
   * Currently working orders.
   *
   * Not windowed: an open order may have been placed before any sync window starts, and
   * filtering the working set by date would hide the trader's oldest resting limit orders —
   * which are exactly the ones they have forgotten about and most need to see.
   */
  async fetchOpenOrders(account: AccountRef): Promise<Order[]> {
    const now = this.context.clock.iso();
    const orders: Order[] = [];
    let cursor: string | undefined;

    for (let page = 0; page < MAX_PAGES_PER_CALL; page += 1) {
      const response = await this.#client.orders({
        status: OPEN_ORDER_STATUS,
        portfolioUuid: account.externalId,
        ...(cursor ? { cursor } : {}),
      });
      for (const order of response.orders ?? []) orders.push(toOrder(order, now));
      cursor = response.cursor;
      if (response.has_next !== true || !cursor) break;
    }
    return orders;
  }

  /**
   * Order history over a window, one page per call.
   *
   * One page, not the whole window: the sync engine owns the loop, persists between pages
   * and survives a function timeout mid-backfill. Draining it here would put a trader's
   * two-year history behind a single request that cannot be resumed.
   */
  async fetchOrders(account: AccountRef, window: SyncWindow): Promise<Page<Order>> {
    const response = await this.#client.orders(query(account, window));
    const now = this.context.clock.iso();
    const items = (response.orders ?? []).map((order) => toOrder(order, now));
    return page(items, response.cursor, response.has_next);
  }

  /**
   * Fills over a window, one page per call.
   *
   * Fills are the atomic record the rest of FortaFlow is built on, so this is the endpoint
   * that matters most. `map/fills.ts` documents the two ways it can silently lie —
   * `size_in_quote` and `entry_id` versus `trade_id`.
   */
  async fetchExecutions(account: AccountRef, window: SyncWindow): Promise<Page<Execution>> {
    const response = await this.#client.fills({
      portfolioUuid: account.externalId,
      startTime: window.from,
      endTime: window.to,
      ...(window.cursor ? { cursor: window.cursor } : {}),
      ...(window.pageLimit === undefined ? {} : { limit: window.pageLimit }),
    });
    const now = this.context.clock.iso();
    const items = (response.fills ?? []).map((fill) => toExecution(fill, now));
    // `/fills` reports no `has_next`. An empty page, or a cursor Coinbase stops changing, is
    // the end — see `page()`.
    return page(items, response.cursor, undefined);
  }

  /**
   * Our clock minus Coinbase's, in milliseconds.
   *
   * Measured around the request so the round trip does not read as drift: the local reading
   * is taken before the call and the elapsed time is not attributed to skew. A CDP token is
   * valid for 120 seconds, so this only matters when it is badly wrong — but "signature
   * invalid" sends whoever is debugging it to the signing code instead of to the clock,
   * which is the whole reason the figure is surfaced in `verify()`.
   */
  async #skew(): Promise<number> {
    const before = this.context.clock.now();
    const remote = await this.serverTime();
    return before - remote;
  }
}

/** The window as an order query, omitting absent fields for `exactOptionalPropertyTypes`. */
function query(account: AccountRef, window: SyncWindow): OrderQuery {
  return {
    portfolioUuid: account.externalId,
    startDate: window.from,
    endDate: window.to,
    ...(window.cursor ? { cursor: window.cursor } : {}),
    ...(window.pageLimit === undefined ? {} : { limit: window.pageLimit }),
  };
}

/**
 * A page, with `done` decided rather than inferred from the cursor alone.
 *
 * Coinbase returns a cursor on the final page too, so treating "cursor present" as "more to
 * come" turns a finished backfill into a loop that re-reads the same empty page until the
 * function's wall clock stops it. `done` is therefore true when Coinbase says `has_next` is
 * false, when there is no cursor, or when the page came back empty — and an empty page is
 * the only end condition `/fills` gives, since it reports no `has_next` at all.
 */
function page<T>(items: T[], cursor: string | undefined, hasNext: boolean | undefined): Page<T> {
  const more = hasNext !== false && Boolean(cursor) && items.length > 0;
  return more && cursor ? { items, cursor, done: false } : { items, done: true };
}

/** An error's message, for a log line. Never the credential — see `client.ts`. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The factory the registry calls.
 *
 * Synchronous, does no I/O and does not check the credentials: `validateModule()` constructs
 * one with an inert context at boot to check the descriptor's claims against the methods that
 * exist, and a factory that reached for a key or a socket would fail that check. Credentials
 * are read in `verify()` and the JWT is minted per request in `client.ts`.
 */
export const createCoinbaseAdapter = (context: AdapterContext): ProviderAdapter =>
  new CoinbaseAdapter(context);

/**
 * The registry entry.
 *
 * Exported from here rather than only from `index.ts` to match MetaTrader and Bybit, which
 * `providers/index.ts` imports from their `adapter.ts`. One entry covers the whole exchange:
 * spot and derivatives are portfolios inside one connection, selected by
 * `AccountRef.externalId`, not separate provider ids.
 */
export const coinbaseModule: ProviderModule = {
  descriptor: COINBASE_DESCRIPTOR,
  create: createCoinbaseAdapter,
};
