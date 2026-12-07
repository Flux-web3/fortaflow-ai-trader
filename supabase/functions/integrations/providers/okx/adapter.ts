/**
 * The OKX V5 adapter.
 *
 * READ-ONLY, STRUCTURALLY
 * Every path this adapter can reach is a GET listed in `ENDPOINTS` in `endpoints.ts`. There is
 * no order placement, amendment, cancellation, transfer or withdrawal path anywhere in this
 * directory — not even an unused one — and the descriptor requests OKX's `read_only`
 * permission and nothing else. A key that also carries trade or withdrawal rights still
 * works; `verify()` reports them as warnings, so an over-permissioned key can be refused by
 * the caller *before* it is ever stored, which is the only point at which refusing it is
 * cheap.
 *
 * ONE KEY, ONE ACCOUNT
 * OKX is not Binance and not Coinbase: there is no wallet fan-out and no portfolio list. A
 * key belongs to one `uid`, the Unified Trading Account holds spot, margin, swaps and futures
 * together under it, and `listAccounts()` therefore returns exactly one row. See
 * `map/accounts.ts`, which explains why modelling the funding wallet as a second account was
 * rejected.
 *
 * THE THING THAT SHAPES EVERY PAGINATED METHOD HERE
 * `instType` is a **required** parameter on `/trade/orders-history-archive` and
 * `/trade/fills-history`. There is no "all types" value, so a full read is four walks — SPOT,
 * MARGIN, SWAP, FUTURES — and the engine's single loop only gets one cursor. So the cursor is
 * a small encoded object carrying which instrument type the walk is part-way through and
 * where in it. `SyncWindow.cursor` is documented as opaque to everything except the adapter
 * that produced it, which is what makes that legal, and `historyCursor()` below is the only
 * thing that reads it.
 *
 * WHAT THE SYMBOL TABLE IS FOR
 * A fill from two months ago can name an instrument OKX has since delisted — every dated
 * future does this the day it settles — so the instrument list is fetched once per adapter and
 * cached. When it cannot be fetched the table is left empty rather than the read being failed:
 * `OkxSymbolTable.parse` falls back to parsing the shape of the `instId`, which is worse than
 * metadata and far better than a history with no symbols in it.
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
import type { ProviderDescriptor } from "../../core/capabilities.ts";
import { environmentOf, requireCredential } from "../../core/adapter.ts";
import { IntegrationError, dataIntegrityError } from "../../core/errors.ts";
import {
  API_KEY_CREDENTIAL,
  API_SECRET_CREDENTIAL,
  OKX_DESCRIPTOR,
  PASSPHRASE_CREDENTIAL,
} from "./descriptor.ts";
import type { AssetQuery } from "./client.ts";
import { OkxClient, epochMs, pageLimit } from "./client.ts";
import { MAX_TIMESTAMP_DRIFT_MS } from "./sign.ts";
import type { OkxInstType } from "./symbols.ts";
import { OkxSymbolTable, SUPPORTED_INST_TYPES } from "./symbols.ts";
import type { OkxAccountConfig } from "./payloads.ts";
import {
  TRADE_PERMISSION,
  WITHDRAW_PERMISSION,
  isSubAccount,
  toKeyPermissions,
  toProviderAccounts,
} from "./map/accounts.ts";
import { toAccountSnapshot, toBalances } from "./map/balances.ts";
import { toPositions } from "./map/positions.ts";
import { toOrders } from "./map/orders.ts";
import { toExecutions } from "./map/fills.ts";
import { toTransactions } from "./map/ledger.ts";
import { toDeposits, toWithdrawals } from "./map/transfers.ts";
import { toInstruments } from "./map/instruments.ts";

/* ------------------------------------------------------------------ */
/* Cursors                                                             */
/* ------------------------------------------------------------------ */

/** Where a history walk is: which instrument type, and the id to read earlier than. */
interface HistoryCursor {
  instType: OkxInstType;
  after?: string;
}

/** The stages `fetchTransactions` walks, in order. */
type LedgerStage = "bills" | "deposits" | "withdrawals";

/** Where a transaction walk is: which source, and its own boundary within it. */
interface LedgerCursor {
  stage: LedgerStage;
  after?: string;
}

const FIRST_INST_TYPE: OkxInstType = SUPPORTED_INST_TYPES[0] ?? "SPOT";
const LEDGER_STAGES: readonly LedgerStage[] = ["bills", "deposits", "withdrawals"];

/**
 * Decode a cursor, or start from the beginning.
 *
 * Defensive on purpose. The cursor is persisted on a job row and round-trips through the
 * database, so a value written by an older build of this adapter can arrive here. Falling back
 * to the start of the walk re-reads rows that are already stored — which is free, because the
 * upsert key makes a re-read idempotent — whereas throwing would strand a connection that
 * cannot be repaired without editing the database by hand.
 */
function historyCursor(raw: string | undefined): HistoryCursor {
  if (!raw) return { instType: FIRST_INST_TYPE };
  try {
    const parsed = JSON.parse(raw) as Partial<HistoryCursor>;
    const instType = SUPPORTED_INST_TYPES.find((type) => type === parsed.instType);
    if (!instType) return { instType: FIRST_INST_TYPE };
    return typeof parsed.after === "string" && parsed.after
      ? { instType, after: parsed.after }
      : { instType };
  } catch {
    return { instType: FIRST_INST_TYPE };
  }
}

function ledgerCursor(raw: string | undefined): LedgerCursor {
  if (!raw) return { stage: "bills" };
  try {
    const parsed = JSON.parse(raw) as Partial<LedgerCursor>;
    const stage = LEDGER_STAGES.find((candidate) => candidate === parsed.stage) ?? "bills";
    return typeof parsed.after === "string" && parsed.after
      ? { stage, after: parsed.after }
      : { stage };
  } catch {
    return { stage: "bills" };
  }
}

/** The next instrument type to walk, or undefined when the last one is finished. */
const nextInstType = (current: OkxInstType): OkxInstType | undefined =>
  SUPPORTED_INST_TYPES[SUPPORTED_INST_TYPES.indexOf(current) + 1];

/** The next stage to walk, or undefined when the ledger is finished. */
const nextStage = (current: LedgerStage): LedgerStage | undefined =>
  LEDGER_STAGES[LEDGER_STAGES.indexOf(current) + 1];

const encode = (cursor: HistoryCursor | LedgerCursor): string => JSON.stringify(cursor);

/**
 * A page, with `done` decided from a short page rather than from an absent cursor.
 *
 * OKX never says "this was the last page". Its `after` parameter is a boundary the caller
 * moves, so there is no `has_next` and no terminal token — the only signal is a page holding
 * fewer rows than were asked for. Treating a present cursor as "more to come" would turn a
 * finished backfill into a loop that re-asks for the same empty page until the function's wall
 * clock kills it.
 */
const page = <T>(items: T[], cursor: string | undefined): Page<T> =>
  cursor ? { items, cursor, done: false } : { items, done: true };

/* ------------------------------------------------------------------ */
/* The adapter                                                         */
/* ------------------------------------------------------------------ */

export class OkxAdapter implements ProviderAdapter {
  readonly descriptor: ProviderDescriptor = OKX_DESCRIPTOR;

  readonly #client: OkxClient;
  /** The instrument table, imported once. The promise is cached, not the resolved value. */
  #symbols: Promise<OkxSymbolTable> | undefined;

  constructor(private readonly context: AdapterContext) {
    this.#client = new OkxClient(context);
  }

  /**
   * Check the credential and report what it can see.
   *
   * Ordered deliberately.
   *
   * The three credentials are required *before* any request, because a request that cannot be
   * signed is not worth sending and "missing passphrase" is a far better message than the
   * `50105` OKX would answer with.
   *
   * `/public/time` runs first and unsigned. If it fails, the problem is the network or OKX,
   * and saying so beats blaming the trader's key. Its answer also sets the clock offset every
   * later signature carries — OKX rejects a timestamp more than 30 seconds out, and diagnosing
   * that as "signature invalid" sends whoever is debugging it to the signing code instead of
   * to the clock.
   *
   * `/account/config` is then the first signed call, so the first thing that can reject a bad
   * key, and it is the cheapest one available. Its single row is also the account identity
   * *and* the permission set, so there is no second request for either.
   *
   * WHY THE PERMISSION WARNINGS MATTER HERE AND NOT LATER. This is the last moment before the
   * credential is stored. A key that can trade or withdraw is a risk the trader took for no
   * benefit — FortaFlow never uses either right — and the caller can refuse it now, before it
   * is encrypted into a row that will outlive this conversation.
   */
  async verify(): Promise<VerifyResult> {
    requireCredential(this.context, API_KEY_CREDENTIAL);
    requireCredential(this.context, API_SECRET_CREDENTIAL);
    // Named so the error says "passphrase" rather than "signature invalid". This is the field
    // an OKX newcomer does not expect to exist.
    requireCredential(this.context, PASSPHRASE_CREDENTIAL);

    const warnings: string[] = [];
    let skewMs: number | null = null;
    try {
      skewMs = await this.#calibrate();
    } catch (error) {
      // Non-fatal: the clock check is a diagnostic, not a gate. A failure to measure it is not
      // worth failing a verify over, but an unmeasured clock is worth saying out loud.
      warnings.push(`OKX's server time could not be read: ${describe(error)}`);
    }
    if (skewMs !== null && Math.abs(skewMs) > MAX_TIMESTAMP_DRIFT_MS) {
      warnings.push(
        `This server's clock is ${Math.round(Math.abs(skewMs) / 1000)} seconds away from ` +
          "OKX's, which is outside the 30 seconds OKX accepts. Requests are corrected for the " +
          "difference, but if it grows the connection will start failing for a reason that has " +
          "nothing to do with your key.",
      );
    }

    const config = await this.#accountConfig();
    const permissions = toKeyPermissions(config);
    warnings.push(...permissionWarnings(permissions));

    if (isSubAccount(config)) {
      warnings.push(
        "This key belongs to an OKX sub-account. Trades, balances and positions sync " +
          "normally, but OKX does not always let a sub-account key read the funding wallet, " +
          "so deposits and withdrawals may be missing from the ledger.",
      );
    }
    if (config.ip !== undefined && config.ip !== "") {
      warnings.push(
        "This key has an IP allowlist set at OKX. FortaFlow's servers are not on it, so " +
          "requests will be refused — create the key without an IP restriction. A read-only " +
          "key cannot move funds even if it is exposed.",
      );
    }

    const accounts = toProviderAccounts(config, environmentOf(this.context));
    if (accounts.length === 0) {
      warnings.push(
        "The key was accepted but OKX did not return an account id for it, so there is " +
          "nothing to sync yet. This is unusual and worth retrying before changing the key.",
      );
    }

    return {
      ok: true,
      accounts,
      warnings,
      permissions,
      providerName: "OKX",
      serverTimeSkewMs: skewMs,
    };
  }

  /** The one account behind this credential. See `map/accounts.ts`. */
  async listAccounts(): Promise<ProviderAccount[]> {
    const config = await this.#accountConfig();
    return toProviderAccounts(config, environmentOf(this.context));
  }

  /** OKX's clock in epoch milliseconds, from the unauthenticated endpoint. */
  async serverTime(): Promise<number> {
    const ts = await this.#client.serverTime();
    const parsed = Number(ts);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      throw dataIntegrityError("OKX's /public/time response carried no readable timestamp.", {
        providerId: "okx",
        capability: "serverTime",
      });
    }
    return parsed;
  }

  /**
   * What the key may do, from OKX's own `perm` field.
   *
   * There is no dedicated introspection endpoint on V5 — the permission string arrives on
   * `/account/config` alongside the account identity, which is why one request serves both.
   */
  async fetchPermissions(): Promise<KeyPermissions> {
    return toKeyPermissions(await this.#accountConfig());
  }

  /**
   * Every tradable market, across the four instrument types this adapter represents.
   *
   * Four requests rather than one because `instType` is required and has no "all" value. Read
   * unsigned, so an instrument cache is warmable before a key has been entered at all.
   */
  async fetchInstruments(_account: AccountRef): Promise<Instrument[]> {
    const instruments: Instrument[] = [];
    for (const instType of SUPPORTED_INST_TYPES) {
      instruments.push(...toInstruments(await this.#client.instruments(instType)));
    }
    return instruments;
  }

  /** Per-currency balances for the unified account. */
  async fetchBalances(_account: AccountRef): Promise<Balance[]> {
    const row = await this.#client.balance();
    return toBalances(row?.details);
  }

  /**
   * The account header.
   *
   * `observedAt` comes from the injected clock rather than from OKX's `uTime`, because the
   * figure records when *we* looked; `uTime` is when OKX last recalculated the account, which
   * on a quiet account is hours earlier and would make a fresh reading look stale.
   */
  async fetchAccountSnapshot(_account: AccountRef): Promise<AccountSnapshot> {
    const row = await this.#client.balance();
    return toAccountSnapshot(row, this.context.clock.iso());
  }

  /** Open positions. Spot holdings are balances, not positions. */
  async fetchPositions(_account: AccountRef): Promise<Position[]> {
    const rows = await this.#client.positions();
    return toPositions(rows, await this.#symbolTable());
  }

  /**
   * Currently working orders.
   *
   * Not windowed: an open order may have been placed long before any sync window starts, and
   * filtering the working set by date would hide the trader's oldest resting limit orders —
   * exactly the ones they have forgotten about and most need to see.
   *
   * Drained here rather than paged, because the working set is small and bounded by how many
   * orders one account can have live at once. `MAX_PAGES` bounds it anyway, since "small" is
   * an assumption about someone else's account.
   */
  async fetchOpenOrders(_account: AccountRef): Promise<Order[]> {
    const symbols = await this.#symbolTable();
    const now = this.context.clock.iso();
    const orders: Order[] = [];
    let after: string | undefined;

    for (let attempt = 0; attempt < MAX_PAGES; attempt += 1) {
      const rows = await this.#client.openOrders(after ? { after } : {});
      orders.push(...toOrders(rows, symbols, now));
      const last = rows[rows.length - 1];
      if (rows.length < pageLimit(undefined) || !last?.ordId) break;
      after = last.ordId;
    }
    return orders;
  }

  /**
   * Order history over a window, one page per call.
   *
   * One page, not the whole window: the sync engine owns the loop, persists between pages and
   * survives a function timeout mid-backfill. Draining it here would put a trader's three
   * months of history behind a single request that cannot be resumed.
   */
  async fetchOrders(_account: AccountRef, window: SyncWindow): Promise<Page<Order>> {
    const cursor = historyCursor(window.cursor);
    const limit = pageLimit(window.pageLimit);
    const rows = await this.#client.ordersHistory({
      instType: cursor.instType,
      ...bounds(window),
      ...(cursor.after ? { after: cursor.after } : {}),
      limit,
    });

    const symbols = await this.#symbolTable();
    const items = toOrders(rows, symbols, this.context.clock.iso());
    return page(items, advance(cursor, rows.length, limit, rows[rows.length - 1]?.ordId));
  }

  /**
   * Fills over a window, one page per call.
   *
   * The method that matters most: an execution is what every FortaFlow figure is computed
   * from. `map/fills.ts` documents the two ways this can silently lie — the fee sign, which
   * OKX already applies, and `billId` versus `tradeId` as the row's key.
   */
  async fetchExecutions(_account: AccountRef, window: SyncWindow): Promise<Page<Execution>> {
    const cursor = historyCursor(window.cursor);
    const limit = pageLimit(window.pageLimit);
    const rows = await this.#client.fills({
      instType: cursor.instType,
      ...bounds(window),
      ...(cursor.after ? { after: cursor.after } : {}),
      limit,
    });

    const symbols = await this.#symbolTable();
    const items = toExecutions(rows, symbols, this.context.clock.iso());
    return page(items, advance(cursor, rows.length, limit, rows[rows.length - 1]?.billId));
  }

  /**
   * Everything that moved money and was not a fill, one page per call.
   *
   * THREE ENDPOINTS BEHIND ONE METHOD, WALKED AS A STATE MACHINE.
   * The trading account's ledger (`bills-archive`) holds funding, interest and internal
   * transfers. Deposits and withdrawals happen on OKX's *funding* wallet and are absent from
   * that ledger entirely, so they come from two further endpoints. The engine gets one cursor,
   * so the cursor names which of the three this walk is on: bills, then deposits, then
   * withdrawals, then done. Each stage pages within itself and hands over when it runs short.
   *
   * THE TWO ENDPOINTS PAGINATE ON DIFFERENT THINGS. `bills-archive` walks `billId` and takes
   * the window as `begin`/`end`. The asset endpoints take `after`/`before` as *timestamps* —
   * the same parameter names meaning something else — so their boundary starts at the top of
   * the window and walks down. Passing a `depId` where a millisecond timestamp is expected
   * returns the whole history on every page, which reads as a pagination bug and is not.
   *
   * WHY A PERMISSION FAILURE ADVANCES INSTEAD OF FAILING. A sub-account key is frequently not
   * permitted to read the funding wallet — OKX answers `59500`, which `errors.ts` maps to a
   * `permission` error. Failing the whole transaction sync for it would lose the funding
   * payments and interest that *did* read successfully from the ledger. So the stage is skipped
   * with a warning in the log, the descriptor's `limitations` says this can happen, and the
   * rows that are readable are kept.
   */
  async fetchTransactions(_account: AccountRef, window: SyncWindow): Promise<Page<Transaction>> {
    const cursor = ledgerCursor(window.cursor);
    const limit = pageLimit(window.pageLimit);

    if (cursor.stage === "bills") {
      const rows = await this.#client.bills({
        ...bounds(window),
        ...(cursor.after ? { after: cursor.after } : {}),
        limit,
      });
      const items = toTransactions(rows, await this.#symbolTable(), this.context.clock.iso());
      return page(items, step(cursor, rows.length, limit, rows[rows.length - 1]?.billId));
    }

    // Both asset endpoints share a shape: bounded below by the window's start, walking down
    // from either the window's end or wherever the last page stopped. Both bounds are
    // timestamps here — see `deposits()` in `client.ts` — and both are spelled out as locals
    // rather than inlined, because `before` meaning "the older bound" and `after` meaning "the
    // newer one" is the reverse of how the names read.
    const olderBound = epochMs(window.from);
    const newerBound = cursor.after ?? epochMs(window.to);
    const query: AssetQuery = {
      ...(olderBound ? { before: olderBound } : {}),
      ...(newerBound ? { after: newerBound } : {}),
      limit,
    };
    const now = this.context.clock.iso();

    try {
      if (cursor.stage === "deposits") {
        const rows = await this.#client.deposits(query);
        return page(
          toDeposits(rows, now),
          step(cursor, rows.length, limit, rows[rows.length - 1]?.ts),
        );
      }
      const rows = await this.#client.withdrawals(query);
      return page(
        toWithdrawals(rows, now),
        step(cursor, rows.length, limit, rows[rows.length - 1]?.ts),
      );
    } catch (error) {
      if (error instanceof IntegrationError && error.kind === "permission") {
        this.context.log.warn("okx funding-wallet history is not readable with this key", {
          stage: cursor.stage,
          providerCode: error.providerCode,
        });
        const stage = nextStage(cursor.stage);
        return page<Transaction>([], stage ? encode({ stage }) : undefined);
      }
      throw error;
    }
  }

  /* ---------------------------------------------------------------- */
  /* Internals                                                        */
  /* ---------------------------------------------------------------- */

  /**
   * `/account/config`, or an error saying the account could not be identified.
   *
   * Not cached. It is read by `verify()`, `listAccounts()` and `fetchPermissions()`, and each
   * of those wants the *current* answer — a trader who changes their account level or their
   * key's permissions expects the next sync to notice.
   */
  async #accountConfig(): Promise<OkxAccountConfig> {
    const config = await this.#client.accountConfig();
    if (!config) {
      throw dataIntegrityError(
        "OKX accepted the credential but returned no account configuration, so the account " +
          "could not be identified.",
        { providerId: "okx", capability: "permissionIntrospection" },
      );
    }
    return config;
  }

  /**
   * The instrument table, imported once per adapter.
   *
   * The promise is cached rather than the resolved table, so two concurrent reads import once
   * instead of racing. A failure resolves to an *empty* table rather than rejecting: an empty
   * table still parses an `instId` by its shape, which is how a fill naming a delisted or
   * expired contract keeps its base, quote and kind. Failing the read instead would lose a
   * page of executions to a metadata request that is only ever an improvement on the fallback.
   */
  #symbolTable(): Promise<OkxSymbolTable> {
    if (!this.#symbols) {
      this.#symbols = this.#loadSymbols();
    }
    return this.#symbols;
  }

  async #loadSymbols(): Promise<OkxSymbolTable> {
    const table = new OkxSymbolTable();
    for (const instType of SUPPORTED_INST_TYPES) {
      try {
        table.add(await this.#client.instruments(instType));
      } catch (error) {
        this.context.log.debug("okx instrument list unavailable, falling back to instId shape", {
          instType,
          reason: describe(error),
        });
      }
    }
    return table;
  }

  /**
   * Measure the clock difference and correct every later signature by it.
   *
   * Returns our clock minus OKX's, in milliseconds, which is the sign `VerifyResult` specifies.
   * The local reading is taken *before* the request so the round trip is not attributed to
   * drift. The offset handed to the client is the negation — `sign.ts` wants the value to add
   * to our clock to reach OKX's.
   */
  async #calibrate(): Promise<number> {
    const before = this.context.clock.now();
    const remote = await this.serverTime();
    this.#client.useTimeOffset(remote - before);
    return before - remote;
  }
}

/** How many pages one drained read walks. See `MAX_PAGES_PER_CALL` in `client.ts`. */
const MAX_PAGES = 10;

/** The window as OKX's `begin`/`end`, omitted when unparseable. */
function bounds(window: SyncWindow): { begin?: string; end?: string } {
  const begin = epochMs(window.from);
  const end = epochMs(window.to);
  return { ...(begin ? { begin } : {}), ...(end ? { end } : {}) };
}

/**
 * The next cursor for a history walk, or undefined when every instrument type is finished.
 *
 * A full page means there is more of this instrument type to read, so the boundary moves to the
 * last row's id. A short page — including an empty one — means this type is exhausted, so the
 * walk moves to the next type and starts it from the top. When there is no next type the walk
 * is over, and returning undefined is what sets `done` on the page.
 *
 * A full page with no usable id on its last row would otherwise loop forever re-reading the
 * same page, so that case advances the instrument type as well. It should not happen — every
 * order has an `ordId` and every fill a `billId` — but "should not happen" is not a termination
 * condition.
 */
function advance(
  cursor: HistoryCursor,
  received: number,
  limit: number,
  lastId: string | undefined,
): string | undefined {
  if (received >= limit && lastId) {
    return encode({ instType: cursor.instType, after: lastId });
  }
  const instType = nextInstType(cursor.instType);
  return instType ? encode({ instType }) : undefined;
}

/** The same decision for the three-stage transaction walk. */
function step(
  cursor: LedgerCursor,
  received: number,
  limit: number,
  lastBoundary: string | undefined,
): string | undefined {
  if (received >= limit && lastBoundary) {
    return encode({ stage: cursor.stage, after: lastBoundary });
  }
  const stage = nextStage(cursor.stage);
  return stage ? encode({ stage }) : undefined;
}

/**
 * The sentences `verify()` says about an over-permissioned key.
 *
 * Separate from `verify()` so the wording is testable without a network, and so that the two
 * cases stay distinct: trading rights are a risk worth a warning, withdrawal rights are a risk
 * a caller should be able to refuse outright. `core/types.ts` keeps `warnings` separate from
 * failure precisely so the caller makes that decision rather than this file.
 */
export function permissionWarnings(permissions: KeyPermissions): string[] {
  const warnings: string[] = [];
  if (permissions.trade === true) {
    warnings.push(
      `This API key carries OKX's ${TRADE_PERMISSION} permission, so it can place and cancel ` +
        "orders. FortaFlow only ever reads — a key created with Read alone would give you the " +
        "same dashboard and could not touch your positions if it were ever exposed.",
    );
  }
  if (permissions.withdraw === true) {
    warnings.push(
      `This API key carries OKX's ${WITHDRAW_PERMISSION} permission, so it can move funds off ` +
        "the exchange. FortaFlow never withdraws anything and never will. Delete this key at " +
        "OKX and create one with Read permission only before connecting.",
    );
  }
  if (!permissions.introspected) {
    warnings.push(
      "OKX did not report what this key is permitted to do, so we cannot confirm it is " +
        "read-only. Check at OKX that it was created with the Read permission alone.",
    );
  }
  return warnings;
}

/** An error's message, for a log line. Never a credential — see `client.ts`. */
function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The factory the registry calls.
 *
 * Synchronous, does no I/O and does not check the credentials: `validateModule()` constructs one
 * with an inert context at boot to check the descriptor's claims against the methods that exist,
 * and a factory that reached for a key or a socket would fail that check. Credentials are read
 * in `verify()` and per request in `client.ts`.
 */
export const createOkxAdapter = (context: AdapterContext): ProviderAdapter =>
  new OkxAdapter(context);

/**
 * The registry entry.
 *
 * One entry covers the whole exchange. Spot, margin, swaps and futures are instrument types
 * inside one unified account on one V5 API, not separate provider ids and not separate accounts.
 */
export const okxModule: ProviderModule = {
  descriptor: OKX_DESCRIPTOR,
  create: createOkxAdapter,
};
