/**
 * The Binance adapter: three REST surfaces, one credential, one read-only contract.
 *
 * READ-ONLY, STRUCTURALLY
 * Every request this file can produce goes through `#request()`, which sets `GET` and
 * nothing else. There is no order-placement, cancellation, transfer or withdrawal path
 * anywhere in this directory, not even unused, and the descriptor asks only for
 * `Enable Reading`. A key that happens to carry trading or withdrawal rights still works
 * — `verify()` reports it so the connection can be refused before the credential is
 * stored, because a permission FortaFlow never uses is a risk the trader took for nothing.
 *
 * THE ACCOUNT MODEL
 * One Binance key reads spot (`api.binance.com`), USD-M futures (`fapi.binance.com`) and
 * COIN-M futures (`dapi.binance.com`). Those are three hosts with three rate budgets and
 * genuinely different response shapes for the same concepts, so they are three
 * `ProviderAccount`s inside one connection, told apart by `AccountRef.externalId` being
 * `spot`, `usdm` or `coinm`. `listAccounts()` reports only the ones the key can actually
 * see, from the key's own permissions rather than by assuming.
 *
 * WHY EVERY WINDOWED READ WALKS SYMBOL BY SYMBOL
 * Binance has no endpoint that returns every fill on an account. `/api/v3/myTrades` and
 * `/api/v3/allOrders` both require a `symbol`, and COIN-M requires a `symbol` or a `pair`.
 * So `fetchExecutions` and `fetchOrders` walk a sorted list of markets, one page per call,
 * and encode "which market, and how far into it" in the cursor. `#tradedSymbols()`
 * documents how that list is derived and what it can miss; the descriptor's `limitations`
 * says the same thing in the trader's words, because it is a gap they can act on.
 *
 * WHY THE WALK IS BY ID AND NOT BY TIME
 * `fromId` and `orderId` are inclusive lower bounds on an ascending sequence. A fill
 * written into a time window that has already been read — which happens — cannot be
 * missed by an id walk, and can be missed by a time walk. The price is that a fresh
 * cursor restarts at the beginning of a market's history; the cursor is durable, so that
 * is paid once.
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
  Transaction,
  VerifyResult,
} from "../../core/types.ts";
import type {
  AccountRef,
  AdapterContext,
  ProviderAdapter,
  ProviderModule,
} from "../../core/adapter.ts";
import type { Capability, ProviderDescriptor } from "../../core/capabilities.ts";
import { environmentOf, requireCredential } from "../../core/adapter.ts";
import {
  badRequest,
  dataIntegrityError,
  isIntegrationError,
  notSupported,
} from "../../core/errors.ts";
import type { LimiterLike } from "../../sync/ports.ts";
import { parseRetryAfterMs } from "../../core/http.ts";
import {
  API_KEY_CREDENTIAL,
  API_SECRET_CREDENTIAL,
  BINANCE_DESCRIPTOR,
  PROVIDER_ID,
} from "./descriptor.ts";
import { BINANCE_HOSTS, BINANCE_TESTNET_HOSTS, toIntegrationError } from "./client.ts";
import type { QueryValue } from "./sign.ts";
import { canonicalQuery, signQuery } from "./sign.ts";
import type { BinanceSegment, BinanceSymbolRow } from "./symbols.ts";
import { BinanceSymbolTable } from "./symbols.ts";
import type {
  ApiRestrictions,
  DepositRecord,
  FuturesAccount,
  FuturesBalance,
  FuturesOrder,
  FuturesTrade,
  IncomeRecord,
  ServerTime,
  SpotAccount,
  SpotOrder,
  SpotTrade,
  SymbolConfig,
  UsdmPositionRisk,
  CoinmPositionRisk,
  WithdrawRecord,
} from "./payloads.ts";
import {
  hasExposure,
  numOr0,
  permissionWarnings,
  toCoinmPosition,
  toDepositTransaction,
  toFuturesBalance,
  toFuturesExecution,
  toFuturesOrder,
  toIncomeTransaction,
  toKeyPermissions,
  toSpotBalance,
  toSpotExecution,
  toSpotOrder,
  toUsdmAccountSnapshot,
  toUsdmPosition,
  toWithdrawalTransaction,
} from "./map.ts";

/** The three surfaces, in the order `listAccounts()` reports them. */
const SEGMENTS = ["spot", "usdm", "coinm"] as const;

/** What the trader sees on the account card. */
const SEGMENT_LABEL: Record<BinanceSegment, string> = {
  spot: "Spot & Wallet",
  usdm: "USD-M Futures",
  coinm: "COIN-M Futures",
};

/** What each surface's derivatives settle in, where that is a property of the account. */
const SEGMENT_SETTLE: Record<BinanceSegment, string | null> = {
  spot: null,
  usdm: "USDT",
  coinm: null,
};

/**
 * What each surface can actually produce, narrower than the provider as a whole.
 *
 * `accountCapabilities()` intersects these with the descriptor, so they can only ever
 * narrow. Spot holdings are balances and not positions, and spot has no funding ledger;
 * the wallet's deposit and withdrawal records belong to the account rather than to a
 * futures surface, so they are declared on spot only and the futures surfaces declare the
 * income ledger instead. Without this narrowing the engine would ask the spot surface for
 * positions on every sync and store an empty result as a fact.
 */
const SPOT_CAPABILITIES: Capability[] = [
  "spot",
  "orders",
  "openOrders",
  "executions",
  "balances",
  "instruments",
  "transactions",
  "deposits",
  "withdrawals",
  "historicalBackfill",
  "incrementalSync",
  "serverTime",
  "permissionIntrospection",
];

const FUTURES_CAPABILITIES: Capability[] = [
  "futures",
  "orders",
  "openOrders",
  "executions",
  "positions",
  "balances",
  "instruments",
  "transactions",
  "fundingPayments",
  "historicalBackfill",
  "incrementalSync",
  "serverTime",
  "permissionIntrospection",
];

/**
 * Published weights, one place, so a call site cannot quietly under-declare its cost.
 *
 * Taken from Binance's own endpoint documentation. Where a weight depends on whether a
 * `symbol` is sent, the figure here is the unfiltered form, because that is the form this
 * adapter uses: `openOrders` without a symbol costs 80 on spot and 40 on futures, and
 * paying that is the point — an unfiltered read is the only way a trader's forgotten
 * resting order on a market they no longer hold shows up at all.
 *
 * WITHDRAW_HISTORY IS NOT AN IP WEIGHT
 * Binance meters `/sapi/v1/capital/withdraw/history` on its per-UID budget (documented at
 * 18000 UID weight) rather than on the per-IP REQUEST_WEIGHT budget that
 * `RateLimitProfile` models, and the constraint that actually bites is its own
 * requests-per-second cap. Charging 18000 against a 2400-per-minute IP budget would stall
 * every other read for seven minutes over one page of withdrawals. It is charged 10 here
 * — enough to pace it, honest about being an approximation, and flagged in the descriptor's
 * `notes` so nobody later reads it as a documented figure.
 */
const WEIGHT = {
  time: 1,
  apiRestrictions: 1,
  spotAccount: 20,
  spotExchangeInfo: 20,
  spotMyTrades: 20,
  spotAllOrders: 20,
  spotOpenOrders: 80,
  futuresExchangeInfo: 1,
  usdmBalance: 5,
  usdmAccount: 5,
  usdmPositionRisk: 5,
  usdmSymbolConfig: 5,
  coinmBalance: 1,
  coinmPositionRisk: 1,
  futuresUserTrades: 5,
  futuresAllOrders: 20,
  futuresOpenOrders: 40,
  futuresIncome: 30,
  depositHistory: 1,
  withdrawHistory: 10,
} as const;

/** Binance caps every list this adapter reads at 1000 rows. */
const MAX_PAGE = 1000;
const DEFAULT_PAGE = 500;

/**
 * How many markets one connection will walk.
 *
 * A ceiling rather than a preference. The symbol list is derived from what the account
 * holds, and a whale holding two hundred assets would otherwise turn one backfill into a
 * walk over every market those assets pair into — thousands of 20-weight calls. Cut off at
 * a number that keeps a full pass inside a few minutes of budget.
 */
const MAX_SYMBOLS = 120;

/**
 * The quote assets a spot pair is looked for against.
 *
 * Binance lists roughly three thousand spot pairs and the account endpoint says only which
 * *assets* are held, not which markets were traded. Crossing held assets against every
 * possible quote would be the thousands-of-calls problem above; crossing them against the
 * quotes that actually carry volume is what makes the walk finite. Ordered by how likely a
 * retail fill is to have happened there, because `MAX_SYMBOLS` truncates the tail.
 */
const SPOT_QUOTES = ["USDT", "USDC", "FDUSD", "BTC", "ETH", "BNB", "TUSD", "EUR", "TRY", "BRL"];

/** Assets that are never the base of a pair worth walking for their own sake. */
const STABLE_BASES = new Set(["USDT", "USDC", "FDUSD", "TUSD", "BUSD"]);

/** The cursor's version tag, so a stored cursor from an older shape is recognisable. */
const CURSOR_V = "b1";

/**
 * Where a windowed read has got to.
 *
 * `symbol` and `id` drive the id walk; `stage` and `offset` drive the wallet and income
 * ledgers, which have no ids to walk. One opaque string either way — the engine never
 * looks inside it, and `pagination: "idAfter"` in the descriptor names the walk the
 * safety guarantee rests on rather than the encoding.
 */
interface BinanceCursor {
  symbol?: string;
  id?: number;
  stage?: string;
  offset?: number;
}

export class BinanceAdapter implements ProviderAdapter {
  readonly descriptor: ProviderDescriptor = BINANCE_DESCRIPTOR;

  /** Milliseconds to add to our clock to reach Binance's. Measured once, lazily. */
  #timeOffsetMs = 0;
  #offsetMeasured = false;

  /** The key's own permissions, fetched at most once per adapter. */
  #keyRestrictions: ApiRestrictions | null = null;
  #restrictionsRead = false;

  /** One `exchangeInfo` per surface per adapter: the mappers need it for every row. */
  readonly #tables = new Map<BinanceSegment, BinanceSymbolTable>();

  /** The derived market list per surface, so a paged walk does not re-derive it. */
  readonly #symbolLists = new Map<BinanceSegment, string[]>();

  constructor(private readonly context: AdapterContext) {}

  /**
   * Check the key, report which surfaces it can read, and warn about what it can do
   * that FortaFlow never needs.
   *
   * Ordered cheapest-and-most-diagnostic first. `/api/v3/time` is public and unsigned, so
   * a failure there is the network or Binance rather than the trader's key, and saying so
   * beats blaming them. Then `/sapi/v1/account/apiRestrictions` at weight 1 — the first
   * signed call, so the first thing a bad key can reject, and the cheapest one available.
   *
   * A key with `Enable Withdrawals` is reported here rather than tolerated, which is the
   * point of surfacing `permissions` at all: the caller can refuse the connection before
   * the credential is ever stored. `map.ts`'s `permissionWarnings()` writes the sentences,
   * including the one about `Enable Futures` having no read-only form.
   */
  async verify(): Promise<VerifyResult> {
    requireCredential(this.context, API_KEY_CREDENTIAL);
    requireCredential(this.context, API_SECRET_CREDENTIAL);

    const warnings: string[] = [];
    let skewMs: number | null = null;
    try {
      skewMs = await this.#measureSkew();
    } catch (error) {
      // Non-fatal: the clock check is a diagnostic, not a gate. A skew large enough to
      // break signing is worth reporting, but failing to measure it is not worth failing
      // a verify over — `recvWindow` is 10 seconds and most hosts are inside it.
      warnings.push(`Binance's server time could not be read: ${describe(error)}`);
    }

    const restrictions = await this.#restrictions();
    const permissions = permissionsOf(restrictions);
    if (restrictions) warnings.push(...permissionWarnings(permissions, restrictions));
    else
      warnings.push(
        "Binance would not say what this key is permitted to do, so its permissions could " +
          "not be checked. Confirm at Binance that it has Enable Reading and does not have " +
          "Enable Withdrawals.",
      );

    // `permissionWarnings()` covers withdrawals, transfers and the Enable Futures situation.
    // Spot and margin trading rights are warned about here rather than there, because there
    // the advice would be wrong for futures — Binance has no read-only futures permission —
    // while on spot it is straightforwardly actionable: a read-only key syncs everything
    // FortaFlow needs, so a key that can trade spot is carrying a risk for nothing.
    if (restrictions?.enableSpotAndMarginTrading === true) {
      warnings.push(
        "This key can place spot and margin trades. FortaFlow only ever reads — a key with " +
          "Enable Reading alone syncs exactly the same history and cannot move your money " +
          "if it is ever exposed.",
      );
    }

    const accounts = await this.listAccounts();
    if (accounts.length === 0) {
      warnings.push(
        "The key was accepted but no account came back with it. A key without Enable " +
          "Reading can authenticate and still show nothing — check that permission at " +
          "Binance and reconnect.",
      );
    } else if (!accounts.some((account) => account.externalId !== "spot")) {
      warnings.push(
        "Only your spot and wallet history will be synced. Futures history needs the " +
          "Enable Futures permission on the key, which Binance does not offer read-only.",
      );
    }

    return {
      ok: true,
      accounts,
      warnings,
      permissions,
      providerName: "Binance",
      serverTimeSkewMs: skewMs,
    };
  }

  /**
   * The surfaces this key can read.
   *
   * Driven by the key's own permissions rather than by probing three hosts, because
   * `apiRestrictions` costs 1 weight and answers the question exactly. Spot is offered
   * whenever the key can read at all; futures only when `enableFutures` is set, since
   * without it every `/fapi` and `/dapi` read is refused with `-2015` and an account that
   * can only ever error is worse than an account that is absent.
   *
   * When introspection is unavailable — Binance's testnet has no `/sapi/v1` at all — the
   * fallback is to offer all three and let the first futures read say `-2015` in
   * `client.ts`'s own words. That is the safe direction: a spot-only key gains an account
   * that reports a clear permission error, rather than a futures key silently losing one.
   *
   * `capabilities` is narrowed per account, which is what `accountCapabilities()` in
   * `core/capabilities.ts` exists for: spot has no positions and no funding ledger, and
   * futures has no deposit or withdrawal history of its own — those are wallet records.
   */
  listAccounts(): Promise<ProviderAccount[]> {
    return this.#restrictions().then((restrictions) => {
      const futures = restrictions === null || restrictions.enableFutures === true;
      const environment = environmentOf(this.context);
      return SEGMENTS.filter((segment) => segment === "spot" || futures).map((segment) => ({
        externalId: segment,
        label: SEGMENT_LABEL[segment],
        segment: segment === "spot" ? ("spot" as const) : ("futures" as const),
        currency: null,
        settleAsset: SEGMENT_SETTLE[segment],
        environment,
        login: null,
        server: null,
        capabilities: segment === "spot" ? SPOT_CAPABILITIES : FUTURES_CAPABILITIES,
        raw: { segment },
      }));
    });
  }

  /**
   * Binance's clock in epoch milliseconds, from the public spot endpoint.
   *
   * The spot host is used for all three surfaces deliberately. `/fapi/v1/time` and
   * `/dapi/v1/time` exist and answer, but the three hosts share Binance's clock, and one
   * offset measured once is what `sign.ts` was built to take.
   */
  async serverTime(): Promise<number> {
    const body = await this.#public<ServerTime>("spot", "/api/v3/time", {}, WEIGHT.time);
    const millis = typeof body?.serverTime === "number" ? body.serverTime : Number.NaN;
    if (!Number.isFinite(millis) || millis <= 0) {
      throw dataIntegrityError("Binance's /api/v3/time answer carried no readable timestamp.", {
        providerId: PROVIDER_ID,
      });
    }
    return millis;
  }

  /**
   * What the key may do, from Binance's own introspection endpoint.
   *
   * `/sapi/v1/account/apiRestrictions` answers about the *key*. `/api/v3/account` also
   * returns `canTrade` and `canWithdraw`, but those describe the account and are true for
   * almost every funded Binance account regardless of the key — reading them as key
   * permissions produces a withdrawal warning on a correctly scoped read-only key, which
   * teaches the trader to ignore the warning. `map.ts` documents the distinction.
   *
   * Degrades rather than throws when the endpoint is unreachable, with `introspected:
   * false` saying so, because a sync should not fail over a diagnostic.
   */
  async fetchPermissions(): Promise<KeyPermissions> {
    return permissionsOf(await this.#restrictions());
  }

  /**
   * The markets on one surface, with the precision and contract details a fill needs to be
   * interpreted.
   *
   * Public and unsigned, so an instrument cache can be warmed before any key exists. Kept
   * on the adapter after the first call because every mapped row needs it: without the
   * table a fill knows only `BTCUSDT`, and `BTCUSDT` is a spot pair on one host and a
   * perpetual swap on another.
   */
  async fetchInstruments(account: AccountRef): Promise<Instrument[]> {
    const segment = segmentOf(account);
    const table = await this.#symbolTable(segment);
    return table.instruments(segment);
  }

  /**
   * Balances for one surface.
   *
   * Spot's `/api/v3/account` enumerates every asset Binance lists, several hundred of them,
   * almost all zero. Those rows are dropped: writing them on every sync is cost without
   * information. The honest cost of that choice is that an asset which falls to exactly
   * zero disappears from this list rather than reporting a zero, so a stale non-zero row
   * for it would have to be aged out by the engine rather than overwritten — which is why
   * the filter is here and documented rather than buried in a mapper.
   */
  async fetchBalances(account: AccountRef): Promise<Balance[]> {
    const segment = segmentOf(account);
    if (segment === "spot") {
      const body = await this.#signed<SpotAccount>(
        "spot",
        "/api/v3/account",
        {},
        WEIGHT.spotAccount,
      );
      return (body.balances ?? [])
        .filter((row) => numOr0(row.free) !== 0 || numOr0(row.locked) !== 0)
        .map(toSpotBalance);
    }

    const path = segment === "usdm" ? "/fapi/v3/balance" : "/dapi/v1/balance";
    const cost = segment === "usdm" ? WEIGHT.usdmBalance : WEIGHT.coinmBalance;
    const rows = await this.#signed<FuturesBalance[]>(segment, path, {}, cost);
    return asArray(rows, path).map(toFuturesBalance);
  }

  /**
   * Equity, margin and leverage as one figure set. USD-M only.
   *
   * Spot has no account currency to total in and COIN-M's account endpoint reports its
   * totals in BTC while holding several settlement coins, so neither can be expressed as
   * one honest figure set. `map.ts` says the same, and the adapter refuses rather than
   * inventing one — a fabricated equity curve is worse than an absent one.
   */
  async fetchAccountSnapshot(account: AccountRef): Promise<AccountSnapshot> {
    const segment = segmentOf(account);
    if (segment !== "usdm") {
      throw notSupported("balances", `Binance ${SEGMENT_LABEL[segment]}`, {
        providerId: PROVIDER_ID,
      });
    }
    const body = await this.#signed<FuturesAccount>(
      "usdm",
      "/fapi/v3/account",
      {},
      WEIGHT.usdmAccount,
    );
    return toUsdmAccountSnapshot(body, this.context.clock.iso(), account.currency ?? "USDT");
  }

  /**
   * Open positions. Futures only — a spot holding is a balance, not a position.
   *
   * USD-M needs two calls because V3 of `positionRisk` stopped returning the per-symbol
   * leverage and margin mode: `/fapi/v1/symbolConfig` carries them now. When that second
   * call fails the positions are still returned, with `leverage: null` rather than a
   * fabricated 1 — `map.ts` is explicit that inventing a leverage of 1 would understate the
   * risk on a 20x position, which is a number a trader would act on.
   */
  async fetchPositions(account: AccountRef): Promise<Position[]> {
    const segment = segmentOf(account);
    if (segment === "spot") return [];
    const table = await this.#symbolTable(segment);

    if (segment === "coinm") {
      const rows = await this.#signed<CoinmPositionRisk[]>(
        "coinm",
        "/dapi/v1/positionRisk",
        {},
        WEIGHT.coinmPositionRisk,
      );
      return asArray(rows, "/dapi/v1/positionRisk")
        .filter(hasExposure)
        .map((row) => toCoinmPosition(row, table));
    }

    const rows = await this.#signed<UsdmPositionRisk[]>(
      "usdm",
      "/fapi/v3/positionRisk",
      {},
      WEIGHT.usdmPositionRisk,
    );
    const configs = await this.#symbolConfigs();
    return asArray(rows, "/fapi/v3/positionRisk")
      .filter(hasExposure)
      .map((row) => toUsdmPosition(row, configs.get(row.symbol), table));
  }

  /**
   * Currently working orders, across every market on the surface.
   *
   * Unfiltered and unwindowed, and both cost something. Omitting `symbol` is what takes the
   * spot call from weight 6 to weight 80, and it is worth it: a resting limit order is most
   * interesting precisely when it is on a market the trader has forgotten, which is exactly
   * the market a symbol filter derived from current holdings would not ask about. Not
   * windowed for the same reason — an order placed before the sync window began is still
   * open now.
   */
  async fetchOpenOrders(account: AccountRef): Promise<Order[]> {
    const segment = segmentOf(account);
    const table = await this.#symbolTable(segment);

    if (segment === "spot") {
      const rows = await this.#signed<SpotOrder[]>(
        "spot",
        "/api/v3/openOrders",
        {},
        WEIGHT.spotOpenOrders,
      );
      return asArray(rows, "/api/v3/openOrders").map((row) => toSpotOrder(row, table));
    }

    const path = segment === "usdm" ? "/fapi/v1/openOrders" : "/dapi/v1/openOrders";
    const rows = await this.#signed<FuturesOrder[]>(segment, path, {}, WEIGHT.futuresOpenOrders);
    return asArray(rows, path).map((row) => toFuturesOrder(row, segment, table));
  }

  /**
   * Order history, one page of one market per call.
   *
   * One page and not the whole window: the engine owns the loop, persists between pages and
   * survives a function timeout mid-backfill. Draining a two-year history behind a single
   * unresumable request is the alternative.
   *
   * `orderId` is an inclusive lower bound and the walk starts it at 0. That explicit zero
   * matters: Binance's rule is "if orderId is set, orders with id >= it are returned;
   * otherwise the most recent orders are returned", so omitting it would silently read the
   * newest page forever instead of walking forward from the beginning. Whether a literal 0
   * is accepted on every one of the three surfaces was not verifiable without a live key;
   * if any of them rejects it the fix is to start at 1, since order ids are positive.
   */
  async fetchOrders(account: AccountRef, window: SyncWindow): Promise<Page<Order>> {
    const segment = segmentOf(account);
    const table = await this.#symbolTable(segment);

    if (segment === "spot") {
      const walked = await this.#walk<SpotOrder>(
        segment,
        window,
        (symbol, orderId, limit) =>
          this.#signedList<SpotOrder>(
            "spot",
            "/api/v3/allOrders",
            { symbol, orderId, limit },
            WEIGHT.spotAllOrders,
          ),
        (row) => row.orderId,
        (row) => row.time,
      );
      return { ...walked, items: walked.items.map((row) => toSpotOrder(row, table)) };
    }

    const path = segment === "usdm" ? "/fapi/v1/allOrders" : "/dapi/v1/allOrders";
    const walked = await this.#walk<FuturesOrder>(
      segment,
      window,
      (symbol, orderId, limit) =>
        this.#signedList<FuturesOrder>(
          segment,
          path,
          { symbol, orderId, limit },
          WEIGHT.futuresAllOrders,
        ),
      (row) => row.orderId,
      (row) => row.time,
    );
    return { ...walked, items: walked.items.map((row) => toFuturesOrder(row, segment, table)) };
  }

  /**
   * Fills, one page of one market per call. The most important method in the file.
   *
   * An execution is what every FortaFlow number is computed from, and it is the one entity
   * where a duplicate or a missing row shows up to the trader as a wrong figure rather than
   * as an empty card. Hence the `fromId` walk rather than a time walk: `fromId` is an
   * inclusive lower bound on an ascending sequence, so a fill that lands inside a window
   * already read still comes back, whereas a time walk would step over it.
   *
   * `startTime`/`endTime` are deliberately never sent. Binance forbids combining them with
   * `fromId`, several of these endpoints cap the span they will accept, and the caps differ
   * per surface — so the window is applied to the rows after they arrive instead. That
   * costs reads on a long history and it is why the descriptor warns the first sync is
   * heavy; it does not cost correctness.
   */
  async fetchExecutions(account: AccountRef, window: SyncWindow): Promise<Page<Execution>> {
    const segment = segmentOf(account);
    const table = await this.#symbolTable(segment);

    if (segment === "spot") {
      const walked = await this.#walk<SpotTrade>(
        segment,
        window,
        (symbol, fromId, limit) =>
          this.#signedList<SpotTrade>(
            "spot",
            "/api/v3/myTrades",
            { symbol, fromId, limit },
            WEIGHT.spotMyTrades,
          ),
        (row) => row.id,
        (row) => row.time,
      );
      return { ...walked, items: walked.items.map((row) => toSpotExecution(row, table)) };
    }

    // COIN-M documents `symbol` or `pair` as required here and USD-M prices the call at 5
    // either way, so both surfaces are read symbol by symbol through the same walk.
    const path = segment === "usdm" ? "/fapi/v1/userTrades" : "/dapi/v1/userTrades";
    const walked = await this.#walk<FuturesTrade>(
      segment,
      window,
      (symbol, fromId, limit) =>
        this.#signedList<FuturesTrade>(
          segment,
          path,
          { symbol, fromId, limit },
          WEIGHT.futuresUserTrades,
        ),
      (row) => row.id,
      (row) => row.time,
    );
    return {
      ...walked,
      items: walked.items.map((row) => toFuturesExecution(row, segment, table)),
    };
  }

  /**
   * Everything that moved money and was not a fill.
   *
   * Two different ledgers behind one method, because that is how Binance is shaped. The
   * wallet's deposits and withdrawals are account-wide and belong to the spot surface; the
   * futures surfaces have their income ledger instead, which is where funding payments,
   * realised P&L, commission and rebates live. `SPOT_CAPABILITIES` and
   * `FUTURES_CAPABILITIES` declare that split so the engine never asks a surface for a
   * ledger it does not have.
   *
   * Neither ledger has ids to walk, so both are offset-paged behind the same opaque cursor.
   * Both windows are clamped: Binance serves the wallet history 90 days at a time and its
   * income history only covers the last three months, so a wider request is read as its
   * most recent 90 days rather than being sent and silently truncated.
   */
  async fetchTransactions(account: AccountRef, window: SyncWindow): Promise<Page<Transaction>> {
    const segment = segmentOf(account);
    const cursor = decodeCursor(window.cursor);
    const limit = clampLimit(window.pageLimit);
    const { startTime, endTime } = clampWindow(window);

    if (segment === "spot") {
      // Deposits first, then withdrawals, then done. Two stages in one cursor because the
      // engine's loop is one loop and these are one entity type.
      if ((cursor.stage ?? "deposit") === "deposit") {
        const offset = cursor.offset ?? 0;
        const rows = await this.#signedList<DepositRecord>(
          "spot",
          "/sapi/v1/capital/deposit/hisrec",
          { startTime, endTime, offset, limit },
          WEIGHT.depositHistory,
        );
        const items = rows.map(toDepositTransaction);
        const next =
          rows.length >= limit
            ? { stage: "deposit", offset: offset + rows.length }
            : { stage: "withdrawal", offset: 0 };
        return { items, cursor: encodeCursor(next), done: false };
      }

      const offset = cursor.offset ?? 0;
      const rows = await this.#signedList<WithdrawRecord>(
        "spot",
        "/sapi/v1/capital/withdraw/history",
        { startTime, endTime, offset, limit },
        WEIGHT.withdrawHistory,
      );
      const items = rows.map(toWithdrawalTransaction);
      if (rows.length < limit) return { items, done: true };
      return {
        items,
        cursor: encodeCursor({ stage: "withdrawal", offset: offset + rows.length }),
        done: false,
      };
    }

    // The income ledger. `page` is 1-based and is the only pagination Binance offers here;
    // `incomeType` is deliberately not filtered, because a ledger missing its commission
    // and rebate rows would make realised P&L wrong in a way that still looks plausible.
    const table = await this.#symbolTable(segment);
    const page = cursor.offset ?? 1;
    const path = segment === "usdm" ? "/fapi/v1/income" : "/dapi/v1/income";
    const rows = await this.#signedList<IncomeRecord>(
      segment,
      path,
      { startTime, endTime, page, limit },
      WEIGHT.futuresIncome,
    );
    const items = rows.map((row) => toIncomeTransaction(row, segment, table));
    if (rows.length < limit) return { items, done: true };
    return { items, cursor: encodeCursor({ stage: "income", offset: page + 1 }), done: false };
  }

  /**
   * One page of one market's ascending history, and the cursor that says where to go next.
   *
   * The sorted market list is what makes resuming safe. The cursor names a symbol rather
   * than an index, and resuming seeks to the first symbol at or after it, so a list that
   * changed between calls — a new balance appeared, an old one went to zero — cannot skip a
   * market or re-read one. An index would have quietly done both.
   *
   * Ending a market on a short page rather than on an empty one saves a request per market,
   * which over a hundred markets is a hundred requests at weight 20. A page that reaches the
   * far end of the window ends the market too: ids ascend with time, so nothing older is
   * behind a newer row.
   */
  async #walk<TRow>(
    segment: BinanceSegment,
    window: SyncWindow,
    read: (symbol: string, fromId: number, limit: number) => Promise<TRow[]>,
    idOf: (row: TRow) => number,
    timeOf: (row: TRow) => number,
  ): Promise<Page<TRow>> {
    const symbols = await this.#tradedSymbols(segment, window);
    if (symbols.length === 0) return { items: [], done: true };

    const cursor = decodeCursor(window.cursor);
    let index = 0;
    let fromId = 0;
    if (cursor.symbol) {
      const at = symbols.findIndex((symbol) => symbol >= (cursor.symbol as string));
      if (at < 0) return { items: [], done: true };
      index = at;
      if (symbols[at] === cursor.symbol) fromId = cursor.id ?? 0;
    }

    const symbol = symbols[index];
    if (symbol === undefined) return { items: [], done: true };

    const limit = clampLimit(window.pageLimit);
    const batch = await read(symbol, fromId, limit);
    const fromMs = Date.parse(window.from);
    const toMs = Date.parse(window.to);

    let highest = fromId;
    let pastWindow = false;
    const items: TRow[] = [];
    for (const row of batch) {
      const id = idOf(row);
      if (Number.isFinite(id) && id >= highest) highest = id;
      const at = timeOf(row);
      if (at > toMs) pastWindow = true;
      else if (at >= fromMs) items.push(row);
    }

    if (batch.length >= limit && !pastWindow) {
      return { items, cursor: encodeCursor({ symbol, id: highest + 1 }), done: false };
    }
    const next = symbols[index + 1];
    if (next === undefined) return { items, done: true };
    return { items, cursor: encodeCursor({ symbol: next, id: 0 }), done: false };
  }

  /**
   * Which markets to walk, and the honest account of what that can miss.
   *
   * Binance publishes no "markets this account has traded" endpoint, and asking about all
   * three thousand of them at weight 20 each is not a backfill, it is a ban. So the list is
   * derived, differently per surface and documented in the descriptor's `limitations`
   * because it is a gap a trader can act on:
   *
   * SPOT — the assets currently held, crossed against the quote assets that carry retail
   * volume, keeping only pairs Binance actually lists. This finds every market the trader
   * still holds something in and misses one they have sold out of completely. Telling them
   * that plainly, and telling them the workaround (hold a dust balance and resync), is
   * better than a symbol list that looks exhaustive and is not.
   *
   * FUTURES — the income ledger names the symbol on every realised-P&L, commission and
   * funding row, and it is queryable without a symbol, so it is a genuine record of what was
   * traded rather than an inference. Current exposure is unioned in, because a position
   * opened inside the window has fills but may have produced no realised P&L yet.
   *
   * Cached per adapter: a hundred-page walk must not re-derive this a hundred times. The
   * window is effectively fixed for one sync run, which is what makes caching on the segment
   * alone correct here.
   */
  async #tradedSymbols(segment: BinanceSegment, window: SyncWindow): Promise<string[]> {
    const cached = this.#symbolLists.get(segment);
    if (cached) return cached;

    const listed = (await this.#symbolTable(segment)).instruments(segment);
    const known = new Set(listed.map((instrument) => instrument.providerSymbol));
    const wanted = new Set<string>();

    if (segment === "spot") {
      const body = await this.#signed<SpotAccount>(
        "spot",
        "/api/v3/account",
        {},
        WEIGHT.spotAccount,
      );
      const held = (body.balances ?? [])
        .filter((row) => numOr0(row.free) !== 0 || numOr0(row.locked) !== 0)
        .map((row) => row.asset.toUpperCase());
      for (const asset of held) {
        if (STABLE_BASES.has(asset)) continue;
        for (const quote of SPOT_QUOTES) {
          if (asset === quote) continue;
          const symbol = `${asset}${quote}`;
          if (known.has(symbol)) wanted.add(symbol);
        }
      }
    } else {
      for (const symbol of await this.#futuresTradedSymbols(segment, window)) {
        if (known.has(symbol)) wanted.add(symbol);
      }
    }

    const symbols = [...wanted].sort().slice(0, MAX_SYMBOLS);
    this.#symbolLists.set(segment, symbols);
    this.context.log.debug("binance market walk prepared", { segment, markets: symbols.length });
    return symbols;
  }

  /**
   * The futures markets this account traded in the window, from the income ledger.
   *
   * One page of income at weight 30 buys the symbol of up to a thousand money movements,
   * which for a retail account is the whole window. Current exposure is added because a
   * position opened late in the window has fills but may not have realised anything yet.
   *
   * Failing softly on the income read is deliberate: it needs the same `Enable Futures`
   * permission as everything else here, so if it is refused the positions call will be too,
   * and returning the symbols we did manage to learn beats returning none.
   */
  async #futuresTradedSymbols(segment: BinanceSegment, window: SyncWindow): Promise<string[]> {
    const found = new Set<string>();
    const { startTime, endTime } = clampWindow(window);
    const path = segment === "usdm" ? "/fapi/v1/income" : "/dapi/v1/income";

    try {
      const rows = await this.#signedList<IncomeRecord>(
        segment,
        path,
        { startTime, endTime, page: 1, limit: MAX_PAGE },
        WEIGHT.futuresIncome,
      );
      for (const row of rows) if (row.symbol) found.add(row.symbol);
    } catch (error) {
      this.context.log.debug("binance income ledger unavailable for market discovery", {
        segment,
        reason: describe(error),
      });
    }

    try {
      const positions = await this.fetchPositions({ externalId: segment });
      for (const position of positions) found.add(position.providerSymbol);
    } catch (error) {
      this.context.log.debug("binance positions unavailable for market discovery", {
        segment,
        reason: describe(error),
      });
    }
    return [...found];
  }

  /**
   * One `exchangeInfo` per surface, fetched once and kept.
   *
   * Public, so it works before a key is entered. Spot's costs 20 and the two futures ones
   * cost 1, which is why this is cached rather than re-read per page: a hundred-page walk
   * would otherwise spend two thousand weight on a list that does not change during a sync.
   */
  async #symbolTable(segment: BinanceSegment): Promise<BinanceSymbolTable> {
    const cached = this.#tables.get(segment);
    if (cached) return cached;

    const path = segment === "spot" ? "/api/v3/exchangeInfo" : "/fapi/v1/exchangeInfo";
    const cost = segment === "spot" ? WEIGHT.spotExchangeInfo : WEIGHT.futuresExchangeInfo;
    const body = await this.#public<{ symbols?: BinanceSymbolRow[] }>(
      segment,
      segment === "coinm" ? "/dapi/v1/exchangeInfo" : path,
      {},
      cost,
    );
    const table = new BinanceSymbolTable().add(body?.symbols ?? [], segment);
    this.#tables.set(segment, table);
    return table;
  }

  /**
   * Per-symbol leverage and margin mode for USD-M, which `positionRisk` V3 stopped
   * returning. An empty map on failure, so a position still reports without a fabricated
   * leverage.
   */
  async #symbolConfigs(): Promise<Map<string, SymbolConfig>> {
    const configs = new Map<string, SymbolConfig>();
    try {
      const rows = await this.#signedList<SymbolConfig>(
        "usdm",
        "/fapi/v1/symbolConfig",
        {},
        WEIGHT.usdmSymbolConfig,
      );
      for (const row of rows) if (row.symbol) configs.set(row.symbol, row);
    } catch (error) {
      this.context.log.debug("binance symbolConfig unavailable; leverage will be null", {
        reason: describe(error),
      });
    }
    return configs;
  }

  /**
   * The key's permissions, at most once per adapter.
   *
   * Returns null rather than throwing when Binance will not answer — the testnet has no
   * `/sapi/v1` at all, so a testnet connection would otherwise be unable to verify. An
   * `auth` or `permission` failure is rethrown, because those mean the credential itself is
   * the problem and `verify()` must surface that rather than degrade past it.
   */
  async #restrictions(): Promise<ApiRestrictions | null> {
    if (this.#restrictionsRead) return this.#keyRestrictions;
    try {
      this.#keyRestrictions = await this.#signed<ApiRestrictions>(
        "spot",
        "/sapi/v1/account/apiRestrictions",
        {},
        WEIGHT.apiRestrictions,
      );
    } catch (error) {
      const kind = isIntegrationError(error) ? error.kind : "";
      if (kind === "auth" || kind === "permission") throw error;
      this.context.log.debug("binance key permissions could not be read", {
        reason: describe(error),
      });
      this.#keyRestrictions = null;
    }
    this.#restrictionsRead = true;
    return this.#keyRestrictions;
  }

  /**
   * Our clock minus Binance's, in milliseconds, and the offset every later signature uses.
   *
   * Measured around the request so the round trip does not read as drift. Binance rejects a
   * signature whose timestamp is ahead of its own clock with `-1021`, a message that reads
   * like a bug in the signing code and is not, which is why the figure is surfaced on
   * `VerifyResult` rather than only used.
   */
  async #measureSkew(): Promise<number> {
    const before = this.context.clock.now();
    const remote = await this.serverTime();
    const skew = before - remote;
    this.#timeOffsetMs = -skew;
    this.#offsetMeasured = true;
    return skew;
  }

  /**
   * Measure the clock offset once, before the first signed request of a sync run.
   *
   * `verify()` measures it and the offset is not persisted between invocations, so without
   * this a scheduled backfill would sign every request with an unadjusted edge clock. One
   * public call at weight 1 per adapter removes a whole class of `-1021` failure. The flag
   * is set before the attempt so a host that cannot reach `/time` does not retry it on every
   * request.
   */
  async #ensureOffset(): Promise<void> {
    if (this.#offsetMeasured) return;
    this.#offsetMeasured = true;
    try {
      await this.#measureSkew();
    } catch (error) {
      this.context.log.debug("binance clock offset could not be measured; signing with ours", {
        reason: describe(error),
      });
    }
  }

  /** An unsigned, unkeyed read. Sending a credential where none is needed widens nothing. */
  async #public<T>(
    segment: BinanceSegment,
    path: string,
    params: Record<string, QueryValue>,
    cost: number,
  ): Promise<T> {
    return this.#request<T>(segment, path, canonicalQuery(params), {}, cost);
  }

  /**
   * A signed read.
   *
   * The signed string travels inside `url` and never as `HttpRequest.query`: Binance hashes
   * those exact bytes, so nothing downstream may re-encode or reorder them. `sign.ts` is the
   * only thing that builds it.
   */
  async #signed<T>(
    segment: BinanceSegment,
    path: string,
    params: Record<string, QueryValue>,
    cost: number,
  ): Promise<T> {
    await this.#ensureOffset();
    const signed = await signQuery(params, {
      apiKey: requireCredential(this.context, API_KEY_CREDENTIAL),
      apiSecret: requireCredential(this.context, API_SECRET_CREDENTIAL),
      clock: this.context.clock,
      timeOffsetMs: this.#timeOffsetMs,
    });
    return this.#request<T>(segment, path, signed.queryString, signed.headers, cost);
  }

  /** A signed read that must answer with an array, checked rather than assumed. */
  async #signedList<T>(
    segment: BinanceSegment,
    path: string,
    params: Record<string, QueryValue>,
    cost: number,
  ): Promise<T[]> {
    return asArray(await this.#signed<T[]>(segment, path, params, cost), path);
  }

  /**
   * The one place a Binance request leaves this process. Always GET.
   *
   * Weight is spent before the call, not after, because a limiter that charges after the fact
   * has already let the burst through. `x-mbx-used-weight-1m` is fed back afterwards so
   * Binance's own count overrides ours — a retry that timed out locally still spent budget
   * server-side, and another job on the same IP is otherwise invisible to us.
   *
   * A `{code, msg}` body is checked even on a 2xx, because several `/sapi/v1` paths answer
   * 200 with a refusal in the body, and `toIntegrationError` is what turns Binance's numeric
   * codes into something a trader can act on. No credential is ever put into an error: the
   * key travels in a header this function never reads back, and `core/errors.ts` redacts
   * anything it is handed.
   */
  async #request<T>(
    segment: BinanceSegment,
    path: string,
    queryString: string,
    headers: Record<string, string>,
    cost: number,
  ): Promise<T> {
    await this.context.limiter.acquire(cost);
    const base = this.#hostFor(segment);
    const url = queryString ? `${base}${path}?${queryString}` : `${base}${path}`;
    const response = await this.context.transport<T>({ method: "GET", url, headers });
    observeUsage(this.context.limiter, response.headers);

    const now = this.context.clock.now();
    if (response.status < 200 || response.status >= 300) {
      throw toIntegrationError(
        response.status,
        response.body,
        parseRetryAfterMs(response.headers["retry-after"], now),
      );
    }
    if (isRefusal(response.body)) throw toIntegrationError(response.status, response.body);
    return response.body;
  }

  /**
   * Which host a surface lives on.
   *
   * `context.baseUrl` wins when present — a recorded fixture server, a regional endpoint —
   * and the testnet table is used for anything that is not `live`, because sending a real
   * credential to a testnet host is the one direction of this mistake that cannot be undone
   * by a retry.
   */
  #hostFor(segment: BinanceSegment): string {
    const override = this.context.baseUrl;
    if (override) return override.replace(/\/+$/, "");
    const live = environmentOf(this.context) === "live";
    return (live ? BINANCE_HOSTS : BINANCE_TESTNET_HOSTS)[segment];
  }
}

/**
 * Which surface an account names.
 *
 * Throws rather than defaulting. A default of `spot` would read spot history and store it
 * against a futures account, which is a wrong number rather than an error — and a wrong
 * number is the one failure mode this integration layer is built to avoid.
 */
function segmentOf(account: AccountRef): BinanceSegment {
  const id = account.externalId;
  if (id === "spot" || id === "usdm" || id === "coinm") return id;
  throw badRequest(
    `Binance has no surface called "${id}". A Binance account is spot, usdm or coinm.`,
    { providerId: PROVIDER_ID },
  );
}

/**
 * The key's permissions, or an honest "we do not know".
 *
 * `introspected: false` with every flag null is the shape that matters here: claiming a key
 * cannot withdraw because we failed to ask would be asserting something Binance never said,
 * and it is exactly the assertion that would let a withdrawal-capable key be stored quietly.
 */
function permissionsOf(restrictions: ApiRestrictions | null): KeyPermissions {
  if (restrictions) return toKeyPermissions(restrictions);
  return {
    read: true,
    trade: null,
    withdraw: null,
    transfer: null,
    scopes: [],
    introspected: false,
  };
}

/**
 * Feed Binance's own weight count back to the limiter, when the limiter can take it.
 *
 * `LimiterLike` names only `acquire` and `penalise`, while `sync/limiter.ts` also implements
 * `observeHeaders`. Checked structurally rather than cast, so a test double that does not
 * implement it — or a future limiter that drops it — is not a crash.
 */
function observeUsage(limiter: LimiterLike, headers: Record<string, string>): void {
  const observer = limiter as LimiterLike & {
    observeHeaders?: (headers: Record<string, string>) => void;
  };
  if (typeof observer.observeHeaders === "function") observer.observeHeaders(headers);
}

/** A Binance `{code, msg}` refusal, which can arrive with a 200 on some `/sapi/v1` paths. */
function isRefusal(body: unknown): boolean {
  if (typeof body !== "object" || body === null || Array.isArray(body)) return false;
  const code = (body as { code?: unknown }).code;
  return typeof code === "number" && code < 0;
}

/**
 * An array, or a `dataIntegrity` error naming the endpoint that did not send one.
 *
 * Binance answers most of these paths with a bare array, and a refusal shaped as an object
 * would otherwise reach `.map()` and throw a `TypeError` with no indication of which of a
 * dozen calls produced it.
 */
function asArray<T>(body: T[], what: string): T[] {
  if (Array.isArray(body)) return body;
  throw dataIntegrityError(`Binance's answer to ${what} was not a list.`, {
    providerId: PROVIDER_ID,
  });
}

/** Binance caps every list this adapter reads at 1000 rows. */
function clampLimit(pageLimit: number | undefined): number {
  if (pageLimit === undefined || !Number.isFinite(pageLimit)) return DEFAULT_PAGE;
  return Math.max(1, Math.min(Math.floor(pageLimit), MAX_PAGE));
}

/**
 * The ledger window, clamped to what Binance will actually serve.
 *
 * The wallet endpoints accept 90 days per query and the income ledger retains three months,
 * so a wider request is read as its most recent 90 days. Clamping here rather than sending
 * the wider range is the difference between a short answer we know about and a truncated one
 * we do not — the descriptor's `historyHorizonDays` publishes the same figure, so the engine
 * and the trader are both told the same thing.
 */
function clampWindow(window: SyncWindow): { startTime: number; endTime: number } {
  const span = BINANCE_DESCRIPTOR.historyHorizonDays * 86_400_000;
  const to = Date.parse(window.to);
  const from = Date.parse(window.from);
  const endTime = Number.isFinite(to) ? to : from + span;
  const startTime = Number.isFinite(from) ? Math.max(from, endTime - span) : endTime - span;
  return { startTime, endTime };
}

/**
 * The cursor, as urlencoded key-values behind a version tag.
 *
 * A format rather than a bare id because two different walks share it, and versioned because
 * a cursor outlives a deploy: an unrecognised tag restarts the walk rather than being read as
 * a position it never meant.
 */
function encodeCursor(cursor: BinanceCursor): string {
  const parts = new URLSearchParams({ v: CURSOR_V });
  if (cursor.symbol) parts.set("s", cursor.symbol);
  if (cursor.id !== undefined) parts.set("i", String(cursor.id));
  if (cursor.stage) parts.set("t", cursor.stage);
  if (cursor.offset !== undefined) parts.set("o", String(cursor.offset));
  return parts.toString();
}

/** The inverse. An empty result means "start at the beginning", which is always safe. */
function decodeCursor(raw: string | undefined): BinanceCursor {
  if (!raw) return {};
  const parts = new URLSearchParams(raw);
  if (parts.get("v") !== CURSOR_V) return {};

  const out: BinanceCursor = {};
  const symbol = parts.get("s");
  if (symbol) out.symbol = symbol;
  const stage = parts.get("t");
  if (stage) out.stage = stage;

  const id = parts.get("i");
  if (id !== null) {
    const parsed = Number(id);
    if (Number.isFinite(parsed) && parsed >= 0) out.id = Math.floor(parsed);
  }
  const offset = parts.get("o");
  if (offset !== null) {
    const parsed = Number(offset);
    if (Number.isFinite(parsed) && parsed >= 0) out.offset = Math.floor(parsed);
  }
  return out;
}

/** An error's message, for a log line. Never a credential — `core/errors.ts` redacts. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The factory the registry calls.
 *
 * Synchronous, does no I/O and does not read the credentials: `validateModule()` builds one
 * with an inert context at boot to check every declared capability against the method that
 * must serve it, and a factory that reached for a key or a socket would fail that check.
 */
export const createBinanceAdapter = (context: AdapterContext): ProviderAdapter =>
  new BinanceAdapter(context);

/**
 * The registry entry.
 *
 * One module for the whole exchange. Spot, USD-M and COIN-M are accounts inside one
 * connection selected by `AccountRef.externalId`, not separate provider ids: one key reads
 * all three, and splitting them would make a trader enter the same credential three times.
 */
export const binanceModule: ProviderModule = {
  descriptor: BINANCE_DESCRIPTOR,
  create: createBinanceAdapter,
};
