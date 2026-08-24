/**
 * The Kraken Spot adapter: eleven read endpoints, one account, no writes.
 *
 * READ-ONLY, AND THE VERB IS NOT THE TEST. Every private call below goes out as a POST
 * because Kraken has no authenticated GET — the reasoning, Kraken's own documentation
 * reference and the list of mutating endpoints this provider must never gain are all at the
 * top of `sign.ts`, and the endpoint table in `client.ts` is the enumerable proof: eleven
 * paths, all informational. `AddOrder`, `CancelOrder`, `Withdraw` and `WalletTransfer` appear
 * nowhere in this provider except as names in a comment explaining their absence.
 *
 * NOTHING IS VALIDATED IN THE CONSTRUCTOR. `AdapterFactory` is synchronous and is
 * documented as a factory that must not fail, so the credentials are read on first use
 * rather than at construction: the connect form needs a descriptor and the registry builds
 * adapters at boot, and neither should be able to throw because a field is blank. What that
 * buys is a missing credential surfacing as an `auth` error from the call that needed it,
 * naming the field, instead of as a provider that failed to load.
 *
 * OFFSET PAGING IS SAFE HERE ONLY BECAUSE THE WINDOW IS BOUNDED. Kraken pages history with
 * a numeric `ofs` over results ordered newest first, and offset paging over a growing list
 * skips rows: a fill that lands between page one and page two pushes everything down by one
 * and the row at the old boundary is never read. Every history call below therefore sends
 * `end` as well as `start`, so a fill arriving during a backfill falls outside the filter
 * instead of shifting the pages underneath it. The `SyncWindow` the engine supplies is what
 * makes that possible, and a call that dropped `end` would reintroduce the bug invisibly.
 *
 * SYMBOL METADATA IS FETCHED ONCE PER INSTANCE, LAZILY. `Assets` and `AssetPairs` are public
 * and unchanging within a sync, and every mapper needs them to turn `XXBTZUSD` into
 * `BTC/USD`. They are loaded on first need and shared, with the in-flight promise cached so
 * two concurrent capability reads cannot both pay for them.
 */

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
import type {
  AccountRef,
  AdapterContext,
  ProviderAdapter,
  ProviderModule,
} from "../../core/adapter.ts";
import { environmentOf, optionalCredential, requireCredential } from "../../core/adapter.ts";
import { expectObject } from "../../core/http.ts";
import { dataIntegrityError, IntegrationError } from "../../core/errors.ts";
import { KRAKEN_DESCRIPTOR } from "./descriptor.ts";
import { KrakenClient } from "./client.ts";
import { KrakenSymbolTable, normaliseAsset } from "./symbols.ts";
import type { KrakenPairRow } from "./symbols.ts";
import { num, secondsFromIso } from "./scalars.ts";
import {
  KRAKEN_ACCOUNT_ID,
  type KrakenTradeBalance,
  toAccount,
  toAccountSnapshot,
} from "./map/accounts.ts";
import { type KrakenExtendedBalance, toBalances, toBalancesSimple } from "./map/balances.ts";
import { type KrakenTrade, toExecutions } from "./map/executions.ts";
import { type KrakenOrder, toOrders } from "./map/orders.ts";
import { type KrakenPosition, toPositions } from "./map/positions.ts";
import { type KrakenLedgerEntry, toTransactions } from "./map/ledger.ts";

/**
 * Rows per page on every history endpoint. Kraken's own figure and not configurable:
 * `TradesHistory`, `ClosedOrders` and `Ledgers` return 50 and take an `ofs` offset. A short
 * page is therefore the last page, which is how `done` is decided below.
 */
const PAGE_SIZE = 50;

/**
 * The asset the account is valued in for `TradeBalance`, in Kraken's spelling.
 *
 * `ZUSD` is Kraken's own default and its legacy name for US dollars. It is sent verbatim
 * because that is what the endpoint accepts, and the snapshot is *labelled* with the
 * normalised name, so a trader sees "USD" while Kraken receives the string it wants.
 */
const VALUATION_ASSET = "ZUSD";

/** The offset a window resumes from. A malformed cursor restarts rather than skipping. */
function offsetFrom(window: SyncWindow): number {
  const parsed = num(window.cursor);
  return parsed !== null && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
}

/**
 * Where the next page starts, and whether there is one.
 *
 * Three independent conditions end the walk, and all three are needed. A short page means
 * the end on any offset-paged endpoint. An empty page means the end even when it is the
 * first. And `count` — Kraken's total for the filter — catches the case where the last page
 * is exactly full, which would otherwise cost one extra empty request per sync.
 *
 * `returned` is separate from `items.length` for the ledger, and getting that wrong is a
 * silent way to lose history. The offset counts *rows Kraken sent*, while `items` counts
 * rows kept — and `map/ledger.ts` drops every `trade` entry as a duplicate of a fill. A page
 * of 50 ledger rows that were all trades yields zero transactions, and advancing the offset
 * by zero would re-read the same 50 forever while treating a short kept-list as the end
 * would abandon the rest of the history.
 */
function nextPage<T>(
  items: T[],
  offset: number,
  count: number | null,
  returned: number = items.length,
): Page<T> {
  const exhausted = returned === 0 ||
    returned < PAGE_SIZE ||
    (count !== null && offset + returned >= count);
  if (exhausted) return { items, done: true };
  return { items, cursor: String(offset + returned), done: false };
}

/** Kraken's history filter, in the epoch seconds its `start`/`end` parameters take. */
const windowParams = (window: SyncWindow, offset: number) => ({
  start: secondsFromIso(window.from),
  end: secondsFromIso(window.to),
  ...(offset > 0 ? { ofs: offset } : {}),
});

export class KrakenAdapter implements ProviderAdapter {
  readonly descriptor = KRAKEN_DESCRIPTOR;

  private client: KrakenClient | null = null;
  private symbolTable: Promise<KrakenSymbolTable> | null = null;

  constructor(private readonly context: AdapterContext) {}

  /**
   * The client, built on first use.
   *
   * This is where the credentials are read, which is the whole reason the method exists:
   * doing it in the constructor would make `create()` throw for a connection with a blank
   * field, and the registry constructs adapters before any request has been made.
   */
  private api(): KrakenClient {
    if (this.client === null) {
      const otp = optionalCredential(this.context, "otp");
      this.client = new KrakenClient(this.context, {
        apiKey: requireCredential(this.context, "apiKey"),
        apiSecret: requireCredential(this.context, "apiSecret"),
        ...(otp === undefined ? {} : { otp }),
      });
    }
    return this.client;
  }

  /**
   * Assets and pairs, loaded once and shared.
   *
   * The promise rather than the resolved table is cached, so two capability reads starting
   * together make one pair of public calls instead of two. A failure clears the cache: a
   * transient public-endpoint outage should not poison an adapter for the rest of the run.
   */
  private symbols(): Promise<KrakenSymbolTable> {
    if (this.symbolTable === null) {
      this.symbolTable = this.loadSymbols().catch((error: unknown) => {
        this.symbolTable = null;
        throw error;
      });
    }
    return this.symbolTable;
  }

  private async loadSymbols(): Promise<KrakenSymbolTable> {
    const client = this.api();
    const assets = await client.public<Record<string, { altname?: string }>>("assets");
    const pairs = await client.public<Record<string, KrakenPairRow>>("assetPairs");
    return new KrakenSymbolTable().addAssets(assets).addPairs(pairs);
  }

  /**
   * Prove the credential, measure the clock, and say plainly what cannot be checked.
   *
   * The public clock first, then `BalanceEx`, then one narrow probe per remaining query
   * permission — seven counter points on the Starter tier, spent once at connect time. The
   * order matters — the skew is worth having even on a key that turns out to be rejected,
   * because a signature failure and a badly set clock look identical from the error string,
   * and `serverTimeSkewMs` is what tells them apart. `BalanceEx` is the cheapest private read
   * that proves both that the signature is right and that "Query Funds" is ticked; a rejected
   * key throws an `auth` error from `errors.ts` rather than returning `ok: false`, which is
   * the contract `core/adapter.ts` sets out.
   *
   * `permissions` is the honest shape of a provider with no introspection endpoint:
   * `read: true` because we just exercised it, `trade`, `withdraw` and `transfer` null
   * because Kraken will not say, and `introspected: false` so the UI renders "we cannot
   * tell" rather than a green tick. `scopes` is not empty though, and that is the one thing
   * that *can* be established: each query permission is proved by using it, so the list
   * holds the ones this key demonstrably has and `warnings` names the ones it lacks.
   *
   * WHAT THE WARNING IS FOR. A Kraken key very commonly carries more than its owner
   * intended — the API page's boxes are ticked per key and "Create & Modify Orders" sits
   * directly beneath the query ones. FortaFlow cannot detect that, and the only read-only
   * way to try would be `AddOrder` with `validate`, which this provider will not reach for
   * at any price. So the warning is unconditional and worded so a trader can act on it
   * before the credential is stored: the connect flow is the last point at which an
   * over-permissioned key can be refused rather than encrypted and kept.
   */
  async verify(): Promise<VerifyResult> {
    const skew = await this.skew();
    // Query Funds, and the signature itself. A rejected key throws from here.
    await this.api().private<Record<string, KrakenExtendedBalance>>("balanceEx", {
      capability: "balances",
    });

    const scopes = ["Query Funds"];
    const missing: string[] = [];
    for (const [scope, probe] of this.scopeProbes()) {
      ((await probe()) ? scopes : missing).push(scope);
    }

    const warnings: string[] = [];
    if (missing.length > 0) {
      warnings.push(
        `This key is missing ${missing.join(" and ")} on Kraken's API page. Everything ` +
          `those permissions cover will stay empty until they are ticked and the ` +
          `connection is re-verified.`,
      );
    }
    warnings.push(
      "Kraken does not publish what an API key is allowed to do, so FortaFlow cannot " +
        "confirm this key cannot trade or move money. Open Kraken's API page and check " +
        "that only the query permissions are ticked: if this key can create orders or " +
        "move funds, delete it and issue a query-only one before continuing. FortaFlow " +
        "never places an order and never moves funds — on Kraken alone it cannot prove " +
        "your key could not.",
    );

    this.context.log.info("kraken.verify.ok", {
      accountId: KRAKEN_ACCOUNT_ID,
      serverTimeSkewMs: skew,
      scopes,
      missingScopes: missing,
    });
    return {
      ok: true,
      accounts: [toAccount(environmentOf(this.context))],
      warnings,
      permissions: {
        read: true,
        trade: null,
        withdraw: null,
        transfer: null,
        scopes,
        introspected: false,
      },
      providerName: "Kraken",
      serverTimeSkewMs: skew,
    };
  }

  /**
   * The three query permissions beyond Query Funds, each paired with the read that proves it.
   *
   * Proved by use, because there is nothing else to ask. Each probe is the real endpoint the
   * matching capability syncs from, narrowed to a one-second window so a key with the
   * permission returns an empty page rather than fifty rows nobody asked for. Kraken answers
   * a key without the permission with `EGeneral:Permission denied`, which `errors.ts` turns
   * into a `permission` error — so the difference between "no history in that second" and
   * "not allowed" is the error kind, and neither is an empty success.
   *
   * `OpenOrders` takes no window and needs none: it returns the working set, which is small.
   */
  private scopeProbes(): [string, () => Promise<boolean>][] {
    const client = this.api();
    const now = Math.floor(this.context.clock.now() / 1000);
    const second = { start: now - 1, end: now };
    return [
      [
        "Query Open Orders & Trades",
        () => this.probe(() => client.private("openOrders", { capability: "openOrders" })),
      ],
      [
        "Query Closed Orders & Trades",
        () =>
          this.probe(() =>
            client.private("closedOrders", { params: second, capability: "orders" })
          ),
      ],
      [
        "Query Ledger Entries",
        () =>
          this.probe(() =>
            client.private("ledgers", {
              params: { ...second, without_count: true },
              capability: "transactions",
            })
          ),
      ],
    ];
  }

  /**
   * Whether one read was permitted.
   *
   * Only a `permission` failure answers "no". Everything else — a bad key, Kraken down, a
   * dropped socket — is rethrown, because reporting a connection as merely under-permissioned
   * when the real fault was an outage sends the trader to edit key settings that were never
   * wrong.
   */
  private async probe(read: () => Promise<unknown>): Promise<boolean> {
    try {
      await read();
      return true;
    } catch (error) {
      if (error instanceof IntegrationError && error.kind === "permission") return false;
      throw error;
    }
  }

  /**
   * The accounts a Kraken key exposes: exactly one, and no request is needed to know it.
   *
   * Kraken publishes no account list, so this returns the synthesised account from
   * `map/accounts.ts` without a call. A refresh that spent a request to learn something
   * already known would burn counter budget a backfill needs.
   */
  listAccounts(): Promise<ProviderAccount[]> {
    return Promise.resolve([toAccount(environmentOf(this.context))]);
  }

  /**
   * Kraken's clock in milliseconds.
   *
   * `unixtime` is whole seconds, so the skew this yields is accurate to about a second —
   * which is ample for its purpose. Kraken's nonce check is not a timestamp check: it wants
   * a value larger than the last one it saw for the key, so a clock a few seconds off is
   * harmless where on Binance it would be fatal. `rfc1123` is ignored; parsing a date string
   * to recover a number that is already present would only add a failure mode.
   */
  async serverTime(): Promise<number> {
    const remote = await this.remoteTimeMs();
    if (remote === null) {
      throw dataIntegrityError(
        "Kraken's Time endpoint returned no usable unixtime.",
        { providerId: "kraken", capability: "serverTime" },
      );
    }
    return remote;
  }

  private async remoteTimeMs(): Promise<number | null> {
    const result = await this.api().public<{ unixtime?: number }>("time");
    const seconds = num(expectObject(result, "Kraken's Time result")["unixtime"]);
    return seconds === null ? null : Math.round(seconds * 1000);
  }

  /** Our clock minus Kraken's, or null if Kraken's reply had no usable time. */
  private async skew(): Promise<number | null> {
    const before = this.context.clock.now();
    const remote = await this.remoteTimeMs();
    return remote === null ? null : before - remote;
  }

  /**
   * Every listed pair, from the public metadata this adapter already needs.
   *
   * `account` is unused, and that is correct rather than an oversight: Kraken's instrument
   * list is a property of the exchange and not of a key, and the signature is the shared
   * one every provider implements.
   */
  async fetchInstruments(_account: AccountRef): Promise<Instrument[]> {
    return (await this.symbols()).instruments();
  }

  /**
   * Balances, from `BalanceEx`, falling back to `Balance`.
   *
   * `BalanceEx` costs the same as `Balance` and carries `hold_trade`, which is the only way
   * to know how much of a balance is committed to a resting order — reporting `locked: 0`
   * for a trader with half their USD in the book is a wrong number, not a missing one. The
   * fallback fires only on an empty result, which is either a genuinely empty account (the
   * second call then costs one point and returns nothing) or an extended endpoint that has
   * changed shape (the second call saves the sync). Both are cheap; a silently empty balance
   * sheet is not.
   */
  async fetchBalances(_account: AccountRef): Promise<Balance[]> {
    const client = this.api();
    const extended = await client.private<Record<string, KrakenExtendedBalance>>("balanceEx", {
      capability: "balances",
    });
    const altnames = (await this.symbols()).altnames;
    if (Object.keys(extended).length > 0) return toBalances(extended, altnames);
    const simple = await client.private<Record<string, string>>("balance", {
      capability: "balances",
    });
    return toBalancesSimple(simple, altnames);
  }

  /**
   * Equity, margin and unrealised P&L, valued in one currency.
   *
   * Kraken values the whole account in whichever asset the request names, so the figure is
   * only meaningful alongside the label — which is why `VALUATION_ASSET` is sent verbatim and
   * the snapshot is labelled with its normalised name. `observedAt` comes from the injected
   * clock: the mapper is deliberately incapable of reading a clock itself, so the timestamp
   * that decides which of two snapshots is current is set exactly once, here.
   */
  async fetchAccountSnapshot(_account: AccountRef): Promise<AccountSnapshot> {
    const result = await this.api().private<KrakenTradeBalance>("tradeBalance", {
      params: { asset: VALUATION_ASSET },
      capability: "balances",
    });
    return toAccountSnapshot(
      result,
      normaliseAsset(VALUATION_ASSET),
      this.context.clock.iso(),
    );
  }

  /**
   * Open margin positions, consolidated per market and side by `map/positions.ts`.
   *
   * `docalcs: true` is not optional in practice: without it Kraken omits `value` and `net`,
   * and a position with no current value has no mark price and no unrealised P&L — the two
   * figures a trader looks at first. It costs nothing extra on the counter.
   */
  async fetchPositions(_account: AccountRef): Promise<Position[]> {
    const result = await this.api().private<Record<string, KrakenPosition>>("openPositions", {
      params: { docalcs: true },
      capability: "positions",
    });
    return toPositions(result, await this.symbols());
  }

  /**
   * Currently working orders — the whole set, unpaged.
   *
   * `OpenOrders` takes no offset and returns everything working, which is why this is not a
   * `Page`. `trades: true` asks Kraken to list the fill ids against each order, which is what
   * lets a partially filled order be tied to the executions that filled it without a second
   * lookup; the ids ride along in `raw`.
   */
  async fetchOpenOrders(_account: AccountRef): Promise<Order[]> {
    const result = await this.api().private<{ open?: Record<string, KrakenOrder> }>(
      "openOrders",
      { params: { trades: true }, capability: "openOrders" },
    );
    return toOrders(result.open ?? {}, await this.symbols());
  }

  /**
   * Historical orders, one 50-row page per call, newest first.
   *
   * `closetime: "close"` decides which timestamp `start`/`end` filter on, and the choice is
   * not cosmetic. Kraken's default is `both`, which matches an order if *either* its open or
   * its close time falls in the window — so an order placed inside the window and closed
   * long after it appears in a backfill of a period it did not belong to, and reappears when
   * the later period is synced. Filtering on close time alone gives each order exactly one
   * window, which is what makes the incremental cursor correct rather than merely plausible.
   */
  async fetchOrders(_account: AccountRef, window: SyncWindow): Promise<Page<Order>> {
    const offset = offsetFrom(window);
    const result = await this.api().private<{
      closed?: Record<string, KrakenOrder>;
      count?: number;
    }>("closedOrders", {
      params: { ...windowParams(window, offset), trades: true, closetime: "close" },
      capability: "orders",
    });
    const items = toOrders(result.closed ?? {}, await this.symbols());
    return nextPage(items, offset, num(result.count), Object.keys(result.closed ?? {}).length);
  }

  /**
   * Fills, one 50-row page per call. The costliest read Kraken offers, at 2 counter points.
   *
   * `consolidate_taker: false` is sent explicitly because the default changed and the two
   * settings produce *different transaction ids* for the same trading. Consolidated, a taker
   * order that swept several maker orders is reported as one row; unconsolidated, it is
   * reported as the individual fills Kraken assigned ids to. Switching mid-life would leave
   * both shapes in the table with no overlap in `external_id`, so every fill would be stored
   * twice. The unconsolidated form is also the truthful one: each row has its own price, and
   * consolidation reports a weighted average that matches no single trade.
   *
   * `trades: true` adds the position id to any fill that opened or closed a margin position,
   * which is what ties a fill to the entry in `fetchPositions`.
   */
  async fetchExecutions(_account: AccountRef, window: SyncWindow): Promise<Page<Execution>> {
    const offset = offsetFrom(window);
    const result = await this.api().private<{
      trades?: Record<string, KrakenTrade>;
      count?: number;
    }>("tradesHistory", {
      params: { ...windowParams(window, offset), trades: true, consolidate_taker: false },
      capability: "executions",
    });
    const items = toExecutions(result.trades ?? {}, await this.symbols());
    return nextPage(items, offset, num(result.count), Object.keys(result.trades ?? {}).length);
  }

  /**
   * Everything that moved money and was not a fill: deposits, withdrawals, transfers,
   * margin rollover interest and Kraken's ever-growing list of everything else.
   *
   * `without_count: false` costs nothing and buys the total for the filter, which is the only
   * way to know a full last page is the last page rather than paying for an empty request to
   * find out. It matters more here than anywhere else because this endpoint costs 2 points.
   *
   * THE ROW COUNT AND THE ITEM COUNT ARE DIFFERENT NUMBERS, AND CONFUSING THEM LOSES HISTORY.
   * `map/ledger.ts` drops every `trade` entry as the money side of a fill already recorded, so
   * a page of 50 rows from an active trader can yield two transactions or none. The offset
   * must advance by rows Kraken *sent*, which is why `Object.keys(...).length` is passed
   * separately from `items` — see `nextPage`.
   */
  async fetchTransactions(_account: AccountRef, window: SyncWindow): Promise<Page<Transaction>> {
    const offset = offsetFrom(window);
    const result = await this.api().private<{
      ledger?: Record<string, KrakenLedgerEntry>;
      count?: number;
    }>("ledgers", {
      params: { ...windowParams(window, offset), without_count: false },
      capability: "transactions",
    });
    const entries = result.ledger ?? {};
    const returned = Object.keys(entries).length;
    return nextPage(toTransactions(entries), offset, num(result.count), returned);
  }
}

/**
 * The factory the registry calls.
 *
 * Synchronous, does no I/O and reads no credential: `validateModule()` in
 * `providers/index.ts` builds one of these with an inert context at boot to check this
 * adapter's methods against the descriptor's claims, and a factory that reached for a key or
 * a socket would fail that check. `api()` above is where the credentials are read.
 */
export const createKrakenAdapter = (context: AdapterContext): ProviderAdapter =>
  new KrakenAdapter(context);

/**
 * The registry entry, exported from here rather than only from `index.ts` because
 * `providers/index.ts` imports the other providers' modules from their `adapter.ts`.
 *
 * One module for Kraken Spot. Kraken Futures is a different exchange on a different host
 * with its own keys and its own signing scheme, so it would be a second provider id and a
 * second directory rather than another account inside this connection — which is why the
 * descriptor declares no `futures` capability and says so in `limitations`.
 */
export const krakenModule: ProviderModule = {
  descriptor: KRAKEN_DESCRIPTOR,
  create: createKrakenAdapter,
};
