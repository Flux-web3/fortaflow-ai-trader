/**
 * The MetaTrader adapter: two platforms, one MetaApi bridge, read-only throughout.
 *
 * WHAT THIS ADAPTER DELIBERATELY CANNOT DO
 * It cannot create a MetaApi account, deploy one, undeploy one or delete one. Those are
 * writes to MetaApi's own registry — they allocate a billed account slot and start a
 * terminal — and they already exist in `supabase/functions/broker/index.ts`, which owns
 * the provisioning lifecycle. This adapter reads accounts that already exist. Keeping the
 * two apart is what makes "the integrations layer never writes" a statement about the
 * whole directory rather than a promise about individual methods.
 *
 * THE FILTER THAT IS NOT AN OPTIMISATION
 * `GET /users/current/accounts` returns every MetaTrader account under FortaFlow's entire
 * MetaApi subscription — every trader's broker, server and login. There is no per-user
 * token to scope it with, because MetaApi issues exactly one. So every path that touches
 * that list filters it against the credentials of the connection being served, and a bug
 * in that filter is a data breach rather than a wrong number. It is one function,
 * `matchesConnection`, and it fails closed: an account is included only when both the
 * login and the server match.
 *
 * WHY THE CLIENT IS BUILT LAZILY
 * `AdapterFactory` is synchronous and `ProviderModule` exposes the descriptor without
 * constructing an adapter, precisely so that nothing validates credentials in a
 * constructor. `MetaApiClient`'s constructor does validate the token, so it is built on
 * first use and not before.
 */

import {
  type AccountRef,
  type AdapterContext,
  type ProviderAdapter,
  type ProviderModule,
  requireCredential,
} from "../../core/adapter.ts";
import type { ProviderDescriptor } from "../../core/capabilities.ts";
import { dataIntegrityError } from "../../core/errors.ts";
import type {
  AccountSnapshot,
  Balance,
  Execution,
  Instrument,
  Order,
  Page,
  Position,
  ProviderAccount,
  SyncWindow,
  Transaction,
  VerifyResult,
} from "../../core/types.ts";
import { MetaApiClient, PAGE_LIMIT } from "./client.ts";
import { MT4_DESCRIPTOR, MT5_DESCRIPTOR } from "./descriptor.ts";
import type {
  MetaApiAccountInformation,
  MetaApiDeal,
  MetaApiProvisionedAccount,
  MetaApiSymbolSpecification,
  MetaTraderPlatform,
} from "./payloads.ts";
import {
  accountFromInformation,
  mapAccountSnapshot,
  mapBalances,
  mapPermissions,
  mapProvisionedAccount,
  normalisePlatform,
  permissionWarnings,
} from "./map/accounts.ts";
import { mapDeals } from "./map/deals.ts";
import { mapInstruments } from "./map/instruments.ts";
import { mapOrders } from "./map/orders.ts";
import {
  mapPositions,
  positionsFromOpenOrders,
  shouldSynthesisePositions,
} from "./map/positions.ts";
import { text } from "./scalars.ts";

/**
 * How many symbol specifications one `fetchInstruments` call will pay for.
 *
 * The arithmetic that sets this: enumerating names costs 500 credits, each specification
 * costs 50, and one deployed account's budget is 6,000 credits a minute. A broker listing
 * two thousand symbols would therefore cost 100,500 credits to specify fully — sixteen
 * minutes of a single account's entire quota, spent on symbols the trader has never
 * traded. Sixty is 3,000 credits: half a minute's budget, and comfortably more symbols
 * than any retail trader has open exposure in.
 *
 * The consequence is stated rather than hidden: `fetchInstruments` returns a *subset*, and
 * `instrumentsForSymbols` exists for the caller that knows exactly which symbols a history
 * page mentioned. That caller is the one that should be used.
 */
const MAX_SPEC_FETCHES = 60;

export class MetaTraderAdapter implements ProviderAdapter {
  readonly descriptor: ProviderDescriptor;

  private readonly platform: MetaTraderPlatform;
  private client: MetaApiClient | null = null;

  /** Per-job caches. Cheap, bounded, and gone when the adapter is discarded. */
  private readonly info = new Map<string, MetaApiAccountInformation>();
  private readonly specs = new Map<string, MetaApiSymbolSpecification>();
  private accounts: MetaApiProvisionedAccount[] | null = null;
  private dealPage: { key: string; deals: MetaApiDeal[] } | null = null;

  constructor(
    private readonly context: AdapterContext,
    platform: MetaTraderPlatform,
  ) {
    this.platform = platform;
    this.descriptor = platform === "mt4" ? MT4_DESCRIPTOR : MT5_DESCRIPTOR;
  }

  /** Built on first use, because constructing it validates the server token. */
  private get api(): MetaApiClient {
    this.client ??= new MetaApiClient(this.context);
    return this.client;
  }

  /* ---------------------------------------------------------------- */
  /* Connect and verify                                               */
  /* ---------------------------------------------------------------- */

  /**
   * Whether this connection can be read, and what it exposes.
   *
   * Returns `ok: false` in exactly one situation: the credentials are valid but no
   * MetaApi account matches them yet, which means the account has not been registered.
   * That is a state the trader's own action resolves and it is not an auth failure, so it
   * must not be reported as one. A rejected *token* throws from the client as an `auth`
   * error and is never softened into `ok: false`, which is what `ProviderAdapter` requires
   * and what lets the caller tell "MetaApi said no" from "there is nothing here yet".
   *
   * The account-information read is allowed to fail without failing the verification. A
   * freshly registered account answers 404 until its terminal has booted, and refusing
   * the connection for that would make a successful connect depend on timing.
   */
  async verify(): Promise<VerifyResult> {
    const matched = await this.matchingAccounts();

    if (matched.length === 0) {
      return {
        ok: false,
        accounts: [],
        warnings: [
          "No MetaTrader account matching that login and server has been set up yet. " +
            "Check the account number and the server name — the server name has to match " +
            "your terminal exactly, including any suffix.",
        ],
        permissions: mapPermissions(null),
        providerName: null,
        serverTimeSkewMs: null,
      };
    }

    const accounts = matched.map(mapProvisionedAccount);
    const primary = matched[0];
    const accountId = primary?._id ?? "";

    // Both reads are best-effort. Neither failing means the credential is wrong, and a
    // verification that fails on a not-yet-deployed terminal is a verification that fails
    // for a reason the trader cannot act on.
    const info = await this.tryAccountInformation(accountId);
    const skew = await this.trySkew(accountId);

    const warnings = permissionWarnings(info);
    if (info === null) {
      warnings.push(
        "This account is still being prepared, so its balance and history are not " +
          "readable yet. That usually takes a minute or two and needs nothing from you.",
      );
    }

    return {
      ok: true,
      accounts,
      warnings,
      permissions: mapPermissions(info),
      providerName: info ? text(info.broker) || null : null,
      serverTimeSkewMs: skew,
    };
  }

  /** The accounts this connection may see, refreshed from provisioning. */
  async listAccounts(): Promise<ProviderAccount[]> {
    const matched = await this.matchingAccounts();
    return matched.map(mapProvisionedAccount);
  }

  /**
   * The broker's clock, in epoch milliseconds.
   *
   * MetaTrader has no account-independent clock: server time is a property of the broker's
   * server and is read through an account. So this resolves the connection's first matching
   * account and asks about that one, which is also the only account whose clock could
   * matter to this connection.
   */
  async serverTime(): Promise<number> {
    const matched = await this.matchingAccounts();
    const accountId = matched[0]?._id;
    if (!accountId) {
      throw dataIntegrityError(
        "No MetaTrader account is available to read the broker's clock from.",
        { retryable: false },
      );
    }
    const time = await this.api.serverTime(accountId);
    const parsed = time.time ? Date.parse(time.time) : Number.NaN;
    if (!Number.isFinite(parsed)) {
      throw dataIntegrityError("MetaApi returned a server time that could not be read.");
    }
    return parsed;
  }

  /* ---------------------------------------------------------------- */
  /* Current state                                                    */
  /* ---------------------------------------------------------------- */

  async fetchBalances(account: AccountRef): Promise<Balance[]> {
    return mapBalances(await this.accountInformation(account.externalId));
  }

  async fetchAccountSnapshot(account: AccountRef): Promise<AccountSnapshot> {
    const info = await this.accountInformation(account.externalId);
    return mapAccountSnapshot(info, this.context.clock.iso());
  }

  /**
   * Open positions, with the MT4 fallback the platform requires.
   *
   * On MT5 this is one read and a map. On MT4 it is one read, and then — only if the
   * positions collection came back empty — a second read of the open orders, because in
   * MT4 an open market order *is* the position and MetaApi's uniform schema does not
   * promise that its MT4 bridge populates a positions collection at all.
   *
   * The fallback costs 50 extra credits on a flat MT4 account, which is the price of not
   * telling a trader they have no open exposure when they have three lots of gold on.
   * `shouldSynthesisePositions` is where that decision lives so it can be tested without
   * a transport.
   */
  async fetchPositions(account: AccountRef): Promise<Position[]> {
    const id = account.externalId;
    const raw = await this.api.positions(id);
    const marginMode = (await this.tryAccountInformation(id))?.marginMode;
    const mapContext = {
      platform: this.platform,
      ...(marginMode ? { marginMode } : {}),
      specs: this.specs,
    };

    if (!shouldSynthesisePositions(this.platform, raw)) {
      return mapPositions(raw, mapContext);
    }

    const orders = await this.api.openOrders(id);
    return positionsFromOpenOrders(orders, mapContext);
  }

  async fetchOpenOrders(account: AccountRef): Promise<Order[]> {
    const orders = await this.api.openOrders(account.externalId);
    return mapOrders(orders, { platform: this.platform, specs: this.specs });
  }

  /* ---------------------------------------------------------------- */
  /* Instruments                                                      */
  /* ---------------------------------------------------------------- */

  /**
   * A bounded set of instruments: what the account has exposure in, plus what a history
   * read in this job has already asked about.
   *
   * Not the whole symbol list, and the reason is in `MAX_SPEC_FETCHES`. The name list is
   * still fetched, because it is what proves a symbol exists on this account and it costs
   * one call — but 500 credits of it, so the count of names skipped is logged rather than
   * silently discarded.
   */
  async fetchInstruments(account: AccountRef): Promise<Instrument[]> {
    const id = account.externalId;
    const names = await this.api.symbolNames(id);
    const wanted = await this.exposureSymbols(id);
    for (const cached of this.specs.keys()) wanted.add(cached);

    const available = new Set(names);
    const target = [...wanted].filter((symbol) => available.has(symbol)).slice(0, MAX_SPEC_FETCHES);

    const specs = await this.loadSpecifications(id, target);
    if (names.length > specs.length) {
      this.context.log.info("metatrader.instruments.partial", {
        symbolsListed: names.length,
        specificationsFetched: specs.length,
      });
    }
    return mapInstruments(specs);
  }

  /**
   * Specifications for exactly the symbols the caller names, which is the cheap path.
   *
   * 50 credits per symbol and no 500-credit enumeration. A history page mentioning four
   * symbols costs 200 credits to specify; enumerating the broker's whole list to learn the
   * same four costs 500 before the first specification is fetched.
   */
  async instrumentsForSymbols(
    account: AccountRef,
    symbols: readonly string[],
  ): Promise<Instrument[]> {
    const specs = await this.loadSpecifications(account.externalId, symbols);
    return mapInstruments(specs);
  }

  /* ---------------------------------------------------------------- */
  /* History                                                          */
  /* ---------------------------------------------------------------- */

  /**
   * Finished orders over a window, paged by offset.
   *
   * `done` is set from a short page rather than from an absent cursor, because MetaApi's
   * offset pagination has no cursor to be absent — it will happily answer an offset past
   * the end with an empty array forever. A short page is the only signal that means the
   * end, and treating anything else as one turns a backfill into a loop that runs until
   * the function is killed.
   */
  async fetchOrders(account: AccountRef, window: SyncWindow): Promise<Page<Order>> {
    const { offset, limit } = paging(window);
    const raw = await this.api.historyOrders(
      account.externalId,
      window.from,
      window.to,
      offset,
      limit,
    );
    return {
      items: mapOrders(raw, { platform: this.platform, specs: this.specs }),
      ...nextCursor(offset, limit, raw.length),
    };
  }

  /**
   * Fills over a window.
   *
   * Reads the same endpoint as `fetchTransactions`, which is why both go through
   * `deals()`: the deals endpoint is the most expensive read in the adapter at
   * `75 + rows * 0.65` credits, and a sync that asked for executions and transactions
   * separately would pay 1,450 credits for a page it could have paid 725 for. The cache
   * holds one page, keyed on the exact request, so the saving lands when the engine
   * interleaves the two and nothing is retained when it does not.
   */
  async fetchExecutions(account: AccountRef, window: SyncWindow): Promise<Page<Execution>> {
    const { offset, limit } = paging(window);
    const raw = await this.deals(account, window, offset, limit);
    const mapped = mapDeals(raw, await this.dealContext(account));
    return { items: mapped.executions, ...nextCursor(offset, limit, raw.length) };
  }

  /**
   * Deposits, withdrawals, commission sweeps, swaps, dividends, taxes and corrections.
   *
   * One endpoint for all of them, because MetaTrader keeps them in the same history as the
   * fills — the single largest structural difference from every exchange in this codebase,
   * where each of those is a separate endpoint with separate limits.
   *
   * `done` is computed from the number of *deals* read, not from the number of transactions
   * produced. A page of a thousand pure fills produces zero transactions, and pagination
   * that stopped on an empty result would end the backfill at the first such page.
   */
  async fetchTransactions(account: AccountRef, window: SyncWindow): Promise<Page<Transaction>> {
    const { offset, limit } = paging(window);
    const raw = await this.deals(account, window, offset, limit);
    const mapped = mapDeals(raw, await this.dealContext(account));
    return { items: mapped.transactions, ...nextCursor(offset, limit, raw.length) };
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                        */
  /* ---------------------------------------------------------------- */

  /** One page of deals, served from the single-entry cache when it is the same page. */
  private async deals(
    account: AccountRef,
    window: SyncWindow,
    offset: number,
    limit: number,
  ): Promise<MetaApiDeal[]> {
    const key = [account.externalId, window.from, window.to, offset, limit].join("|");
    if (this.dealPage?.key === key) return this.dealPage.deals;

    const deals = await this.api.historyDeals(
      account.externalId,
      window.from,
      window.to,
      offset,
      limit,
    );
    this.dealPage = { key, deals };
    return deals;
  }

  /**
   * What deals need to be mapped: the platform, and the account's deposit currency.
   *
   * The currency is what makes a fee a quantity of money rather than a bare number, and no
   * deal payload carries it. `AccountRef.currency` is preferred when the caller already
   * knows it, because it saves a 50-credit read on every page of a backfill.
   */
  private async dealContext(account: AccountRef) {
    const known = text(account.currency).toUpperCase();
    if (known) {
      return { platform: this.platform, accountCurrency: known, specs: this.specs };
    }
    const info = await this.accountInformation(account.externalId);
    return {
      platform: this.platform,
      accountCurrency: text(info.currency).toUpperCase(),
      specs: this.specs,
    };
  }

  /** Account information, cached per account for the life of this adapter. */
  private async accountInformation(accountId: string): Promise<MetaApiAccountInformation> {
    const cached = this.info.get(accountId);
    if (cached) return cached;
    const info = await this.api.accountInformation(accountId);
    this.info.set(accountId, info);
    return info;
  }

  /**
   * The same, but null instead of throwing.
   *
   * For the callers where the information is an enrichment rather than the answer:
   * `verify()` still succeeds without it, and `fetchPositions` still maps positions
   * without knowing the margin mode. Only the swallowable failures are swallowed — an
   * `auth` error means the token is wrong and there is nothing to enrich.
   */
  private async tryAccountInformation(
    accountId: string,
  ): Promise<MetaApiAccountInformation | null> {
    if (!accountId) return null;
    try {
      return await this.accountInformation(accountId);
    } catch (cause) {
      if (isAuthFailure(cause)) throw cause;
      this.context.log.debug("metatrader.accountInformation.unavailable", {
        accountId,
        reason: describeError(cause),
      });
      return null;
    }
  }

  /** Clock skew, or null where the account is not answering yet. */
  private async trySkew(accountId: string): Promise<number | null> {
    if (!accountId) return null;
    try {
      const time = await this.api.serverTime(accountId);
      const at = time.time ? Date.parse(time.time) : Number.NaN;
      if (!Number.isFinite(at)) return null;
      return this.context.clock.now() - at;
    } catch (cause) {
      if (isAuthFailure(cause)) throw cause;
      return null;
    }
  }

  /**
   * The provisioned accounts this connection is allowed to see.
   *
   * The security boundary of this adapter. MetaApi's one token exposes every account under
   * the subscription, so the list is filtered to the login and server the trader gave, and
   * to this descriptor's platform. Cached for the job because it is the same answer every
   * time and it is asked by four methods.
   */
  private async matchingAccounts(): Promise<MetaApiProvisionedAccount[]> {
    this.accounts ??= await this.api.provisionedAccounts();

    // Required, not optional. A connection with no login or server cannot be matched to an
    // account, and the alternative to failing here is matching *everything* — which would
    // hand one trader another's accounts. `requireCredential` names the missing field and
    // marks the connection as needing the trader's attention rather than retrying forever.
    const login = requireCredential(this.context, "login");
    const server = requireCredential(this.context, "server");

    return this.accounts.filter(
      (account) =>
        normalisePlatform(account) === this.platform && matchesConnection(account, login, server),
    );
  }

  /** The symbols this account currently has money in: open positions and working orders. */
  private async exposureSymbols(accountId: string): Promise<Set<string>> {
    const symbols = new Set<string>();
    const [positions, orders] = await Promise.all([
      this.api.positions(accountId),
      this.api.openOrders(accountId),
    ]);
    for (const position of positions) if (position.symbol) symbols.add(position.symbol);
    for (const order of orders) if (order.symbol) symbols.add(order.symbol);
    return symbols;
  }

  /**
   * Specifications for a list of symbols, cached and de-duplicated.
   *
   * Sequential rather than parallel on purpose. Each call is 50 credits and the limiter is
   * what paces them; firing sixty at once would queue sixty acquisitions against a budget
   * measured per second, which is a slower way to arrive at the same place with a burst of
   * 429s in the middle. A symbol that cannot be specified is skipped with a log line rather
   * than failing the whole read: one delisted symbol should not cost a trader their
   * instrument list.
   */
  private async loadSpecifications(
    accountId: string,
    symbols: readonly string[],
  ): Promise<MetaApiSymbolSpecification[]> {
    const out: MetaApiSymbolSpecification[] = [];

    for (const symbol of new Set(symbols)) {
      const cached = this.specs.get(symbol);
      if (cached) {
        out.push(cached);
        continue;
      }
      try {
        const spec = await this.api.symbolSpecification(accountId, symbol);
        this.specs.set(symbol, spec);
        out.push(spec);
      } catch (cause) {
        if (isAuthFailure(cause)) throw cause;
        this.context.log.debug("metatrader.specification.skipped", {
          symbol,
          reason: describeError(cause),
        });
      }
    }

    return out;
  }
}

/* ------------------------------------------------------------------ */
/* Module helpers                                                      */
/* ------------------------------------------------------------------ */

/**
 * Whether a provisioning row belongs to the connection being served.
 *
 * Fails closed, and the comparison is deliberately strict on the server name and lenient
 * on nothing else. Login is compared as a string because provisioning reports it as one and
 * account information reports it as a number; server is compared case-insensitively after
 * trimming, because brokers publish "ICMarketsSC-Live04" and traders type
 * "icmarketssc-live04", and no broker runs two servers differing only in case.
 *
 * A row missing either field never matches. MetaApi has no reason to omit them and an
 * account that cannot be attributed to a trader must not be handed to one.
 */
export function matchesConnection(
  account: MetaApiProvisionedAccount,
  login: string,
  server: string,
): boolean {
  const rowLogin = text(account.login) || String(account.login ?? "");
  const rowServer = text(account.server);
  if (!rowLogin || !rowServer) return false;
  return rowLogin === login.trim() && rowServer.toLowerCase() === server.trim().toLowerCase();
}

/** The offset and page size for a window, defaulting to MetaApi's documented maximum. */
function paging(window: SyncWindow): { offset: number; limit: number } {
  const parsed = window.cursor === undefined ? 0 : Number(window.cursor);
  const offset = Number.isFinite(parsed) && parsed > 0 ? Math.trunc(parsed) : 0;
  const requested = window.pageLimit ?? PAGE_LIMIT;
  const limit = Math.min(Math.max(1, Math.trunc(requested)), PAGE_LIMIT);
  return { offset, limit };
}

/**
 * The next cursor, or `done`.
 *
 * A short page means the end. This is the whole of MetaApi's pagination contract and it is
 * one function so that the three history methods cannot disagree about it.
 */
function nextCursor(
  offset: number,
  limit: number,
  received: number,
): { cursor?: string; done: boolean } {
  if (received < limit) return { done: true };
  return { cursor: String(offset + received), done: false };
}

/** An `auth` failure must never be swallowed by a best-effort read. */
const isAuthFailure = (cause: unknown): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  (cause as { kind?: unknown }).kind === "auth";

/** A log-safe description. Never the error object, which may carry a request. */
const describeError = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/* ------------------------------------------------------------------ */
/* Modules                                                             */
/* ------------------------------------------------------------------ */

/**
 * Two modules, one class.
 *
 * The platform is the only thing that differs and it is a constructor argument, so there is
 * no MT4 subclass and no branching registry — just two registrations of the same adapter
 * with different descriptors. Both factories are synchronous and neither touches the
 * network or reads a credential, which is what `validateModule` relies on when it builds
 * one with an inert context to check the descriptor against the methods.
 */
export const mt5Module: ProviderModule = {
  descriptor: MT5_DESCRIPTOR,
  create: (context: AdapterContext) => new MetaTraderAdapter(context, "mt5"),
};

export const mt4Module: ProviderModule = {
  descriptor: MT4_DESCRIPTOR,
  create: (context: AdapterContext) => new MetaTraderAdapter(context, "mt4"),
};
