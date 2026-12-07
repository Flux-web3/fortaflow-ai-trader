/**
 * The Bybit V5 adapter: four accounts over one unified wallet, read-only, cursor-paged.
 *
 * WHY THERE ARE FOUR ACCOUNTS AND NOT THREE OR ONE
 * A Bybit unified account has one wallet and three product categories. Those are two
 * different granularities, and collapsing them either way produces wrong rows:
 *
 *   - One account for everything would mean `fetchInstruments` has to return spot pairs
 *     and perpetuals in one list, and `fetchPositions` has to be called for spot, which
 *     `/v5/position/list` does not even accept as a category.
 *   - One account per category would mean `fetchBalances` is called three times against
 *     the same account-wide `/v5/account/wallet-balance`, writing every coin balance
 *     three times over. The trader would see their USDT holding tripled.
 *
 * So the wallet is its own account (`unified`, segment `trading`) and owns balances and
 * the transaction ledger, while `spot`, `linear` and `inverse` own the per-category
 * reads. `ProviderAccount.capabilities` narrows each one, which is precisely what that
 * field exists for.
 *
 * WHY EVERY HISTORY READ CARRIES A COMPOSITE CURSOR
 * Bybit caps `/v5/execution/list`, `/v5/order/history` and `/v5/account/transaction-log`
 * at a seven-day request range while retaining two years, so a backfill is a walk over
 * roughly a hundred windows, each of which is itself cursor-paginated. Neither number
 * alone can resume that walk. `encodeCursor` below packs the window boundary and Bybit's
 * own `nextPageCursor` into the one opaque string the engine carries, which is what the
 * `SyncWindow.cursor` contract means by "a composite the adapter encoded itself".
 *
 * READ-ONLY BY CONSTRUCTION
 * Every request goes through `BybitClient`, whose method is hard-coded to GET with no
 * parameter that can change it, and `sign.ts` deliberately has no `signPost`. No order,
 * transfer or withdrawal endpoint is referenced anywhere in this directory, and no
 * withdrawal permission is ever requested — a key that holds one is refused by
 * `verify()`.
 */

import type {
  AccountRef,
  AdapterContext,
  AdapterFactory,
  ProviderAdapter,
  ProviderModule,
} from "../../core/adapter.ts";
import type { Capability, ProviderDescriptor } from "../../core/capabilities.ts";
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
import { badRequest, dataIntegrityError } from "../../core/errors.ts";
import { BybitClient, PROVIDER_ID } from "./client.ts";
import type { BybitList } from "./client.ts";
import type { QueryValue } from "./sign.ts";
import type { BybitCategory, BybitInstrumentRow } from "./symbols.ts";
import { BybitSymbolTable, CATEGORIES, toInstrument } from "./symbols.ts";
import type {
  BybitCoinRow,
  BybitExecutionRow,
  BybitOrderRow,
  BybitPositionRow,
  BybitTransactionRow,
  BybitWalletRow,
} from "./map.ts";
import {
  asCategory,
  isDoubleCountedType,
  num,
  toBalance,
  toExecution,
  toOrder,
  toPosition,
  toTransaction,
} from "./map.ts";

/** The account that owns the unified wallet, as opposed to a product category. */
const UNIFIED = "unified";

/** `accountType` for every private account endpoint. Bybit requires it explicitly. */
const ACCOUNT_TYPE = "UNIFIED";

/** Bybit's cap on a single history request, stated for all three history endpoints. */
const MAX_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Documented page maxima, per endpoint, because they disagree.
 *
 * Executions allow 100 and orders 50; positions allow 200 and instruments 1000. Passing a
 * `pageLimit` hint straight through would earn a `10001 Request parameter error` on the
 * endpoints with the lower caps, so each read clamps to its own maximum — which is what
 * `SyncWindow.pageLimit` being "a hint" is asking the adapter to do.
 */
const PAGE_MAX = {
  executions: 100,
  orders: 50,
  positions: 200,
  transactions: 50,
  instruments: 1000,
} as const;

/**
 * The settle coins linear reads have to be asked for one at a time.
 *
 * `/v5/position/list` requires `symbol` or `settleCoin` for `category=linear`, and
 * `/v5/order/realtime` requires `symbol`, `baseCoin` or `settleCoin`. Neither accepts
 * "all". USDT and USDC are the two coins Bybit settles linear contracts in, so a linear
 * account is read as two requests and the results concatenated. Inverse needs no such
 * parameter because it settles per-symbol in the base coin, and spot has no positions at
 * all — `/v5/position/list` does not accept `category=spot`.
 */
const LINEAR_SETTLE_COINS = ["USDT", "USDC"] as const;

/**
 * What Bybit's account-wide totals are denominated in.
 *
 * `/v5/account/wallet-balance` reports `totalEquity` and its siblings in USD regardless of
 * what the trader holds, which is why the snapshot currency is a constant rather than
 * being read off a field. The per-coin figures in `Balance` are in their own asset.
 */
const SNAPSHOT_CURRENCY = "USD";

/**
 * What this provider claims it can do — and, by omission, what it cannot.
 *
 * DELIBERATE ABSENCES, EACH FOR A STATED REASON
 *
 *   `options`      V5 supports `category=option`, but its instrument listing takes
 *                  different required parameters and its symbols are four-part dated
 *                  strings (`BTC-29JUL22-25000-C`) needing their own parser. Neither was
 *                  confirmed against the documentation, so it is declared absent rather
 *                  than guessed at.
 *   `deposits`,    On-chain movements live on `/v5/asset/deposit/query-record` and
 *   `withdrawals`  `/v5/asset/withdraw/query-record`, which need the `Wallet` permission
 *                  and were not confirmed here. Asking a trader to grant wallet access —
 *                  the permission group that also contains `Withdraw` — to read a deposit
 *                  list is a worse trade than not having the list. Internal moves still
 *                  reach the ledger as `transfer` rows from the transaction log.
 *   `margin`       Unified margin borrowing is reflected in the coin balances
 *                  (`borrowAmount`, `accruedInterest`) rather than as a separate account,
 *                  and no distinct margin read was confirmed.
 *   `realtime`     Bybit has a private WebSocket. Nothing in this layer consumes one.
 *
 * `historyHorizonDays` is 730 because all three history endpoints are documented at two
 * years — "Get Trade History (2 years)", "Get Order History (2 years)", and the
 * transaction log's "It supports up to 2 years worth of data". Declaring the real horizon
 * is what stops a first sync from returning eighteen months of a four-year account and
 * recording it as complete.
 */
export const descriptor: ProviderDescriptor = {
  id: PROVIDER_ID,
  name: "Bybit",
  kind: "exchange",
  capabilities: [
    "spot",
    "futures",
    "orders",
    "openOrders",
    "executions",
    "positions",
    "balances",
    "transactions",
    "fundingPayments",
    "instruments",
    "historicalBackfill",
    "incrementalSync",
    "serverTime",
    "permissionIntrospection",
  ],
  auth: {
    kind: "hmac",
    // Nothing has to be configured in the deployment: the trader brings the whole
    // credential. An empty list is what makes `configured` true on the public descriptor.
    serverSecrets: [],
    createKeyUrl: "https://www.bybit.com/app/user/api-management",
    // The permission group names Bybit's own `/v5/user/query-api` reports, so that what
    // the help text says matches what `fetchPermissions()` reads back. `Wallet` is listed
    // for the balance and ledger reads; `Withdraw` inside it is never needed and a key
    // that holds it is refused by `verify()`.
    requiredScopes: ["Read-only", "ContractTrade", "Spot", "Wallet"],
  },
  authFields: [
    {
      name: "apiKey",
      label: "API key",
      type: "password",
      required: true,
      help: "From Bybit → API Management. Create a read-only key, and leave the withdrawal permission off — FortaFlow never needs it and will refuse a key that has it.",
      secret: true,
    },
    {
      name: "apiSecret",
      label: "API secret",
      type: "password",
      required: true,
      help: "Shown once, when the key is created. If you no longer have it, delete the key and create another.",
      secret: true,
    },
  ],
  rateLimit: {
    style: "requests",
    // The lowest per-UID limit among the endpoints this adapter calls. Bybit meters per
    // endpoint — 50/s on executions, orders, positions and wallet balance, 25/s on the
    // transaction log — and one budget has to hold for all of them. Declaring the lower
    // figure costs a backfill a fraction of a second; declaring the higher one risks the
    // separate IP-level ban, which is measured in ten-minute increments.
    limit: 25,
    windowMs: 1_000,
    usageHeader: "x-bapi-limit-status",
    notes:
      "Per UID, on a rolling one-second window, priced per endpoint: 50/s for executions, orders, positions and wallet balance; 25/s for the transaction log. Separately capped at 600 requests per 5 seconds per IP, which returns HTTP 403 rather than a retCode.",
  },
  pagination: "cursor",
  historyHorizonDays: 730,
  readOnly: true,
  limitations: [
    "Bybit serves two years of history and answers at most seven days per request, so a first sync of an older account works backwards in weekly steps and can take several runs to complete.",
    "Trades are recorded from Bybit's execution history rather than from its wallet ledger. The ledger reports the same trades a second time, and counting both would double every figure on your dashboard.",
    "Deposits and withdrawals are not imported. Reading them requires granting wallet access, which is the same permission group that allows withdrawals, and FortaFlow will not ask for that. Transfers between your Bybit wallets are still recorded.",
    "Options are not supported yet. Spot, USDT and USDC perpetuals and futures, and coin-margined inverse contracts all are.",
    "Bybit no longer reports which margin mode a position uses, so positions are shown without one.",
  ],
};

/* ------------------------------------------------------------------ */
/* The composite cursor                                                */
/* ------------------------------------------------------------------ */

interface WalkState {
  /** The upper bound of the seven-day window currently being read, in epoch ms. */
  windowEndMs: number;
  /** Bybit's own `nextPageCursor` within that window, when there is a page left in it. */
  pageCursor?: string;
}

/**
 * `1735689600000|first%3D…%26last%3D…`
 *
 * A pipe rather than a colon or a comma because Bybit's own cursors are percent-encoded
 * (`first%3DBTCUSDT%26last%3DETHUSDT`) and contain neither, so the split is unambiguous
 * without escaping. Split on the first separator only, so a future cursor format
 * containing a pipe still round-trips.
 */
const encodeCursor = (state: WalkState): string => `${state.windowEndMs}|${state.pageCursor ?? ""}`;

const decodeCursor = (cursor: string | undefined, fallbackEndMs: number): WalkState => {
  if (!cursor) return { windowEndMs: fallbackEndMs };
  const separator = cursor.indexOf("|");
  if (separator < 0) return { windowEndMs: fallbackEndMs };
  const end = Number(cursor.slice(0, separator));
  const page = cursor.slice(separator + 1);
  return {
    windowEndMs: Number.isFinite(end) && end > 0 ? end : fallbackEndMs,
    ...(page ? { pageCursor: page } : {}),
  };
};

/** An ISO instant → epoch ms, refusing rather than defaulting when it will not parse. */
function epochMs(instant: string, what: string): number {
  const parsed = Date.parse(instant);
  if (!Number.isFinite(parsed)) {
    // Not a `dataIntegrity` failure: nothing came from the provider. A window the engine
    // could not express is our bug, and `badRequest` is the kind that says so and does not
    // retry it forever.
    throw badRequest(`The sync window's ${what} (${instant}) is not a valid instant.`, {
      providerId: PROVIDER_ID,
    });
  }
  return parsed;
}

/** `result` of `GET /v5/market/time`. Seconds and nanoseconds, both as strings. */
interface BybitTimeResult {
  timeSecond?: string;
  timeNano?: string;
}

/** `result` of `GET /v5/user/query-api`. Only the fields this adapter reads are named. */
interface BybitApiKeyResult {
  id?: string;
  note?: string;
  /** `0`: read and write. `1`: read only. */
  readOnly?: number;
  /** `0`: regular account. `1`: unified trade account. */
  uta?: number;
  isMaster?: boolean;
  parentUid?: string;
  userID?: number;
  permissions?: Record<string, string[]>;
  [key: string]: unknown;
}

class BybitAdapter implements ProviderAdapter {
  readonly descriptor = descriptor;

  readonly #client: BybitClient;
  /**
   * The instrument table, built once per adapter and shared by every mapper.
   *
   * Cached on the instance because a page of a hundred fills reports only `symbol`, and
   * re-fetching the instrument list for each page would multiply the request count by the
   * number of pages for data that does not change during a sync. Populated lazily and per
   * category, so a spot-only sync never pays for the perpetual list.
   */
  readonly #symbols = new BybitSymbolTable();
  readonly #loaded = new Set<BybitCategory>();

  constructor(private readonly context: AdapterContext) {
    this.#client = new BybitClient(context);
  }

  /* ---------------------------------------------------------------- */
  /* Server time                                                      */
  /* ---------------------------------------------------------------- */

  /**
   * Bybit's clock in epoch milliseconds.
   *
   * `timeNano` is a nineteen-digit string, which is larger than `Number.MAX_SAFE_INTEGER`
   * — parsing it and dividing would silently lose the low digits, and those are exactly
   * the digits a millisecond figure is made of. Slicing the last six characters off the
   * string is exact arithmetic performed as text, which is why it is done that way rather
   * than the obvious way. `timeSecond` is the fallback and costs only sub-second accuracy.
   */
  async serverTime(): Promise<number> {
    const result = await this.#client.request<BybitTimeResult>({
      path: "/v5/market/time",
      publicEndpoint: true,
    });
    const nano = result.timeNano ?? "";
    if (/^\d{7,}$/.test(nano)) {
      const ms = Number(nano.slice(0, -6));
      if (Number.isFinite(ms) && ms > 0) return ms;
    }
    const seconds = num(result.timeSecond);
    if (seconds === null || seconds <= 0) {
      throw dataIntegrityError("Bybit's server time response carried no usable instant.", {
        providerId: PROVIDER_ID,
      });
    }
    return Math.round(seconds * 1000);
  }

  /* ---------------------------------------------------------------- */
  /* Permissions                                                      */
  /* ---------------------------------------------------------------- */

  /**
   * What Bybit says this key is allowed to do.
   *
   * `readOnly` is an integer where `1` means read-only and `0` means read and write, so
   * `trade` is the inverse of it. That inversion is the sort of thing worth stating: a
   * mapping that read `readOnly` as a boolean would report every read-only key as able to
   * trade, and every trading key as safe.
   *
   * `withdraw` and `transfer` are looked for inside the `Wallet` group, whose documented
   * members include `Withdraw`, `AccountTransfer`, `SubMemberTransfer` and
   * `SubMemberTransferList`. The last of those is a read and is deliberately not counted as
   * a transfer right, because warning a trader about a listing permission would train them
   * to ignore the warning that matters.
   */
  async fetchPermissions(): Promise<KeyPermissions> {
    const result = await this.#client.request<BybitApiKeyResult>({
      path: "/v5/user/query-api",
      capability: "permissionIntrospection",
    });
    const groups = result.permissions ?? {};
    const wallet = groups["Wallet"] ?? [];
    // Flattened as `Group:Member` so the audit trail says which group granted what. A bare
    // `"Order"` is ambiguous between ContractTrade and Options; `"ContractTrade:Order"` is
    // not, and this list is read by a human deciding whether a key is safe.
    const scopes = Object.entries(groups)
      .flatMap(([group, members]) => (members ?? []).map((member) => `${group}:${member}`))
      .sort();

    return {
      read: true,
      trade: result.readOnly === 1 ? false : result.readOnly === 0 ? true : null,
      withdraw: wallet.includes("Withdraw"),
      transfer: wallet.includes("AccountTransfer") || wallet.includes("SubMemberTransfer"),
      scopes,
      introspected: true,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Verify and accounts                                              */
  /* ---------------------------------------------------------------- */

  /**
   * Check the credential, measure the clock, and refuse a key that can withdraw.
   *
   * The server time is read first and unauthenticated, because Bybit rejects a signature
   * whose timestamp is more than one second ahead of its own clock — so on a host running
   * fast, every signed call including this one fails until the offset is known. Measuring
   * it before signing anything turns "signature invalid" into a working connection.
   *
   * WHY A WITHDRAWAL-CAPABLE KEY IS `ok: false` AND NOT AN EXCEPTION
   * `core/types.ts` is explicit that a key which can withdraw is a refusal rather than a
   * warning. It is refused here by returning `ok: false` rather than by throwing, because
   * the credential itself is valid — Bybit accepted it — and the caller needs the
   * `permissions` detail to tell the trader precisely which permission to remove. An
   * exception would carry a sentence and discard the evidence behind it.
   */
  async verify(): Promise<VerifyResult> {
    const before = this.context.clock.now();
    const providerNow = await this.serverTime();
    const after = this.context.clock.now();
    // Midpoint of the round trip, so half the network latency is not charged to the skew.
    // Our clock minus Bybit's, matching `VerifyResult.serverTimeSkewMs`.
    const skewMs = Math.round((before + after) / 2) - providerNow;
    this.#client.timeOffsetMs = -skewMs;

    const key = await this.#client.request<BybitApiKeyResult>({
      path: "/v5/user/query-api",
      capability: "permissionIntrospection",
    });
    const permissions = await this.fetchPermissions();
    const warnings: string[] = [];

    if (permissions.withdraw) {
      warnings.push(
        "This API key is permitted to withdraw funds. FortaFlow only ever reads, and will " +
          "not use a key with withdrawal rights. Delete it at Bybit and create a read-only " +
          "key with the withdrawal permission left off.",
      );
    }
    if (permissions.trade) {
      warnings.push(
        "This key can place orders. FortaFlow never will, but a read-only key is safer.",
      );
    }
    if (key.uta === 0) {
      warnings.push(
        "This looks like a Bybit classic account rather than a Unified Trading Account. " +
          "FortaFlow reads the unified account's endpoints, so some history may be missing " +
          "until the account is upgraded at Bybit.",
      );
    }
    if (Math.abs(skewMs) > 5_000) {
      warnings.push(
        `This server's clock differs from Bybit's by about ${Math.round(skewMs / 1000)}s. ` +
          "The difference is corrected automatically, but a large drift can cause syncs to fail.",
      );
    }

    return {
      ok: !permissions.withdraw,
      accounts: this.#accounts(),
      warnings,
      // `note` is the label the trader gave the key at Bybit, which is more useful on a
      // connection card than the constant "Bybit" they already know they connected.
      providerName: key.note || null,
      permissions,
      serverTimeSkewMs: skewMs,
    };
  }

  /**
   * The four accounts, which are the same four for every Bybit credential.
   *
   * Synthesised rather than discovered because Bybit has no endpoint that lists them:
   * there is one unified wallet and three product categories, and which of them a trader
   * uses is visible from whether any rows come back, not from an account list. The
   * `externalId` values are therefore constants and must never change — they are half of
   * the uniqueness key each account row is upserted on, so renaming `linear` to `usdt`
   * later would orphan every row already written against it.
   */
  listAccounts(): Promise<ProviderAccount[]> {
    return Promise.resolve(this.#accounts());
  }

  #accounts(): ProviderAccount[] {
    const environment = this.context.environment ?? "live";
    const walletOnly: Capability[] = [
      "balances",
      "transactions",
      "fundingPayments",
      "serverTime",
      "permissionIntrospection",
    ];
    const perCategory: Capability[] = [
      "instruments",
      "orders",
      "openOrders",
      "executions",
      "historicalBackfill",
      "incrementalSync",
    ];

    return [
      {
        externalId: UNIFIED,
        label: "Unified wallet",
        segment: "trading",
        // The per-coin balances are each in their own asset; only the account-wide totals
        // are in USD, and those live on `AccountSnapshot` rather than here.
        currency: null,
        settleAsset: null,
        environment,
        login: null,
        server: null,
        capabilities: walletOnly,
        raw: { accountType: ACCOUNT_TYPE },
      },
      ...CATEGORIES.map((category): ProviderAccount => ({
        externalId: category,
        label: CATEGORY_LABELS[category],
        segment: category === "spot" ? "spot" : "futures",
        currency: null,
        // Linear settles in USDT and USDC, so no single asset is right; inverse settles in
        // each contract's base coin. Both are properties of the symbol here, not the
        // account, and `Instrument.settle` carries them.
        settleAsset: null,
        environment,
        login: null,
        server: null,
        // Spot has no positions: `/v5/position/list` accepts linear, inverse and option
        // only. Declaring `positions` here would have the engine call a method that
        // Bybit answers with `10001`, once per sync, forever.
        capabilities: category === "spot" ? perCategory : [...perCategory, "positions"],
        raw: { category },
      })),
    ];
  }

  /* ---------------------------------------------------------------- */
  /* Instruments                                                      */
  /* ---------------------------------------------------------------- */

  /**
   * Which category an `AccountRef` addresses, refusing anything else.
   *
   * A `badRequest` rather than a silent default, because the only way to get here with an
   * unrecognised id is a caller that has confused the wallet account with a category
   * account — and defaulting that to `spot` would file every perpetual fill under spot.
   */
  #categoryOf(account: AccountRef, capability: Capability): BybitCategory {
    const id = account.externalId;
    if (id === "spot" || id === "linear" || id === "inverse") return id;
    throw badRequest(
      `${capability} was requested for Bybit account "${id}", which is not one of its ` +
        `product categories (spot, linear, inverse).`,
      { providerId: PROVIDER_ID, capability },
    );
  }

  /**
   * The instrument list for one category, cached for the life of the adapter.
   *
   * SPOT IS NOT PAGINATED AND THE OTHER TWO ARE
   * Verified against the live endpoint rather than assumed: `instruments-info?category=spot`
   * ignores `limit` and returns every pair in one 300KB response with no `nextPageCursor`
   * field at all, while `category=linear` honours `limit` and returns a cursor. A loop
   * written for the cursor alone terminates immediately on spot and looks like it worked;
   * a loop that requires a cursor never terminates on spot. Reading the field's presence
   * rather than the category's name handles both, and keeps working if Bybit paginates spot
   * later.
   */
  async #instrumentsFor(category: BybitCategory): Promise<Instrument[]> {
    if (this.#loaded.has(category)) return this.#symbols.instruments(category);

    let cursor: string | undefined;
    for (let page = 0; page < 60; page += 1) {
      const result = await this.#client.request<BybitList<BybitInstrumentRow>>({
        path: "/v5/market/instruments-info",
        publicEndpoint: true,
        query: { category, limit: PAGE_MAX.instruments, cursor },
        capability: "instruments",
      });
      this.#symbols.add(result.list ?? [], category);
      cursor = result.nextPageCursor || undefined;
      if (!cursor) break;
    }
    this.#loaded.add(category);
    return this.#symbols.instruments(category);
  }

  fetchInstruments(account: AccountRef): Promise<Instrument[]> {
    return this.#instrumentsFor(this.#categoryOf(account, "instruments"));
  }

  /* ---------------------------------------------------------------- */
  /* Balances and the account header                                  */
  /* ---------------------------------------------------------------- */

  /**
   * The unified wallet, read once.
   *
   * `coin` is left unset so Bybit returns every asset with a non-zero holding. Naming coins
   * explicitly would mean maintaining a list, and a trader's new position in an asset not on
   * it would be invisible.
   */
  async #wallet(): Promise<BybitWalletRow> {
    const result = await this.#client.request<BybitList<BybitWalletRow>>({
      path: "/v5/account/wallet-balance",
      query: { accountType: ACCOUNT_TYPE },
      capability: "balances",
    });
    const row = (result.list ?? [])[0];
    if (!row) {
      throw dataIntegrityError(
        "Bybit reported no unified wallet for this key. If the account has not been " +
          "upgraded to a Unified Trading Account, balances cannot be read.",
        { providerId: PROVIDER_ID },
      );
    }
    return row;
  }

  async fetchBalances(): Promise<Balance[]> {
    const wallet = await this.#wallet();
    // `toBalance` returns null only for a coin entry with no `coin` field, which should not
    // happen; filtering rather than throwing keeps one malformed asset from losing the rest.
    return (wallet.coin ?? [])
      .map(toBalance)
      .filter((balance): balance is Balance => balance !== null);
  }

  /**
   * Equity, margin and unrealised P&L for the account as a whole.
   *
   * `leverage` is null: Bybit publishes leverage per symbol, not per account, and there is
   * no account-wide figure to report. Computing one from equity and position value would be
   * an invention that changes every time the mark price moves.
   */
  async fetchAccountSnapshot(): Promise<AccountSnapshot> {
    const wallet = await this.#wallet();
    return {
      providerName: descriptor.name,
      currency: SNAPSHOT_CURRENCY,
      balance: num(wallet.totalWalletBalance),
      equity: num(wallet.totalEquity),
      leverage: null,
      marginUsed: num(wallet.totalInitialMargin),
      marginFree: num(wallet.totalAvailableBalance),
      // Bybit's name for it is `totalPerpUPL` — unrealised P&L on perpetuals — which is the
      // only unrealised figure a unified account has, since spot holdings have no mark.
      unrealisedPnl: num(wallet.totalPerpUPL),
      observedAt: this.context.clock.iso(),
      raw: wallet,
    };
  }

  /* ---------------------------------------------------------------- */
  /* Positions and open orders — the present tense                    */
  /* ---------------------------------------------------------------- */

  /**
   * Every page of a cursor-paginated private list, for the endpoints with no time window.
   *
   * Bounded by `maxPages` rather than trusting the cursor to run out, because several V5
   * endpoints return a non-empty `nextPageCursor` on the final page — the contract on
   * `Page.done` warns about exactly this — and an unbounded loop against one of them runs
   * until the Edge Function's wall clock kills it mid-write.
   */
  async #allPages<T>(
    path: string,
    query: Record<string, string | number | undefined>,
    capability: Capability,
    maxPages = 40,
  ): Promise<T[]> {
    const rows: T[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < maxPages; page += 1) {
      const result = await this.#client.request<BybitList<T>>({
        path,
        query: { ...query, cursor },
        capability,
      });
      const batch = result.list ?? [];
      rows.push(...batch);
      cursor = result.nextPageCursor || undefined;
      if (!cursor || batch.length === 0) break;
    }
    return rows;
  }

  /**
   * Open positions for one category.
   *
   * Linear is read once per settle coin because `/v5/position/list` refuses
   * `category=linear` without either `symbol` or `settleCoin` — see `LINEAR_SETTLE_COINS`.
   * Inverse needs no such parameter. Spot never reaches here: the account does not declare
   * the capability.
   */
  async fetchPositions(account: AccountRef): Promise<Position[]> {
    const category = this.#categoryOf(account, "positions");
    if (category === "spot") {
      // Unreachable through the engine, which reads the account's narrowed capabilities.
      // Explicit because an empty array is the right answer and an error would not be.
      return [];
    }
    await this.#instrumentsFor(category);

    const query = { category, limit: PAGE_MAX.positions };
    const rows: BybitPositionRow[] =
      category === "linear"
        ? (
            await Promise.all(
              LINEAR_SETTLE_COINS.map((settleCoin) =>
                this.#allPages<BybitPositionRow>(
                  "/v5/position/list",
                  { ...query, settleCoin },
                  "positions",
                ),
              ),
            )
          ).flat()
        : await this.#allPages<BybitPositionRow>("/v5/position/list", query, "positions");

    return rows
      .map((row) => toPosition(row, category, this.#symbols))
      .filter((position): position is Position => position !== null);
  }

  /**
   * Currently working orders for one category.
   *
   * `openOnly` is left at its default of `0`, which the docs define as "query open status
   * orders (e.g., New, PartiallyFilled) only" — the working set, which is what this method
   * means. Passing `1` would return Bybit's cache of up to 500 recently closed orders,
   * which is `fetchOrders`' job and would arrive here as orders the trader has no way to
   * cancel because they are already gone.
   *
   * Linear again needs a settle coin: `/v5/order/realtime` refuses `category=linear` without
   * `symbol`, `baseCoin` or `settleCoin`.
   */
  async fetchOpenOrders(account: AccountRef): Promise<Order[]> {
    const category = this.#categoryOf(account, "openOrders");
    await this.#instrumentsFor(category);

    const query = { category, limit: PAGE_MAX.orders };
    const rows: BybitOrderRow[] =
      category === "linear"
        ? (
            await Promise.all(
              LINEAR_SETTLE_COINS.map((settleCoin) =>
                this.#allPages<BybitOrderRow>(
                  "/v5/order/realtime",
                  { ...query, settleCoin },
                  "openOrders",
                ),
              ),
            )
          ).flat()
        : await this.#allPages<BybitOrderRow>("/v5/order/realtime", query, "openOrders");

    return rows
      .map((row) => toOrder(row, category, this.#symbols))
      .filter((order): order is Order => order !== null);
  }

  /* ---------------------------------------------------------------- */
  /* History — the seven-day walk                                      */
  /* ---------------------------------------------------------------- */

  /**
   * One step of the composite walk, shared by orders, executions and the ledger.
   *
   * All three endpoints cap a single request at seven days between `startTime` and
   * `endTime` while retaining roughly two years, so a window wider than seven days is
   * read as a series of windows walking *backwards* from `to`. Newest first is the
   * useful order: an interrupted backfill has already stored the rows a trader is most
   * likely to be looking at.
   *
   * Two nested positions therefore have to survive between calls — which window, and
   * where inside it — which is what `encodeCursor` packs.
   */
  async #walkWindow<T>(
    spec: {
      path: string;
      query: Record<string, QueryValue>;
      capability: Capability;
      limit: number;
    },
    window: SyncWindow,
  ): Promise<{ rows: T[]; page: Omit<Page<never>, "items"> }> {
    const fromMs = epochMs(window.from, "start");
    const toMs = epochMs(window.to, "end");
    const state = decodeCursor(window.cursor, toMs);

    // Clamp a resumed cursor to the window we were actually handed. A job restarted with
    // a narrower window must not silently keep reading the older one's range.
    const endMs = Math.min(state.windowEndMs, toMs);
    if (endMs <= fromMs) return { rows: [], page: { done: true } };
    const startMs = Math.max(fromMs, endMs - MAX_WINDOW_MS);

    const result = await this.#client.request<BybitList<T>>({
      path: spec.path,
      query: {
        ...spec.query,
        startTime: startMs,
        endTime: endMs,
        limit: Math.min(window.pageLimit ?? spec.limit, spec.limit),
        cursor: state.pageCursor,
      },
      capability: spec.capability,
    });

    const rows = result.list ?? [];
    const pageCursor = result.nextPageCursor || undefined;

    // Still inside this window: hand back Bybit's cursor with the same boundary.
    if (pageCursor && rows.length > 0) {
      return {
        rows,
        page: { cursor: encodeCursor({ windowEndMs: endMs, pageCursor }), done: false },
      };
    }

    // Window exhausted. The next one ends exactly where this one started rather than a
    // millisecond earlier: the docs do not say whether `endTime` is inclusive, and the two
    // readings differ by one row. An overlap costs an upsert that collapses on the
    // provider's own id; a gap costs the trader a trade that is never stored. Overlap wins.
    if (startMs <= fromMs) return { rows, page: { done: true } };
    return { rows, page: { cursor: encodeCursor({ windowEndMs: startMs }), done: false } };
  }

  /**
   * `GET /v5/order/history` — closed, cancelled and rejected orders.
   *
   * Unlike `/v5/order/realtime` this one asks for nothing beyond `category`, so there is
   * no per-settle-coin fan-out here. Bybit only keeps orders that reached a terminal
   * state; live ones come from `fetchOpenOrders` instead, which is why both capabilities
   * are declared rather than one standing in for the other.
   */
  async fetchOrders(account: AccountRef, window: SyncWindow): Promise<Page<Order>> {
    const category = this.#categoryOf(account, "orders");
    await this.#instrumentsFor(category);

    const { rows, page } = await this.#walkWindow<BybitOrderRow>(
      {
        path: "/v5/order/history",
        query: { category },
        capability: "orders",
        limit: PAGE_MAX.orders,
      },
      window,
    );

    return {
      items: rows
        .map((row) => toOrder(row, category, this.#symbols))
        .filter((order): order is Order => order !== null),
      ...page,
    };
  }

  /**
   * `GET /v5/execution/list` — individual fills.
   *
   * The fee sign is inverted in `toExecution`, not here: Bybit reports `execFee` positive
   * for a charge and negative for a maker rebate, the opposite of the normalised model.
   */
  async fetchExecutions(account: AccountRef, window: SyncWindow): Promise<Page<Execution>> {
    const category = this.#categoryOf(account, "executions");
    await this.#instrumentsFor(category);

    const { rows, page } = await this.#walkWindow<BybitExecutionRow>(
      {
        path: "/v5/execution/list",
        query: { category },
        capability: "executions",
        limit: PAGE_MAX.executions,
      },
      window,
    );

    return {
      items: rows
        .map((row) => toExecution(row, category, this.#symbols))
        .filter((fill): fill is Execution => fill !== null),
      ...page,
    };
  }

  /**
   * `GET /v5/account/transaction-log` — the unified wallet ledger.
   *
   * ON THE `unified` ACCOUNT ONLY
   * The ledger is account-wide, not per category. Reading it once per category would file
   * the same funding payment three times, so it is refused for the category accounts and
   * `capabilities` on those `ProviderAccount`s does not claim `transactions`.
   *
   * `TRADE` ROWS ARE DROPPED
   * They are the ledger counterpart of the fills `/v5/execution/list` already returns —
   * same `tradeId`, same fee, same cash movement. Storing both would double every realised
   * P&L and every fee total the trader sees. `isDoubleCountedType` is the single place that
   * decision lives, and `limitations` says so in words a trader can read.
   */
  async fetchTransactions(account: AccountRef, window: SyncWindow): Promise<Page<Transaction>> {
    if (account.externalId !== UNIFIED) {
      throw badRequest(
        `Bybit's transaction ledger is account-wide and is read on the "${UNIFIED}" account. ` +
          `It was requested for "${account.externalId}", which would triple every row.`,
        { providerId: PROVIDER_ID, capability: "transactions" },
      );
    }

    const { rows, page } = await this.#walkWindow<BybitTransactionRow>(
      {
        path: "/v5/account/transaction-log",
        query: { accountType: ACCOUNT_TYPE },
        capability: "transactions",
        limit: PAGE_MAX.transactions,
      },
      window,
    );

    const kept = rows.filter((row) => !isDoubleCountedType(row.type));

    // A funding or realised-P&L row carries a `symbol`, and turning that into a normalised
    // name needs the instrument table for the category the row names. Only the categories
    // actually present in this page are loaded, so a wallet that never traded inverse never
    // pays for the inverse instrument list.
    const seen = new Set(
      kept
        .map((row) => asCategory(row.category))
        .filter((c): c is BybitCategory => c !== undefined),
    );
    await Promise.all([...seen].map((category) => this.#instrumentsFor(category)));

    return {
      items: kept
        .map((row) => toTransaction(row, this.#symbols))
        .filter((entry): entry is Transaction => entry !== null),
      ...page,
    };
  }
}

/** What the trader sees. Bybit's own words for the three categories. */
const CATEGORY_LABELS: Record<BybitCategory, string> = {
  spot: "Spot",
  linear: "USDT & USDC Derivatives",
  inverse: "Inverse Derivatives",
};

/**
 * Construct an adapter for one connection.
 *
 * Synchronous, offline and credential-blind on purpose. `validateModule` builds one of
 * these at boot with an inert context purely to check that every capability the descriptor
 * claims resolves to a method on the object, so anything asynchronous, anything that
 * touches the network, and anything that reads `context.credentials` here would turn a
 * misconfigured Bybit connection into a failed startup for every provider in the registry.
 * Credentials are read at request time by `BybitClient` via `requireCredential`, which is
 * also the only place that can fail with an `auth` error the engine knows how to report.
 */
export const createBybitAdapter: AdapterFactory = (context: AdapterContext): ProviderAdapter =>
  new BybitAdapter(context);

/**
 * The registry entry. One module for the whole exchange, not one per category.
 *
 * Spot, linear and inverse are `ProviderAccount`s inside a single connection — one API key
 * reads all three — so they are selected by `AccountRef.externalId` inside the adapter
 * rather than by separate descriptors. That is the opposite of MetaTrader, where MT4 and
 * MT5 are genuinely different protocols behind different bridges and register separately.
 */
export const bybitModule: ProviderModule = {
  descriptor,
  create: createBybitAdapter,
};
