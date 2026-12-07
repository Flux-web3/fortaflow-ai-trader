/**
 * The paging loop, asserted against an in-memory store and a hand-built provider.
 *
 * WHY THIS SUITE IS SHAPED THE WAY IT IS
 * `engine.ts` is the only place a trader's history is written, and its failure modes are
 * all silent. Nothing here throws when it goes wrong: a duplicated fill doubles a P&L
 * that still renders, a cursor written before its rows skips a day of trades that no
 * later run will ever look for again, a position that stopped being reported stays on
 * the dashboard as an open trade the trader does not have. None of those are visible in
 * a log or a status code, so they have to be visible here.
 *
 * So the assertions below are about the four rules the module exists to keep — write
 * before cursor, upsert on a conflict key, prune only current state, contain a
 * capability's failure — plus the three ways a run is allowed to stop early without
 * being a failure: the deadline, the abort, and an adapter that cannot say where the
 * next page is.
 *
 * Everything is injected. The store is `tests/support/repo.ts`, the clock is the shared
 * fake, and the provider is an object literal carrying only the `fetch*` methods the
 * case needs — attached conditionally, because `canServe` asks both whether the
 * descriptor declares a capability and whether the method is really there, and a fixture
 * that always attached them could only ever exercise the first. Nothing sleeps and
 * nothing reaches the network.
 */

import { describe, expect, test } from "bun:test";

import { fakeClock } from "../support/clock.ts";
import { inMemoryRepo, type InMemoryRepo, type Row } from "../support/repo.ts";
import type {
  AccountRef,
  ProviderAdapter,
} from "../../supabase/functions/integrations/core/adapter.ts";
import type { Capability } from "../../supabase/functions/integrations/core/capabilities.ts";
import {
  authError,
  networkError,
  permissionError,
} from "../../supabase/functions/integrations/core/errors.ts";
import type {
  Balance,
  Execution,
  Order,
  Page,
  Position,
  SyncWindow,
  Transaction,
} from "../../supabase/functions/integrations/core/types.ts";
import type { Repo, ScopedRepo } from "../../supabase/functions/integrations/repo/port.ts";
import { CURSOR_COLUMNS, TABLES } from "../../supabase/functions/integrations/repo/tables.ts";
import { DAY_MS, RESYNC_OVERLAP_DAYS } from "../../supabase/functions/integrations/sync/cursor.ts";
import {
  createEngine,
  type SyncRequest,
} from "../../supabase/functions/integrations/sync/engine.ts";

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const CONNECTION = "aaaaaaaa-0000-4000-8000-000000000001";
const ACCOUNT = "acct-1";
/** Shorter than `FIRST_SYNC_DAYS`, so a window proves the horizon won rather than tying. */
const HORIZON_DAYS = 365;

/**
 * The double, checked against the port it stands in for. An identity with a declared
 * type rather than a cast: if `InMemoryRepo` ever stops implementing `Repo`, this is a
 * type error under `check:tests` instead of a silent mismatch.
 */
const asRepo = (repo: Repo): Repo => repo;

/**
 * Every entity capability, so a fixture is limited by which methods it attaches rather
 * than by what it declared. Tests that care about the descriptor narrow this.
 */
const ALL: Capability[] = [
  "spot",
  "futures",
  "orders",
  "openOrders",
  "executions",
  "positions",
  "balances",
  "transactions",
  "deposits",
  "withdrawals",
  "fundingPayments",
  "instruments",
  "historicalBackfill",
  "incrementalSync",
];

/** The methods the engine is allowed to reach. Anything else is not a read. */
type FetchName =
  | "fetchInstruments"
  | "fetchBalances"
  | "fetchPositions"
  | "fetchOpenOrders"
  | "fetchExecutions"
  | "fetchOrders"
  | "fetchTransactions";

type Handler = (window: SyncWindow | undefined) => Promise<unknown>;

interface Fake {
  adapter: ProviderAdapter;
  /**
   * The window each method was handed, per method, in call order — undefined for a
   * current-state read, which is given none.
   *
   * The window is the whole assertion surface for the two rules that are invisible from
   * the outside: which period a run asks for, and whether it replayed a stored cursor.
   */
  calls: Map<FetchName, Array<SyncWindow | undefined>>;
}

function fakeAdapter(
  handlers: Partial<Record<FetchName, Handler>>,
  options: { capabilities?: Capability[]; horizonDays?: number } = {},
): Fake {
  const calls = new Map<FetchName, Array<SyncWindow | undefined>>();
  const partial: Record<string, unknown> = {
    descriptor: {
      id: "testex",
      name: "TestEx",
      kind: "exchange",
      capabilities: options.capabilities ?? ALL,
      auth: { kind: "hmac", serverSecrets: [], createKeyUrl: "", requiredScopes: [] },
      authFields: [],
      rateLimit: { requestsPerSecond: 10, burst: 20, weighted: false },
      pagination: "cursor",
      historyHorizonDays: options.horizonDays ?? HORIZON_DAYS,
      readOnly: true,
      limitations: [],
    },
    // A sync neither verifies a credential nor enumerates accounts: the composition root
    // did both before handing the engine a lease. Reaching either from here is a bug.
    verify: () => Promise.reject(new Error("verify() is not part of a sync")),
    listAccounts: () => Promise.reject(new Error("listAccounts() is not part of a sync")),
  };

  for (const [name, handler] of Object.entries(handlers) as Array<[FetchName, Handler]>) {
    calls.set(name, []);
    partial[name] = (_account: AccountRef, window?: SyncWindow) => {
      calls.get(name)?.push(window);
      return handler(window);
    };
  }
  return { adapter: partial as unknown as ProviderAdapter, calls };
}

const callsTo = (fake: Fake, name: FetchName): Array<SyncWindow | undefined> =>
  fake.calls.get(name) ?? [];

const hits = (fake: Fake, name: FetchName): number => callsTo(fake, name).length;

/**
 * A page server that answers by cursor rather than by call count.
 *
 * By cursor because that is what makes a *second* run of the same fixture serve the same
 * data again, which is the only honest way to assert idempotence: a server that walked an
 * internal counter would hand run two a different page set and the test would prove
 * nothing about conflict keys.
 */
function pagesByCursor<T>(
  pages: Array<Page<T>>,
): (window: SyncWindow | undefined) => Promise<Page<T>> {
  const tokenOf = (index: number): string => `p${String(index + 1)}`;
  return (window) => {
    const token = window?.cursor;
    const index = token === undefined ? 0 : Number(token.slice(1));
    const page = pages[index];
    if (page === undefined) return Promise.resolve({ items: [], done: true });
    const cursor = page.cursor ?? (page.done ? undefined : tokenOf(index));
    return Promise.resolve({
      items: page.items,
      done: page.done,
      ...(cursor === undefined ? {} : { cursor }),
    });
  };
}

const ACCOUNT_REF: AccountRef = { externalId: "ext-acct-1", segment: "futures" };

/**
 * The engine under test, with a store and a clock a test can then assert against.
 *
 * `open` just hands back the lease: obtaining an adapter means the registry, the
 * credential store and a decryption key, none of which this directory may import, and
 * the point of the port is that a test does not need any of them.
 */
function engineFor(
  fake: Fake,
  options: {
    store?: InMemoryRepo;
    clock?: ReturnType<typeof fakeClock>;
    maxPages?: number;
    /** A wrapper around the store, for the tests that make a write fail. */
    repo?: Repo;
  } = {},
) {
  const store = options.store ?? inMemoryRepo();
  const clock = options.clock ?? fakeClock();
  const run = createEngine({
    repo: asRepo(options.repo ?? store),
    open: () => Promise.resolve({ adapter: fake.adapter, account: ACCOUNT_REF }),
    clock,
    ...(options.maxPages === undefined ? {} : { maxPages: options.maxPages }),
  });
  return { store, clock, run };
}

/**
 * The account row.
 *
 * Seeded in every fixture because `last_synced_at` and `last_error` are written with an
 * `update`, which matches nothing and reports success when the row is absent — so a
 * suite that forgot the row would assert the timestamps against thin air.
 */
function seedAccount(store: InMemoryRepo, userId = OWNER, accountId = ACCOUNT): void {
  store.seed(TABLES.accounts, [
    {
      id: accountId,
      user_id: userId,
      connection_id: CONNECTION,
      external_id: `ext-${accountId}`,
      last_error: "a failure from a previous run",
      last_synced_at: null,
    },
  ]);
}

const requestFor = (over: Partial<SyncRequest> = {}): SyncRequest => ({
  userId: OWNER,
  connectionId: CONNECTION,
  accountId: ACCOUNT,
  mode: "incremental",
  scope: ALL,
  ...over,
});

const cursorRows = (store: InMemoryRepo): Row[] => store.rows(TABLES.cursors);

const cursorFor = (store: InMemoryRepo, capability: string): Row | undefined =>
  cursorRows(store).find((row) => row[CURSOR_COLUMNS.capability] === capability);

/* -- what the provider returns ------------------------------------- */

const AT = "2026-01-04T12:00:00.000Z";

/** One fill. `externalId` is the whole of the idempotency argument, so tests vary it. */
const fill = (externalId: string, over: Partial<Execution> = {}): Execution => ({
  externalId,
  orderExternalId: "o-1",
  positionExternalId: null,
  providerSymbol: "BTCUSDT",
  symbol: "BTC/USDT",
  instrumentKind: "spot",
  side: "buy",
  quantity: 0.5,
  price: 60_000,
  quoteQuantity: null,
  fee: 0.1,
  feeCurrency: "USDT",
  liquidity: "taker",
  realisedPnl: null,
  executedAt: AT,
  raw: null,
  ...over,
});

/**
 * One open position, with no provider id — which is the normal case and the reason the
 * prune key is the symbol and the side.
 */
const openPosition = (side: "long" | "short", over: Partial<Position> = {}): Position => ({
  externalId: null,
  providerSymbol: "BTCUSDT",
  symbol: "BTC/USDT",
  instrumentKind: "future",
  side,
  quantity: 1.25,
  entryPrice: 59_000,
  markPrice: 60_000,
  liquidationPrice: null,
  unrealisedPnl: null,
  realisedPnl: null,
  leverage: 5,
  marginMode: "cross",
  margin: null,
  openedAt: AT,
  updatedAt: AT,
  raw: null,
  ...over,
});

const wallet = (asset: string, total = 1): Balance => ({
  asset,
  free: total,
  locked: 0,
  total,
  raw: null,
});

const workingOrder = (externalId: string, over: Partial<Order> = {}): Order => ({
  externalId,
  clientOrderId: null,
  providerSymbol: "BTCUSDT",
  symbol: "BTC/USDT",
  instrumentKind: "spot",
  side: "buy",
  type: "limit",
  status: "open",
  quantity: 1,
  filledQuantity: 0,
  price: 55_000,
  averagePrice: null,
  stopPrice: null,
  timeInForce: "GTC",
  reduceOnly: null,
  postOnly: null,
  positionSide: null,
  placedAt: AT,
  updatedAt: null,
  raw: null,
  ...over,
});

const deposit = (externalId: string): Transaction => ({
  kind: "deposit",
  externalId,
  amount: 500,
  asset: "USDT",
  occurredAt: AT,
  status: "completed",
  description: "",
  network: null,
  txId: null,
  raw: null,
});

/* ------------------------------------------------------------------ */
/* Idempotence                                                         */
/* ------------------------------------------------------------------ */

describe("running the same sync twice", () => {
  /**
   * The requirement in one assertion, and the one this whole file exists for.
   *
   * Every window the engine plans deliberately re-reads days it has already pulled — the
   * three-day overlap in `planWindow`, because providers book commission and swap late —
   * so a conflict is the *normal* case rather than an error. A table written with an
   * `insert`, or with a conflict key that does not match the unique index in the
   * migration, does not fail on the second run: it doubles the trader's history, their
   * P&L, their win rate and their fees, with no error anywhere and nothing in a log.
   */
  test("does not duplicate a single row", async () => {
    const fake = fakeAdapter({
      fetchExecutions: pagesByCursor([
        { items: [fill("f-1"), fill("f-2")], done: false },
        { items: [fill("f-3")], done: true },
      ]),
    });
    const { store, run } = engineFor(fake);
    seedAccount(store);

    const first = await run(requestFor());
    const after = store.count(TABLES.executions);
    const second = await run(requestFor());

    expect(first.complete).toBe(true);
    expect(second.complete).toBe(true);
    expect(after).toBe(3);
    expect(store.count(TABLES.executions)).toBe(after);
    // Both runs really did write; the second one updated in place rather than skipping.
    expect(first.rows).toBe(3);
    expect(second.rows).toBe(3);
  });
});

/* ------------------------------------------------------------------ */
/* The cursor comes after the rows                                     */
/* ------------------------------------------------------------------ */

/**
 * The store with one table's Nth upsert made to fail.
 *
 * A wrapper rather than an option on the double, because the failure has to land
 * *between* two pages of one walk — after page one's rows and cursor are durable and
 * while page two's rows are in flight. That is the crash the cursor-after-write rule is
 * designed around, and it is the only way to observe which of the two orders the engine
 * actually uses: both orders behave identically until something fails in the gap.
 */
function failingUpsert(store: InMemoryRepo, table: string, onCall: number): Repo {
  return {
    scoped: (userId: string) => {
      const inner = store.scoped(userId);
      let seen = 0;
      // Prototype delegation, so every method except `upsert` is the double's own.
      const handle: ScopedRepo = Object.create(inner);
      handle.upsert = (name: string, rows: Row[], conflict: readonly string[]) => {
        if (name !== table) return inner.upsert(name, rows, conflict);
        seen += 1;
        return seen === onCall
          ? Promise.reject(new Error("the connection dropped mid-write"))
          : inner.upsert(name, rows, conflict);
      };
      return handle;
    },
    service: (reason: string) => store.service(reason),
  };
}

describe("a write that fails partway through a walk", () => {
  /**
   * The one ordering bug in this feature that destroys data rather than duplicating it.
   *
   * If the cursor were committed before the rows it describes, this crash would leave the
   * stored position at the end of page two with page two's fills never written — and
   * because every later window is measured from that position, no run would ever look
   * there again. The fills would be gone permanently and silently. Committed afterwards,
   * the same crash costs one re-read of a page the conflict key makes free.
   */
  test("leaves the cursor at the end of the last page it durably wrote", async () => {
    const fake = fakeAdapter({
      fetchExecutions: pagesByCursor([
        { items: [fill("f-1")], done: false },
        { items: [fill("f-2")], done: false },
        { items: [fill("f-3")], done: true },
      ]),
    });
    const store = inMemoryRepo();
    seedAccount(store);
    const { run } = engineFor(fake, {
      store,
      repo: failingUpsert(store, TABLES.executions, 2),
    });

    await expect(run(requestFor())).rejects.toThrow(/mid-write/);

    const stored = cursorFor(store, "executions");
    expect(stored?.[CURSOR_COLUMNS.cursor]).toBe("p1");
    // Not completed, so the next run resumes rather than switching to a recent window.
    expect(stored?.[CURSOR_COLUMNS.completedAt]).toBeNull();
    expect(store.count(TABLES.executions)).toBe(1);

    const before = hits(fake, "fetchExecutions");
    const resumed = await engineFor(fake, { store }).run(requestFor());

    expect(callsTo(fake, "fetchExecutions")[before]?.cursor).toBe("p1");
    expect(resumed.complete).toBe(true);
    expect(store.count(TABLES.executions)).toBe(3);
  });
});

/* ------------------------------------------------------------------ */
/* Which period a run asks for, and whether it replays a token         */
/* ------------------------------------------------------------------ */

/** A stored position for one capability, as a previous run would have left it. */
function seedCursor(store: InMemoryRepo, over: Row = {}): void {
  store.seed(TABLES.cursors, [
    {
      user_id: OWNER,
      account_id: ACCOUNT,
      capability: "executions",
      cursor: null,
      reached_at: null,
      completed_at: null,
      window_from: null,
      window_to: null,
      rows_written: 0,
      ...over,
    },
  ]);
}

describe("planning the window for a capability that has been synced before", () => {
  /**
   * An interrupted backfill that is treated as an ordinary incremental run is how an
   * account ends up permanently missing everything before the page it died on, with a
   * cursor row that looks perfectly healthy. Two things have to hold: the window still
   * reaches the horizon, and the adapter is handed the token it stopped on — without the
   * token the run re-walks from the start of the window, which is slow but survivable,
   * and with the wrong one it resumes in the middle of history it already has.
   */
  test("a backfill with no completion replays its token and still reaches the horizon", async () => {
    const fake = fakeAdapter({
      fetchExecutions: pagesByCursor([{ items: [fill("f-9")], done: true }]),
    });
    const { store, clock, run } = engineFor(fake);
    seedAccount(store);
    seedCursor(store, {
      cursor: "resume-me",
      reached_at: new Date(Date.parse("2026-01-05T09:00:00.000Z") - 12 * DAY_MS).toISOString(),
      completed_at: null,
    });

    await run(requestFor({ mode: "incremental" }));

    const asked = callsTo(fake, "fetchExecutions")[0];
    expect(asked?.cursor).toBe("resume-me");
    expect(Date.parse(asked?.from ?? "")).toBe(clock.now() - HORIZON_DAYS * DAY_MS);
  });

  /**
   * The mirror image, and the reason the token travels with `window.initial` rather than
   * being replayed whenever one exists. A completed backfill's token points into a walk
   * through 2024; handing it to a fresh window would resume in the middle of 2024 and
   * never read this week at all, so an account would go quietly stale while every run
   * reported success.
   */
  test("a completed backfill starts clean, from shortly before it last reached", async () => {
    const fake = fakeAdapter({
      fetchExecutions: pagesByCursor([{ items: [fill("f-9")], done: true }]),
    });
    const { store, clock, run } = engineFor(fake);
    seedAccount(store);
    const reachedAt = new Date(Date.parse("2026-01-05T09:00:00.000Z") - DAY_MS).toISOString();
    seedCursor(store, {
      cursor: "a-token-from-2024",
      reached_at: reachedAt,
      completed_at: reachedAt,
    });

    await run(requestFor({ mode: "incremental" }));

    const asked = callsTo(fake, "fetchExecutions")[0];
    expect(asked?.cursor).toBeUndefined();
    expect(Date.parse(asked?.from ?? "")).toBe(
      Date.parse(reachedAt) - RESYNC_OVERLAP_DAYS * DAY_MS,
    );
    expect(Date.parse(asked?.to ?? "")).toBe(clock.now());
  });
});

/* ------------------------------------------------------------------ */
/* Stopping early, which is not failing                                */
/* ------------------------------------------------------------------ */

describe("running out of budget partway through a walk", () => {
  /**
   * A two-year backfill does not fit in one Edge Function invocation, so "did not finish"
   * and "broke" have to be different states. If they were the same, a timeout would
   * dead-letter a healthy connection; if the deadline were ignored, the platform would
   * kill the invocation mid-write instead and the report would never arrive at all.
   */
  test("a deadline that passes mid-walk stops it, and the page already written stays", async () => {
    const clock = fakeClock();
    const deadlineAt = clock.now() + 60_000;
    let served = 0;
    const fake = fakeAdapter({
      fetchExecutions: async () => {
        served += 1;
        // The wall clock runs out while the first page is in flight.
        await clock.advance(60_000);
        return { items: [fill(`f-${served}`)], done: false, cursor: `p${served}` };
      },
    });
    const { store, run } = engineFor(fake, { clock });
    seedAccount(store);

    const report = await run(requestFor({ deadlineAt }));

    expect(hits(fake, "fetchExecutions")).toBe(1);
    expect(report.complete).toBe(false);
    expect(report.phase).toContain("fills");
    expect(store.count(TABLES.executions)).toBe(1);
    // Durable, and pointing where it stopped, so the requeued job continues from here.
    expect(cursorFor(store, "executions")?.[CURSOR_COLUMNS.cursor]).toBe("p1");
    expect(cursorFor(store, "executions")?.[CURSOR_COLUMNS.completedAt]).toBeNull();
  });

  /**
   * The same contract through the other channel. `run-jobs` aborts a tick it is about to
   * lose control of, and an engine that only watched the clock would keep issuing
   * provider requests for an invocation that is already being torn down — spending a rate
   * limit budget on pages whose writes may not land.
   */
  test("an aborted request stops it, and the page already written stays", async () => {
    const controller = new AbortController();
    let served = 0;
    const fake = fakeAdapter({
      fetchExecutions: () => {
        served += 1;
        controller.abort();
        return Promise.resolve({
          items: [fill(`f-${served}`)],
          done: false,
          cursor: `p${served}`,
        });
      },
    });
    const { store, run } = engineFor(fake);
    seedAccount(store);

    const report = await run(requestFor({ signal: controller.signal }));

    expect(hits(fake, "fetchExecutions")).toBe(1);
    expect(report.complete).toBe(false);
    expect(store.count(TABLES.executions)).toBe(1);
    expect(cursorFor(store, "executions")?.[CURSOR_COLUMNS.cursor]).toBe("p1");
  });
});

/* ------------------------------------------------------------------ */
/* Adapters that never say they are finished                           */
/* ------------------------------------------------------------------ */

describe("an adapter that breaks the paging contract", () => {
  /**
   * The liveness backstop. Every variant below is a bug in a mapper, and all of them
   * present identically in production: a connection that never finishes, no error
   * anywhere, and an invocation killed by its wall-clock limit having spent the whole
   * budget asking for one page over and over. So each has to stop the walk *and* leave
   * the run incomplete, because "there is more to read" is exactly what it is.
   */
  test("stops at the page ceiling rather than spinning", async () => {
    let served = 0;
    const fake = fakeAdapter({
      fetchExecutions: () => {
        served += 1;
        return Promise.resolve({
          items: [fill(`f-${served}`)],
          done: false,
          cursor: `never-ending-${served}`,
        });
      },
    });
    const { store, run } = engineFor(fake, { maxPages: 2 });
    seedAccount(store);

    const report = await run(requestFor());

    expect(hits(fake, "fetchExecutions")).toBe(2);
    expect(report.complete).toBe(false);
  });

  test("stops when the same cursor comes back a second time", async () => {
    const fake = fakeAdapter({
      fetchExecutions: () => Promise.resolve({ items: [fill("f-1")], done: false, cursor: "same" }),
    });
    const { store, run } = engineFor(fake);
    seedAccount(store);

    const report = await run(requestFor());

    // Two: the first call cannot know, the second is where the repeat becomes visible.
    expect(hits(fake, "fetchExecutions")).toBe(2);
    expect(report.complete).toBe(false);
  });

  test("stops when a page claims more to come but names no cursor", async () => {
    const fake = fakeAdapter({
      fetchExecutions: () => Promise.resolve({ items: [fill("f-1")], done: false }),
    });
    const { store, run } = engineFor(fake);
    seedAccount(store);

    const report = await run(requestFor());

    expect(hits(fake, "fetchExecutions")).toBe(1);
    expect(report.complete).toBe(false);
    // The one page it did read is still durable, and the cursor says "not finished".
    expect(store.count(TABLES.executions)).toBe(1);
    expect(cursorFor(store, "executions")?.[CURSOR_COLUMNS.completedAt]).toBeNull();
  });
});

/* ------------------------------------------------------------------ */
/* Pruning current state, and not pruning history                      */
/* ------------------------------------------------------------------ */

describe("rows the provider has stopped reporting", () => {
  /**
   * Providers express "this position closed" by omitting it, never by returning a zero,
   * so upsert alone leaves a closed trade on the dashboard forever. That is the worst
   * thing this feature can produce: not an empty card but a confident wrong number, an
   * open position the trader does not have and may act on.
   *
   * Both positions here carry no provider id, which is the normal case — and it is what
   * makes this test discriminating. Pruned on `external_id`, the long and the short would
   * share the identity of a missing column, the closed short would match the live long,
   * and it would never be removed.
   */
  test("a closed position is deleted, matched on its symbol and side", async () => {
    let live: Position[] = [openPosition("long"), openPosition("short")];
    const fake = fakeAdapter({ fetchPositions: () => Promise.resolve(live) });
    const { store, run } = engineFor(fake);
    seedAccount(store);

    await run(requestFor());
    expect(store.count(TABLES.positions)).toBe(2);

    live = [openPosition("long")];
    await run(requestFor());

    const rows = store.rows(TABLES.positions);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.["side"]).toBe("long");
  });

  /** The same argument for a wallet: a spent asset is omitted, not returned as zero. */
  test("an asset that is no longer held is deleted, matched on the asset", async () => {
    let live: Balance[] = [wallet("USDT", 1_000), wallet("BTC", 0.5)];
    const fake = fakeAdapter({ fetchBalances: () => Promise.resolve(live) });
    const { store, run } = engineFor(fake);
    seedAccount(store);

    await run(requestFor());
    expect(store.count(TABLES.balances)).toBe(2);

    live = [wallet("USDT", 1_000)];
    await run(requestFor());

    expect(store.rows(TABLES.balances).map((row) => row["asset"])).toEqual(["USDT"]);
  });

  /**
   * The opposite rule, and the one that would be catastrophic to get wrong.
   *
   * `provider_orders` holds the working set and the history in one table, so pruning what
   * `fetchOpenOrders` did not return would delete every order the trader has ever placed
   * — on the very first hourly sync after a connection goes quiet. The absence of a prune
   * key on that unit is a decision, and this is the test that keeps it one.
   */
  test("a filled order from last year survives an open-orders read", async () => {
    const fake = fakeAdapter({
      fetchOpenOrders: () => Promise.resolve([workingOrder("o-working")]),
    });
    const { store, run } = engineFor(fake);
    seedAccount(store);
    store.seed(TABLES.orders, [
      {
        user_id: OWNER,
        account_id: ACCOUNT,
        external_id: "o-history",
        provider_symbol: "BTCUSDT",
        side: "buy",
        status: "filled",
        placed_at: "2025-03-02T10:00:00.000Z",
      },
    ]);

    await run(requestFor());

    const ids = store.rows(TABLES.orders).map((row) => String(row["external_id"]));
    expect(ids.sort()).toEqual(["o-history", "o-working"]);
  });
});

/* ------------------------------------------------------------------ */
/* Containing one capability's failure                                 */
/* ------------------------------------------------------------------ */

describe("one capability failing", () => {
  /** Positions fails; fills are asked for after it, so what follows is observable. */
  const positionsFail = (error: unknown): Fake =>
    fakeAdapter({
      fetchPositions: () => Promise.reject(error),
      fetchExecutions: pagesByCursor([{ items: [fill("f-1"), fill("f-2")], done: true }]),
    });

  /**
   * The common shape is a spot-only key on an exchange whose futures endpoints answer 403.
   * It never improves on retry, so treating it as a failure would retry the same refusal
   * until the job dead-lettered and leave the trader looking at a permanently broken
   * connection that is in fact reading everything their key can read.
   */
  test("a permission refusal is skipped and the run still reports success", async () => {
    const fake = positionsFail(permissionError("positions"));
    const { store, run } = engineFor(fake);
    seedAccount(store);

    const report = await run(requestFor());

    expect(report.complete).toBe(true);
    expect(store.count(TABLES.executions)).toBe(2);
    expect(store.count(TABLES.positions)).toBe(0);
    // No error is left on the account either: nothing here needs the trader's attention.
    expect(store.rows(TABLES.accounts)[0]?.["last_error"]).toBeNull();
  });

  /**
   * A transient failure is a real failure — the queue has to retry it — but the retry must
   * not cost the trader the fills that were read successfully. Rolling the whole run back
   * would mean a provider with one flaky endpoint could keep a backfill at zero rows
   * indefinitely, each attempt discarding the pages the last one paid for.
   */
  test("a network failure fails the run without discarding what was written", async () => {
    const fake = positionsFail(networkError("the positions endpoint is unreachable"));
    const { store, run } = engineFor(fake);
    seedAccount(store);

    await expect(run(requestFor())).rejects.toThrow(/unreachable/);

    expect(store.count(TABLES.executions)).toBe(2);
    expect(cursorFor(store, "executions")?.[CURSOR_COLUMNS.completedAt]).not.toBeNull();
  });

  /**
   * A dead credential is different in kind: every remaining capability would send the same
   * rejected key to the same provider for the same answer. Continuing spends six more
   * requests and six more log lines on a connection that cannot work until the trader
   * makes a new key, and on several venues repeated rejections are themselves rate limited.
   */
  test("a rejected credential abandons the run before the next capability is asked", async () => {
    const fake = positionsFail(authError("the key was deleted at the provider"));
    const { store, run } = engineFor(fake);
    seedAccount(store);

    await expect(run(requestFor())).rejects.toThrow(/deleted at the provider/);

    expect(hits(fake, "fetchExecutions")).toBe(0);
    expect(store.count(TABLES.executions)).toBe(0);
  });
});
