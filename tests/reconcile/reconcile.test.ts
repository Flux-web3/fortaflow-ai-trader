/**
 * The six reconciliation checks, asserted against an in-memory store and a fake
 * provider.
 *
 * WHY THIS SUITE IS SHAPED AROUND FALSE FINDINGS AS MUCH AS AROUND REAL ONES
 * `reconcile.ts` is the module a trader consults when our numbers and the exchange's
 * numbers disagree, which makes it the one module whose *wrong* answers are worse than
 * no answer at all. Two failure directions matter and only one of them is obvious:
 *
 *  - A missed discrepancy. The report says `ok` over a history that is short a day of
 *    fills, and the trader trusts a P&L that is wrong.
 *  - A manufactured discrepancy. The report cries mismatch on an account that is
 *    perfectly synced — a spot exchange with no position endpoint, a `numeric(38,18)`
 *    balance that two venues round differently, a job sitting in its backoff window.
 *    A reconciler that does this gets muted, and a muted reconciler is not a
 *    reconciler. So roughly half the tests below assert that something is *not*
 *    reported, and `skipped`-not-`ok`-not-`mismatch` is asserted per check.
 *
 * Everything is injected: the store is `tests/support/repo.ts`, the clock and limiter
 * are the shared fakes, and the provider is a hand-built adapter whose capability list
 * is the dial that drives the skip behaviour. Nothing sleeps and nothing reaches the
 * network.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { fakeClock } from "../support/clock.ts";
import { fakeLimiter, fakeLogger } from "../support/observability.ts";
import { inMemoryRepo } from "../support/repo.ts";
import type { Row } from "../support/repo.ts";
import type { ProviderAdapter } from "../../supabase/functions/integrations/core/adapter.ts";
import type { Capability } from "../../supabase/functions/integrations/core/capabilities.ts";
import type {
  Balance,
  Execution,
  Page,
  Position,
  ReconciliationCheck,
  SyncWindow,
} from "../../supabase/functions/integrations/core/types.ts";
import {
  CURSOR_COLUMNS,
  JOB_COLUMNS,
  TABLES,
} from "../../supabase/functions/integrations/repo/tables.ts";
import { JOB_BACKOFF } from "../../supabase/functions/integrations/sync/backoff.ts";
import {
  CHECK_NAMES,
  DEFAULT_TOLERANCES,
  type ReconcileInput,
  reconcileAccount,
  summarise,
  toDecimal,
  withinTolerance,
} from "../../supabase/functions/integrations/sync/reconcile.ts";

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

const OWNER = "alice";
const ACCOUNT_ID = "acct-row-1";
const EXTERNAL_ID = "SPOT-991";
const WINDOW: SyncWindow = {
  from: "2026-01-01T00:00:00.000Z",
  to: "2026-01-08T00:00:00.000Z",
};
/** Inside the window, for a row that should be compared. */
const INSIDE = "2026-01-04T12:00:00.000Z";
/** Before the window opens, for a row the window predicate should exclude. */
const BEFORE = "2025-12-20T12:00:00.000Z";
/** After the window closes. */
const AFTER = "2026-01-09T12:00:00.000Z";

/**
 * A double, checked against the port it stands in for. An identity with a declared type
 * rather than a cast: a double that stops matching its port is a type error under
 * `check:tests` instead of a silent mismatch.
 */
const asPort = <Port>(value: Port): Port => value;

/**
 * The capability list every test starts from: a futures exchange that serves
 * everything. Individual tests take capabilities *away*, because the interesting
 * behaviour of a capability-aware audit is what it does when a capability is missing.
 */
const ALL_CAPABILITIES: Capability[] = [
  "spot",
  "futures",
  "orders",
  "executions",
  "positions",
  "balances",
  "transactions",
  "historicalBackfill",
  "incrementalSync",
];

interface FakeProvider {
  adapter: ProviderAdapter;
  /** Every `fetchExecutions` window, so pagination and the page cap are observable. */
  executionCalls: SyncWindow[];
}

interface ProviderOptions {
  capabilities?: Capability[];
  /** Pages served in order. The last one is repeated once exhausted. */
  fills?: Page<Execution>[];
  positions?: Position[];
  balances?: Balance[];
  /** Thrown instead of answering, per method. */
  throws?: { executions?: unknown; positions?: unknown; balances?: unknown };
}

/**
 * A provider, built by hand rather than mocked.
 *
 * The methods are attached conditionally, because `canServe` asks two questions — is
 * the capability declared, and is the method actually present — and a fixture that
 * always attached them could only ever exercise the first. A real spot adapter has no
 * `fetchPositions` property at all.
 */
function fakeProvider(options: ProviderOptions = {}): FakeProvider {
  const capabilities = options.capabilities ?? ALL_CAPABILITIES;
  const pages = options.fills ?? [{ items: [], done: true }];
  const executionCalls: SyncWindow[] = [];
  let page = 0;

  const partial: Record<string, unknown> = {
    descriptor: {
      id: "testex",
      name: "TestEx",
      kind: "exchange",
      capabilities,
      auth: { kind: "hmac", serverSecrets: [], createKeyUrl: "", requiredScopes: [] },
      authFields: [],
      rateLimit: { requestsPerSecond: 10, burst: 20, weighted: false },
      pagination: "cursor",
      historyHorizonDays: 365,
      readOnly: true,
      limitations: [],
    },
    verify: () => Promise.reject(new Error("verify() is not part of a reconciliation")),
    listAccounts: () => Promise.reject(new Error("listAccounts() is not part of a reconciliation")),
  };

  if (capabilities.includes("executions")) {
    partial["fetchExecutions"] = (_account: unknown, window: SyncWindow) => {
      executionCalls.push(window);
      if (options.throws?.executions !== undefined) throw options.throws.executions;
      const served = pages[Math.min(page, pages.length - 1)];
      page += 1;
      if (served === undefined) return Promise.resolve({ items: [], done: true });
      // A page declared `done: false` with no explicit cursor gets a fresh one on every
      // call, which is what "the provider has more history than one audit reads" looks
      // like. A page carrying an explicit cursor keeps it verbatim, so a test can serve
      // the same cursor twice and prove the walk stops rather than looping.
      const cursor = served.cursor ?? (served.done ? undefined : `page-${page}`);
      return Promise.resolve({
        items: served.items,
        done: served.done,
        ...(cursor === undefined ? {} : { cursor }),
      });
    };
  }
  if (capabilities.includes("positions")) {
    partial["fetchPositions"] = () => {
      if (options.throws?.positions !== undefined) throw options.throws.positions;
      return Promise.resolve(options.positions ?? []);
    };
  }
  if (capabilities.includes("balances")) {
    partial["fetchBalances"] = () => {
      if (options.throws?.balances !== undefined) throw options.throws.balances;
      return Promise.resolve(options.balances ?? []);
    };
  }
  if (capabilities.includes("orders")) {
    partial["fetchOrders"] = () => Promise.resolve({ items: [], done: true });
  }
  if (capabilities.includes("transactions")) {
    partial["fetchTransactions"] = () => Promise.resolve({ items: [], done: true });
  }
  return { adapter: partial as unknown as ProviderAdapter, executionCalls };
}

/** A provider fill. Only the fields the reconciler reads are interesting. */
const fill = (over: Partial<Execution> = {}): Execution => ({
  externalId: "f-1",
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
  executedAt: INSIDE,
  raw: null,
  ...over,
});

/** A provider position. */
const openPosition = (over: Partial<Position> = {}): Position => ({
  externalId: null,
  providerSymbol: "BTCUSDT",
  symbol: "BTC/USDT",
  instrumentKind: "future",
  side: "long",
  quantity: 1.25,
  entryPrice: 59_000,
  markPrice: 60_000,
  liquidationPrice: null,
  unrealisedPnl: null,
  realisedPnl: null,
  leverage: 5,
  marginMode: "cross",
  margin: null,
  openedAt: INSIDE,
  updatedAt: INSIDE,
  raw: null,
  ...over,
});

/** A provider balance. */
const wallet = (asset: string, total: number, over: Partial<Balance> = {}): Balance => ({
  asset,
  free: total,
  locked: 0,
  total,
  raw: null,
  ...over,
});

/* ------------------------------------------------------------------ */
/* The harness                                                         */
/* ------------------------------------------------------------------ */

/**
 * A store, a clock, a limiter, a logger and a provider, wired as one call.
 *
 * The stored-row seeders take the decimal columns as *strings*, because that is what
 * PostgREST hands back for `numeric` and the whole tolerance argument in `reconcile.ts`
 * rests on it. A fixture that seeded numbers would test a shape the database never
 * produces.
 */
function harness(options: ProviderOptions = {}) {
  const store = inMemoryRepo();
  const repo = store.scoped(OWNER);
  const clock = fakeClock();
  const limiter = fakeLimiter({ clock });
  const log = fakeLogger();
  const provider = fakeProvider(options);

  const scope = { [CURSOR_COLUMNS.userId]: OWNER, [CURSOR_COLUMNS.accountId]: ACCOUNT_ID };

  return {
    store,
    clock,
    limiter,
    log,
    provider,
    seedExecution(over: Row = {}): void {
      store.seed(TABLES.executions, [
        {
          ...scope,
          external_id: "f-1",
          order_external_id: "o-1",
          provider_symbol: "BTCUSDT",
          side: "buy",
          quantity: "0.5",
          price: "60000",
          executed_at: INSIDE,
          ...over,
        },
      ]);
    },
    seedOrder(over: Row = {}): void {
      store.seed(TABLES.orders, [
        {
          ...scope,
          external_id: "o-1",
          status: "filled",
          quantity: "0.5",
          filled_quantity: "0.5",
          provider_symbol: "BTCUSDT",
          placed_at: INSIDE,
          provider_updated_at: INSIDE,
          ...over,
        },
      ]);
    },
    seedPosition(over: Row = {}): void {
      store.seed(TABLES.positions, [
        {
          ...scope,
          provider_symbol: "BTCUSDT",
          side: "long",
          quantity: "1.25",
          entry_price: "59000",
          ...over,
        },
      ]);
    },
    seedBalance(asset: string, total: string | null): void {
      store.seed(TABLES.balances, [{ ...scope, asset, total }]);
    },
    /** A cursor row. `completed_at` null is a backfill that has not reached its horizon. */
    seedCursor(capability: Capability, over: Row = {}): void {
      store.seed(TABLES.cursors, [
        {
          ...scope,
          [CURSOR_COLUMNS.capability]: capability,
          [CURSOR_COLUMNS.cursor]: "page-7",
          [CURSOR_COLUMNS.reachedAt]: INSIDE,
          [CURSOR_COLUMNS.completedAt]: WINDOW.to,
          [CURSOR_COLUMNS.windowFrom]: WINDOW.from,
          [CURSOR_COLUMNS.windowTo]: WINDOW.to,
          [CURSOR_COLUMNS.rows]: 12,
          ...over,
        },
      ]);
    },
    /**
     * A queue row. `locked_until` is an ISO string, matching `sync/jobs.ts` and the
     * `timestamptz` column — the double rejects a number here.
     */
    seedJob(over: Row = {}): void {
      store.seed(TABLES.jobs, [
        {
          [JOB_COLUMNS.id]: "job-1",
          [JOB_COLUMNS.userId]: OWNER,
          [JOB_COLUMNS.accountId]: ACCOUNT_ID,
          [JOB_COLUMNS.connectionId]: "conn-a",
          [JOB_COLUMNS.status]: "succeeded",
          [JOB_COLUMNS.attempts]: 1,
          [JOB_COLUMNS.lockedUntil]: null,
          [JOB_COLUMNS.startedAt]: INSIDE,
          [JOB_COLUMNS.finishedAt]: INSIDE,
          ...over,
        },
      ]);
    },
    /** Every check, from one audit. */
    run(over: Partial<ReconcileInput> = {}) {
      return reconcileAccount({
        adapter: provider.adapter,
        repo: asPort(repo),
        accountId: ACCOUNT_ID,
        account: { externalId: EXTERNAL_ID },
        window: WINDOW,
        clock,
        limiter: asPort(limiter),
        log,
        ...over,
      });
    },
  };
}

/** The one check with this name, or a failure naming what was there instead. */
function only(checks: readonly ReconciliationCheck[], name: string): ReconciliationCheck {
  const found = checks.filter((check) => check.name === name && check.asset === undefined);
  if (found.length !== 1) {
    throw new Error(
      `expected exactly one unscoped "${name}" check, got ${found.length} of ` +
        `[${checks.map((check) => `${check.name}:${check.status}`).join(", ")}]`,
    );
  }
  return found[0] as ReconciliationCheck;
}

/** The per-asset balance findings, which are the checks carrying an `asset`. */
const perAsset = (checks: readonly ReconciliationCheck[]): ReconciliationCheck[] =>
  checks.filter((check) => check.asset !== undefined);

/* ------------------------------------------------------------------ */
/* toDecimal — the parser every comparison depends on                  */
/* ------------------------------------------------------------------ */

describe("toDecimal", () => {
  test("keeps absent apart from zero", () => {
    // The distinction the whole file rests on. `Number(null)` is 0, so a lazy parser
    // turns "this provider does not report an entry price" into "the entry price is
    // zero" and then reports a mismatch against a real price — a finding manufactured
    // by the parser rather than found in the data.
    expect(toDecimal(null)).toBeNull();
    expect(toDecimal(undefined)).toBeNull();
    expect(toDecimal("")).toBeNull();
    expect(toDecimal("   ")).toBeNull();
    expect(toDecimal(0)).toBe(0);
    expect(toDecimal("0")).toBe(0);
    expect(toDecimal("0.000000000000000000")).toBe(0);
  });

  test("rejects every non-finite input rather than propagating it", () => {
    // A NaN reaching `withinTolerance` makes every comparison false, which is a
    // mismatch on every row. Stopping it at the parser is the only place it can be
    // stopped once.
    expect(toDecimal(NaN)).toBeNull();
    expect(toDecimal(Infinity)).toBeNull();
    expect(toDecimal(-Infinity)).toBeNull();
    expect(toDecimal("NaN")).toBeNull();
    expect(toDecimal("Infinity")).toBeNull();
  });

  test("rejects a thousands separator instead of silently truncating it", () => {
    // "12,004.51" is what a broker statement or a mis-mapped adapter can produce.
    // `parseFloat` would return 12 and the report would claim a 11,992.51 shortfall,
    // which is the single most alarming wrong number this file could print.
    expect(toDecimal("12,004.51")).toBeNull();
    expect(toDecimal("1 000.5")).toBeNull();
    expect(toDecimal("1_000.5")).toBeNull();
    expect(toDecimal("$100")).toBeNull();
    expect(toDecimal("100 USDT")).toBeNull();
  });

  test("reads the notations Postgres and exchanges actually emit", () => {
    // `numeric` comes back with a leading `+`/`-` and trailing zeros; several exchanges
    // serve tiny quantities in exponent form. All of these are real values and none of
    // them may parse as null, because a null quantity is treated as absent downstream.
    expect(toDecimal("1e-9")).toBe(1e-9);
    expect(toDecimal("1E-9")).toBe(1e-9);
    expect(toDecimal("-1.5e3")).toBe(-1500);
    expect(toDecimal("  0.5  ")).toBe(0.5);
    expect(toDecimal("+0.5")).toBe(0.5);
    expect(toDecimal("0.50000000000000000")).toBe(0.5);
  });

  test("negative zero parses as negative zero and compares equal to zero", () => {
    // MetaTrader reports a closed position's volume as `-0.00` often enough to matter.
    // The parser preserves the sign — asserted with `Object.is`, since `toBe` in
    // `bun:test` distinguishes the two — and that is safe because every comparison in
    // the file goes through `withinTolerance`, where `Math.abs(-0 - 0)` is 0. It would
    // *not* be safe through a textual key, which is why `fillFingerprint` compares
    // parsed numbers at a fixed scale rather than raw column strings.
    expect(Object.is(toDecimal("-0"), -0)).toBe(true);
    expect(Object.is(toDecimal("-0.00"), -0)).toBe(true);
    expect(toDecimal("-0") === 0).toBe(true);
    expect(withinTolerance(toDecimal("-0") as number, 0, 0, 0)).toBe(true);
  });

  test("a value beyond float64 precision is kept, not rejected", () => {
    // `numeric(38,18)` holds more digits than a float64 can represent, so parsing to
    // `number` loses the tail. That loss is deliberate and safe *because* every
    // comparison is relative-tolerant: the error is ~1e-16 relative and the loosest
    // bound is 1e-6 relative, four orders of magnitude above it. What must not happen
    // is the value being rejected — a null total reads as "no balance stored", which is
    // reported as a mismatch. See the balance test that pins the consequence.
    const huge = "123456789012345678901234.123456789012345678";
    expect(toDecimal(huge)).not.toBeNull();
    expect(withinTolerance(toDecimal(huge) as number, 1.2345678901234569e23, 0, 1e-15)).toBe(true);
    // The precision that is genuinely lost, stated rather than hidden: two distinct
    // decimals eighteen places apart at this magnitude parse to the same float.
    expect(toDecimal("1e30")).toBe(toDecimal("1000000000000000000000000000000.000000000000000001"));
  });

  test("a non-scalar is null rather than coerced through valueOf", () => {
    expect(toDecimal({})).toBeNull();
    expect(toDecimal([])).toBeNull();
    expect(toDecimal(["1.5"])).toBeNull();
    expect(toDecimal(true)).toBeNull();
    expect(toDecimal(1.5)).toBe(1.5);
  });
});

/* ------------------------------------------------------------------ */
/* withinTolerance — the single decision the report rests on           */
/* ------------------------------------------------------------------ */

describe("withinTolerance", () => {
  test("a difference exactly equal to the absolute bound is inside it", () => {
    // The off-by-one that matters. A bound is a promise that a difference of this size
    // is acceptable, so the comparison has to be `<=`. With `<`, the documented
    // one-satoshi quantity tolerance would reject a one-satoshi difference and every
    // venue that rounds at the eighth decimal would produce a permanent finding.
    expect(withinTolerance(1, 1 + 1e-8, 1e-8, 0)).toBe(true);
    expect(withinTolerance(0.02, 0.03, 0.01, 0)).toBe(true);
    expect(withinTolerance(1_000, 1_000.01, DEFAULT_TOLERANCES.balance, 0)).toBe(true);
    // And just past it is outside, so the bound is a bound and not a rounding.
    expect(withinTolerance(0.02, 0.0300001, 0.01, 0)).toBe(false);
  });

  test("a relative difference exactly equal to the relative bound is inside it", () => {
    // Same argument on the other branch. 5 basis points is the documented price
    // tolerance, so a 5bp difference must pass.
    expect(withinTolerance(60_000, 60_000 * (1 + 5e-4), 0, 5e-4)).toBe(true);
    expect(withinTolerance(100, 100.0001, 0, 1e-6)).toBe(true);
    expect(withinTolerance(100, 100.001, 0, 1e-6)).toBe(false);
  });

  test("the relative bound is scaled by the larger side, so it is symmetric", () => {
    // `Math.max(|a|,|b|)` rather than `|a|`: dividing by the first argument alone makes
    // the answer depend on which figure the caller happened to pass first, and one
    // check passing its arguments the other way round would then disagree with the
    // rest of the file on the same data.
    expect(withinTolerance(1_000, 1_001, 0, 1e-3)).toBe(withinTolerance(1_001, 1_000, 0, 1e-3));
    expect(withinTolerance(0.5, 5, 0, 0.9)).toBe(withinTolerance(5, 0.5, 0, 0.9));
  });

  test("near zero only the absolute bound applies", () => {
    // Relative alone is useless here: any rounding difference against zero is an
    // infinite relative error, so a relative-only rule flags every dust balance.
    expect(withinTolerance(0, 0, 0, 0)).toBe(true);
    expect(withinTolerance(0, 1e-9, 1e-8, 1e-6)).toBe(true);
    expect(withinTolerance(0, 0.005, DEFAULT_TOLERANCES.balance, DEFAULT_TOLERANCES.relative)).toBe(
      true,
    );
    expect(withinTolerance(0, 5, 0.01, 0.5)).toBe(false);
  });

  test("0.1 + 0.2 does not produce a finding", () => {
    // The canonical float64 artefact, and the reason equality is never the test here.
    expect(0.1 + 0.2).not.toBe(0.3);
    expect(withinTolerance(0.1 + 0.2, 0.3, DEFAULT_TOLERANCES.quantity)).toBe(true);
  });

  test("a NaN on either side is never within tolerance", () => {
    // Reached only if a caller skips `toDecimal`. Failing closed is right: a comparison
    // that cannot be made must not answer "they agree".
    expect(withinTolerance(NaN, 1, 1e9, 1)).toBe(false);
    expect(withinTolerance(1, NaN, 1e9, 1)).toBe(false);
    expect(withinTolerance(NaN, NaN, 1e9, 1)).toBe(false);
  });

  test("the relative bound defaults to the published one", () => {
    expect(withinTolerance(1_000_000, 1_000_000.5, 0)).toBe(true);
    expect(withinTolerance(1_000_000, 1_000_500, 0)).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 1. Missing trades                                                   */
/* ------------------------------------------------------------------ */

describe("check 1: missing trades", () => {
  test("a fill the provider reports and we do not hold is a mismatch naming it", async () => {
    const kit = harness({
      fills: [{ items: [fill({ externalId: "f-1" }), fill({ externalId: "f-2" })], done: true }],
    });
    kit.seedExecution({ external_id: "f-1" });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.missingTrades);

    expect(check.status).toBe("mismatch");
    expect(check.expected).toBe(2);
    expect(check.actual).toBe(1);
    // The id has to be in the detail. "1 of 2 fills are missing" sends an operator to
    // compare two lists by hand; naming `f-2` is the answer.
    expect(check.detail).toContain("f-2");
    expect(report.ok).toBe(false);
  });

  test("everything held is ok, with the provider's count as expected", async () => {
    const kit = harness({ fills: [{ items: [fill({ externalId: "f-1" })], done: true }] });
    kit.seedExecution({ external_id: "f-1" });

    const check = only((await kit.run()).checks, CHECK_NAMES.missingTrades);
    expect(check.status).toBe("ok");
    expect(check.expected).toBe(1);
    expect(check.actual).toBe(1);
  });

  test("a provider that cannot list fills is skipped, never a mismatch", async () => {
    // THE FALSE FINDING THIS CHECK IS MOST LIKELY TO PRODUCE. An exchange with no
    // historical-trade endpoint returns nothing; compared against stored rows that is
    // an empty provider list, which reads as "everything we hold is fabricated". A
    // trader shown that would go looking for a corruption that does not exist.
    const kit = harness({
      capabilities: ALL_CAPABILITIES.filter((capability) => capability !== "executions"),
    });
    kit.seedExecution({ external_id: "f-1" });
    kit.seedExecution({ external_id: "f-2" });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.missingTrades);

    expect(check.status).toBe("skipped");
    expect(check.detail).toContain("executions");
    // A skip is not a pass, and it must not fail the report either.
    expect(check.expected).toBeNull();
    expect(report.ok).toBe(true);
    expect(report.summary).toContain("could not run");
  });

  test("a refused provider read is a warning, distinct from a skip", async () => {
    // "The adapter cannot serve fills" and "the provider refused right now" mean
    // completely different things to whoever reads the report: permanent and expected
    // against transient and worth retrying. Collapsing them loses the difference.
    const kit = harness({ throws: { executions: new Error("503 Service Unavailable") } });
    kit.seedExecution();

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.missingTrades);

    expect(check.status).toBe("warning");
    expect(check.detail).toContain("503");
    // A warning does not fail a report — a rate-limited endpoint is a reason to look
    // again, not a reason to tell a trader their history is wrong.
    expect(report.ok).toBe(true);
  });

  test("a clean but truncated walk is a warning, not a clean bill of health", async () => {
    // Twenty pages that all come back full means the provider has more history than one
    // audit reads. "No gap in the part we could reach" is a different claim from "no
    // gap", and a report that conflated them would be reassuring and wrong.
    const kit = harness({
      fills: [{ items: [fill({ externalId: "f-1" })], done: false }],
    });
    kit.seedExecution({ external_id: "f-1" });

    const check = only((await kit.run()).checks, CHECK_NAMES.missingTrades);
    expect(check.status).toBe("warning");
    expect(check.detail).toContain("20 pages");
    // The page cap is a cap: twenty requests, not an unbounded walk on a cursor the
    // provider keeps renewing.
    expect(kit.provider.executionCalls).toHaveLength(20);
  });

  test("every provider page is preceded by a limiter acquisition", async () => {
    // An audit is not more important than the sync it is auditing. Spending someone
    // else's rate-limit budget is how a diagnostic gets a trader's API key banned.
    const kit = harness({ fills: [{ items: [fill()], done: true }] });
    await kit.run();
    expect(kit.limiter.acquisitions.length).toBeGreaterThanOrEqual(
      kit.provider.executionCalls.length,
    );
  });

  test("a stale cursor the provider repeats ends the walk rather than looping", async () => {
    // A provider that echoes the same cursor forever is a real failure mode, and an
    // audit that followed it would spend the whole function budget on one page.
    const kit = harness({
      fills: [{ items: [fill()], cursor: "same", done: false }],
    });
    await kit.run();
    // Two calls: the first learns the cursor, the second sees it repeated and stops.
    expect(kit.provider.executionCalls).toHaveLength(2);
  });
});

/* ------------------------------------------------------------------ */
/* 2. Duplicate trades                                                 */
/* ------------------------------------------------------------------ */

describe("check 2: duplicate trades", () => {
  test("the same fill id stored twice is a mismatch naming the conflict key", async () => {
    // The failure a wrong upsert conflict key produces. Nothing errors and nothing looks
    // broken; volume, fee total, win rate and realised P&L all just double, and they get
    // worse with every incremental sync that re-reads the overlap window.
    const kit = harness();
    kit.seedExecution({ external_id: "f-1" });
    kit.seedExecution({ external_id: "f-1" });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.duplicateTrades);

    expect(check.status).toBe("mismatch");
    expect(check.expected).toBe(1);
    expect(check.actual).toBe(2);
    expect(check.detail).toContain("f-1");
    // The operator's next step is the migration, not the provider, so the finding says so.
    expect(check.detail).toContain("user_id, account_id, external_id");
    expect(report.ok).toBe(false);
  });

  test("one fill under two ids is a warning, not a mismatch", async () => {
    // An adapter deriving synthetic ids differently between runs produces exactly this,
    // and its rows cannot be de-duplicated by any conflict key. But a large order
    // genuinely can fill twice for the same size at the same price in the same
    // millisecond, so calling it corruption would train people to ignore the check.
    const kit = harness();
    kit.seedExecution({ external_id: "offset-0-1" });
    kit.seedExecution({ external_id: "offset-1-1" });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.duplicateTrades);

    expect(check.status).toBe("warning");
    expect(check.detail).toContain("offset-0-1");
    expect(report.ok).toBe(true);
  });

  test("the same fill re-read at a different scale is still one fingerprint", async () => {
    // "0.5" and "0.50000000" are the same fill. A textual key would call them two.
    const kit = harness();
    kit.seedExecution({ external_id: "a", quantity: "0.5", price: "60000" });
    kit.seedExecution({ external_id: "b", quantity: "0.50000000", price: "60000.000" });

    const check = only((await kit.run()).checks, CHECK_NAMES.duplicateTrades);
    expect(check.status).toBe("warning");
  });

  test("two fills differing only in price are not duplicates", async () => {
    const kit = harness();
    kit.seedExecution({ external_id: "a", price: "60000" });
    kit.seedExecution({ external_id: "b", price: "60001" });

    const check = only((await kit.run()).checks, CHECK_NAMES.duplicateTrades);
    expect(check.status).toBe("ok");
    expect(check.expected).toBe(2);
    expect(check.actual).toBe(2);
  });

  test("a row with no provider fill id is a warning, since no key can protect it", async () => {
    const kit = harness();
    kit.seedExecution({ external_id: "" });

    const check = only((await kit.run()).checks, CHECK_NAMES.duplicateTrades);
    expect(check.status).toBe("warning");
    expect(check.detail).toContain("no provider fill id");
  });

  test("a duplicate outside the audited window is still reported", async () => {
    // LEAD 1, FIRST HALF. Duplication is not a window-local property: two rows for one
    // fill double every lifetime aggregate — volume, fee total, win rate, realised P&L —
    // whichever week they were written in. This finding's own wording is account-scoped
    // ("Account X holds N duplicate execution row(s)", with no dates in it), unlike
    // check 1 which names the window explicitly. So a window filter here makes the
    // report say something narrower than it claims, in the reassuring direction.
    const kit = harness();
    kit.seedExecution({ external_id: "f-old", executed_at: BEFORE });
    kit.seedExecution({ external_id: "f-old", executed_at: BEFORE });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.duplicateTrades);

    expect(check.status).toBe("mismatch");
    expect(check.detail).toContain("f-old");
    expect(report.ok).toBe(false);
  });
});

/* ------------------------------------------------------------------ */
/* 3. Missing fills                                                    */
/* ------------------------------------------------------------------ */

describe("check 3: missing fills", () => {
  test("a filled order with no executions at all is a mismatch", async () => {
    // The case check 1 cannot reach: the order endpoint succeeded and the execution
    // endpoint failed. Every analytic built on executions omits the trade while the
    // orders view shows it, and the two screens disagree with no error anywhere.
    const kit = harness();
    kit.seedOrder({ external_id: "o-9", filled_quantity: "2.5" });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.missingFills);

    expect(check.status).toBe("mismatch");
    expect(check.detail).toContain("o-9");
    expect(check.expected).toBe(1);
    expect(check.actual).toBe(0);
    expect(report.ok).toBe(false);
  });

  test("executions summing to less than the filled quantity is a mismatch", async () => {
    const kit = harness();
    kit.seedOrder({ external_id: "o-9", filled_quantity: "2.5" });
    kit.seedExecution({ external_id: "f-1", order_external_id: "o-9", quantity: "1.0" });

    const check = only((await kit.run()).checks, CHECK_NAMES.missingFills);
    expect(check.status).toBe("mismatch");
    expect(check.detail).toContain("add up to less than");
  });

  test("independently rounded parts that sum within tolerance are ok", async () => {
    // `filled_quantity` is a provider-reported aggregate and the fills are
    // provider-reported parts, rounded at different scales. Requiring the last decimal
    // place to match flags every partially filled order on a venue that rounds them
    // differently.
    const kit = harness();
    kit.seedOrder({ external_id: "o-9", filled_quantity: "0.3" });
    kit.seedExecution({ external_id: "f-1", order_external_id: "o-9", quantity: "0.1" });
    kit.seedExecution({ external_id: "f-2", order_external_id: "o-9", quantity: "0.2" });

    const check = only((await kit.run()).checks, CHECK_NAMES.missingFills);
    expect(check.status).toBe("ok");
  });

  test("an unfilled order is not examined", async () => {
    const kit = harness();
    kit.seedOrder({ external_id: "o-9", status: "cancelled", filled_quantity: "0" });

    const check = only((await kit.run()).checks, CHECK_NAMES.missingFills);
    expect(check.status).toBe("ok");
    expect(check.expected).toBe(0);
    expect(check.detail).toContain("No orders filled");
  });

  test("either capability absent is skipped, never a mismatch", async () => {
    // A provider that reports orders but not fills has no inconsistency to find: the
    // rows are missing by design. Reporting that as a mismatch would flag every account
    // on that provider, permanently.
    for (const missing of ["orders", "executions"] as Capability[]) {
      const kit = harness({
        capabilities: ALL_CAPABILITIES.filter((capability) => capability !== missing),
      });
      kit.seedOrder({ external_id: "o-9", filled_quantity: "2.5" });

      const report = await kit.run();
      const check = only(report.checks, CHECK_NAMES.missingFills);
      expect(check.status).toBe("skipped");
      expect(check.detail).toContain(missing);
    }
  });

  test("it still runs when the provider is refusing requests", async () => {
    // It needs no provider call, and answering five of six questions is five-sixths of
    // the value. A rate-limited executions endpoint must not cost this comparison.
    const kit = harness({ throws: { executions: new Error("429 Too Many Requests") } });
    kit.seedOrder({ external_id: "o-9", filled_quantity: "2.5" });

    const check = only((await kit.run()).checks, CHECK_NAMES.missingFills);
    expect(check.status).toBe("mismatch");
  });

  test("fills booked after the window closes are not a shortfall", async () => {
    // LEAD 1, THE FALSE-POSITIVE HALF, AND THE MOST LIKELY WRONG FINDING IN THE FILE.
    // An order placed at 23:58 and filled at 00:01 straddles the boundary of any daily
    // incremental window. If the fill sum is taken from the *windowed* executions, the
    // fills vanish while the order stays, and a perfectly synced account is told its
    // fills "were never written". The sum has to be taken over the account's executions,
    // not over the window's — which costs nothing, because `storedInWindow` already
    // fetches every row for the account and narrows in memory.
    const kit = harness();
    kit.seedOrder({ external_id: "o-9", filled_quantity: "0.5", placed_at: INSIDE });
    kit.seedExecution({ external_id: "f-1", order_external_id: "o-9", executed_at: AFTER });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.missingFills);

    expect(check.status).toBe("ok");
    expect(report.ok).toBe(true);
  });

  test("an order placed before the window but filled inside it is examined", async () => {
    // LEAD 1, THE FALSE-NEGATIVE HALF. A limit order resting for a week and filling
    // today has `placed_at` outside the window and `provider_updated_at` inside it. A
    // filter on `placed_at` alone drops it, so the audit of the day it actually filled
    // never looks at it — and its missing fills are invisible in every window: too old
    // for this one, not yet filled in the one it was placed in.
    const kit = harness();
    kit.seedOrder({
      external_id: "o-rest",
      filled_quantity: "2.5",
      placed_at: BEFORE,
      provider_updated_at: INSIDE,
    });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.missingFills);

    expect(check.status).toBe("mismatch");
    expect(check.detail).toContain("o-rest");
  });

  test("an order untouched by the window is left out of it", async () => {
    // The bound on the widening above. `provider_updated_at` before the window means
    // nothing about this order happened in the audited period, so it is not this run's
    // business — otherwise every audit would re-examine an account's whole history and
    // a single old discrepancy would redden every report forever.
    const kit = harness();
    kit.seedOrder({
      external_id: "o-ancient",
      filled_quantity: "2.5",
      placed_at: BEFORE,
      provider_updated_at: BEFORE,
    });

    const check = only((await kit.run()).checks, CHECK_NAMES.missingFills);
    expect(check.status).toBe("ok");
    expect(check.expected).toBe(0);
  });
});

/* ------------------------------------------------------------------ */
/* 4. Position state                                                   */
/* ------------------------------------------------------------------ */

describe("check 4: incorrect position state", () => {
  test("matching size and entry is ok", async () => {
    const kit = harness({ positions: [openPosition()] });
    kit.seedPosition();

    const check = only((await kit.run()).checks, CHECK_NAMES.positionState);
    expect(check.status).toBe("ok");
    expect(check.expected).toBe(1);
    expect(check.actual).toBe(1);
  });

  test("a size disagreement is a mismatch naming both figures", async () => {
    const kit = harness({ positions: [openPosition({ quantity: 1.25 })] });
    kit.seedPosition({ quantity: "0.75" });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.positionState);

    expect(check.status).toBe("mismatch");
    expect(check.detail).toContain("1.25");
    expect(check.detail).toContain("0.75");
    expect(report.ok).toBe(false);
  });

  test("a position we hold that the provider does not is reported", async () => {
    // The more dangerous direction. A closed position we still show tells the trader
    // they have exposure they do not have, and someone acting on that hedges nothing.
    const kit = harness({ positions: [] });
    kit.seedPosition({ provider_symbol: "ETHUSDT" });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.positionState);

    expect(check.status).toBe("mismatch");
    expect(check.detail).toContain("stored but not open at the provider");
    expect(check.detail).toContain("ETHUSDT|long");
  });

  test("a wrong side reads as one absent and one stale, and names both", async () => {
    // A consequence of keying on (symbol, side), which is the key `CONFLICT_KEYS.positions`
    // uses because a hedge-mode account can hold a long and a short on one market. Stated
    // here so the output is not a surprise: it is not one "side is wrong" line.
    const kit = harness({ positions: [openPosition({ side: "long" })] });
    kit.seedPosition({ side: "short" });

    const check = only((await kit.run()).checks, CHECK_NAMES.positionState);
    expect(check.status).toBe("mismatch");
    expect(check.detail).toContain("BTCUSDT|long");
    expect(check.detail).toContain("BTCUSDT|short");
  });

  test("an entry price is compared relatively, at the documented 5 basis points", async () => {
    // A weighted average the provider recomputes as the position is added to. An
    // absolute bound that suits a 60,000 BTC price is meaningless on a 0.4 forex quote,
    // so this branch passes `0` as the absolute bound and the price tolerance as the
    // relative one. Inside 5bp is agreement; outside it is not.
    const inside = harness({ positions: [openPosition({ entryPrice: 59_000 })] });
    inside.seedPosition({ entry_price: String(59_000 * (1 + DEFAULT_TOLERANCES.price)) });
    expect(only((await inside.run()).checks, CHECK_NAMES.positionState).status).toBe("ok");

    const outside = harness({ positions: [openPosition({ entryPrice: 59_000 })] });
    outside.seedPosition({ entry_price: "59500" });
    const check = only((await outside.run()).checks, CHECK_NAMES.positionState);
    expect(check.status).toBe("mismatch");
    expect(check.detail).toContain("entry");
  });

  test("an entry price neither side reports is not a mismatch", async () => {
    // A null entry is "not reported", not zero. Treating it as zero would report a
    // mismatch against every real price, on every account of every provider that omits it.
    const kit = harness({ positions: [openPosition({ entryPrice: null })] });
    kit.seedPosition({ entry_price: null });
    expect(only((await kit.run()).checks, CHECK_NAMES.positionState).status).toBe("ok");

    const oneSided = harness({ positions: [openPosition({ entryPrice: 59_000 })] });
    oneSided.seedPosition({ entry_price: "" });
    expect(only((await oneSided.run()).checks, CHECK_NAMES.positionState).status).toBe("ok");
  });

  test("a spot-only provider is skipped, never a mismatch", async () => {
    // A spot exchange has no position endpoint. Reporting that as `ok` would tell a
    // trader their positions were verified when no position was ever looked at, and
    // reporting it as a mismatch would put a permanent finding on every spot account.
    const kit = harness({
      capabilities: ALL_CAPABILITIES.filter((capability) => capability !== "positions"),
    });
    kit.seedPosition();

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.positionState);

    expect(check.status).toBe("skipped");
    expect(check.detail).toContain("positions");
    expect(report.ok).toBe(true);
  });

  test("a refused position read is a warning and does not cost the other checks", async () => {
    // A provider mid-incident serving a truncated position list is the case where
    // "the provider is right" stops being true, so this must never be a mismatch.
    const kit = harness({
      throws: { positions: new Error("418 I am a teapot") },
      balances: [wallet("USDT", 100)],
    });
    kit.seedPosition();
    kit.seedBalance("USDT", "100");

    const report = await kit.run();
    expect(only(report.checks, CHECK_NAMES.positionState).status).toBe("warning");
    // The balance comparison still happened, which is the point of not sharing a try block.
    expect(only(report.checks, CHECK_NAMES.balances).status).toBe("ok");
    expect(report.ok).toBe(true);
  });

  test("no positions either side is ok, and says so rather than reporting nothing", async () => {
    const kit = harness({ positions: [] });
    const check = only((await kit.run()).checks, CHECK_NAMES.positionState);
    expect(check.status).toBe("ok");
    expect(check.detail).toContain("no open positions");
  });

  test("a stored position with no symbol or side is not counted as a match", async () => {
    // The migration defaults several text columns to `''`. A row that cannot be keyed
    // must not silently satisfy a provider position.
    const kit = harness({ positions: [openPosition()] });
    kit.seedPosition({ provider_symbol: "" });

    const check = only((await kit.run()).checks, CHECK_NAMES.positionState);
    expect(check.status).toBe("mismatch");
    expect(check.detail).toContain("open at the provider but not stored");
  });
});

/* ------------------------------------------------------------------ */
/* 5. Balance discrepancies                                            */
/* ------------------------------------------------------------------ */

describe("check 5: balance discrepancies", () => {
  test("a disagreeing asset gets its own finding carrying its own figures", async () => {
    // `ReconciliationCheck.asset` is the difference between a report an operator can act
    // on and one they cannot. "Balances do not match" sends someone to compare thirty
    // assets by hand; "USDT: provider 12004.51, we hold 11998.02" is the answer.
    const kit = harness({ balances: [wallet("USDT", 12_004.51), wallet("BTC", 0.5)] });
    kit.seedBalance("USDT", "11998.02");
    kit.seedBalance("BTC", "0.5");

    const report = await kit.run();
    const summary = only(report.checks, CHECK_NAMES.balances);
    const findings = perAsset(report.checks);

    expect(summary.status).toBe("mismatch");
    expect(summary.expected).toBe(2);
    expect(summary.actual).toBe(1);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.asset).toBe("USDT");
    expect(findings[0]?.expected).toBe(12_004.51);
    expect(findings[0]?.actual).toBe(11_998.02);
    expect(report.ok).toBe(false);
  });

  test("a difference exactly at the tolerance is not a finding", async () => {
    // A cent, because brokers round to one. At the bound is inside it — otherwise every
    // account on a venue that rounds to the cent carries a permanent finding.
    const kit = harness({ balances: [wallet("USDT", 1_000)] });
    kit.seedBalance("USDT", String(1_000 + DEFAULT_TOLERANCES.balance));

    const report = await kit.run();
    expect(only(report.checks, CHECK_NAMES.balances).status).toBe("ok");
    expect(perAsset(report.checks)).toHaveLength(0);
  });

  test("the relative bound carries the tolerance at scale", async () => {
    // Absolute alone is wrong at scale: a cent is nothing against 900,000 USDT. A
    // difference of 0.5 on 900,000 is 5.6e-7 relative, inside the 1e-6 floor.
    const kit = harness({ balances: [wallet("USDT", 900_000)] });
    kit.seedBalance("USDT", "900000.5");
    expect(only((await kit.run()).checks, CHECK_NAMES.balances).status).toBe("ok");

    const wider = harness({ balances: [wallet("USDT", 900_000)] });
    wider.seedBalance("USDT", "899000");
    expect(only((await wider.run()).checks, CHECK_NAMES.balances).status).toBe("mismatch");
  });

  test("an asset the provider reports and we do not store at all is a mismatch", async () => {
    const kit = harness({ balances: [wallet("USDT", 500)] });

    const report = await kit.run();
    const findings = perAsset(report.checks);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.status).toBe("mismatch");
    expect(findings[0]?.actual).toBeNull();
    expect(findings[0]?.detail).toContain("no stored balance");
  });

  test("a dust residue the provider lists and we never wrote is not a finding", async () => {
    // Exchanges list 0.00000001 residues nobody asked for. A report full of noise is a
    // report nobody opens.
    const kit = harness({ balances: [wallet("SHIB", 0.000000001)] });
    const report = await kit.run();
    expect(only(report.checks, CHECK_NAMES.balances).status).toBe("ok");
    expect(perAsset(report.checks)).toHaveLength(0);
  });

  test("asset codes are matched case-insensitively", async () => {
    const kit = harness({ balances: [wallet("usdt", 500)] });
    kit.seedBalance("USDT", "500");
    expect(only((await kit.run()).checks, CHECK_NAMES.balances).status).toBe("ok");
  });

  test("a numeric(38,18) total is compared, not rejected for its length", async () => {
    // The precision `toDecimal` loses is ~1e-16 relative, four orders of magnitude below
    // the loosest bound here, so the comparison still holds. What must not happen is the
    // string being rejected: a null total is treated as "no balance stored", which is
    // reported as a mismatch against a real provider figure — a finding manufactured by
    // the parser on the most ordinary column shape in the schema.
    const kit = harness({ balances: [wallet("USDT", 1234.567890123457)] });
    kit.seedBalance("USDT", "1234.567890123456789000");
    const report = await kit.run();
    expect(only(report.checks, CHECK_NAMES.balances).status).toBe("ok");
    expect(perAsset(report.checks)).toHaveLength(0);
  });

  test("a stored total that will not parse is reported, not read as zero", async () => {
    const kit = harness({ balances: [wallet("USDT", 500)] });
    kit.seedBalance("USDT", "12,004.51");

    const findings = perAsset((await kit.run()).checks);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.actual).toBeNull();
  });

  test("MetaTrader, which reports no per-asset list, is skipped", async () => {
    const kit = harness({
      capabilities: ALL_CAPABILITIES.filter((capability) => capability !== "balances"),
    });
    kit.seedBalance("USD", "10000");

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.balances);
    expect(check.status).toBe("skipped");
    expect(check.detail).toContain("balances");
    expect(report.ok).toBe(true);
  });

  test("a refused balance read is a single warning, not one per asset", async () => {
    const kit = harness({ throws: { balances: new Error("451 Unavailable") } });
    kit.seedBalance("USDT", "500");

    const report = await kit.run();
    expect(only(report.checks, CHECK_NAMES.balances).status).toBe("warning");
    expect(perAsset(report.checks)).toHaveLength(0);
  });

  test("a stored balance the provider has stopped listing is reported", async () => {
    // The mirror of the stale-position case in check 4, and dangerous for the same
    // reason: we are showing a trader money the exchange does not say they have. The
    // dust exemption this check documents is specifically about assets stored as a
    // *genuine zero* — exchanges drop empty wallets from the response — so the zero
    // tolerance is the right filter, not the absence of the comparison.
    const kit = harness({ balances: [wallet("BTC", 0.5)] });
    kit.seedBalance("BTC", "0.5");
    kit.seedBalance("USDT", "5000");

    const report = await kit.run();
    const findings = perAsset(report.checks);

    expect(findings).toHaveLength(1);
    expect(findings[0]?.asset).toBe("USDT");
    expect(findings[0]?.status).toBe("mismatch");
    expect(findings[0]?.expected).toBeNull();
    expect(findings[0]?.actual).toBe(5_000);
    expect(report.ok).toBe(false);
  });

  test("a stored dust residue the provider has dropped is not reported", async () => {
    // The bound on the test above. Flagging this would put a permanent finding on every
    // account that ever held a dust balance, which is most of them.
    const kit = harness({ balances: [wallet("BTC", 0.5)] });
    kit.seedBalance("BTC", "0.5");
    kit.seedBalance("SHIB", "0.000000001");
    kit.seedBalance("DOGE", "0");

    const report = await kit.run();
    expect(perAsset(report.checks)).toHaveLength(0);
    expect(only(report.checks, CHECK_NAMES.balances).status).toBe("ok");
  });
});

/* ------------------------------------------------------------------ */
/* 6. Partially completed synchronisation                              */
/* ------------------------------------------------------------------ */

/** The capabilities that leave a cursor, for an adapter serving only these two. */
const CURSORED: Capability[] = ["orders", "executions"];
const TWO_CURSORS: Capability[] = ["spot", "orders", "executions", "positions", "balances"];

describe("check 6: partially completed synchronisation", () => {
  test("every capability backfilled to its horizon, with a finished job, is ok", async () => {
    const kit = harness({ capabilities: TWO_CURSORS });
    for (const capability of CURSORED) kit.seedCursor(capability);
    kit.seedJob();

    const check = only((await kit.run()).checks, CHECK_NAMES.partialSync);
    expect(check.status).toBe("ok");
    expect(check.expected).toBe(2);
    expect(check.actual).toBe(2);
  });

  test("a capability never synced is a warning, not a mismatch", async () => {
    // A connection whose first sync is queued is in exactly this state and nothing is
    // wrong with it.
    const kit = harness({ capabilities: TWO_CURSORS });
    kit.seedCursor("executions");
    kit.seedJob({ [JOB_COLUMNS.status]: "queued", [JOB_COLUMNS.startedAt]: null });

    const check = only((await kit.run()).checks, CHECK_NAMES.partialSync);
    expect(check.status).toBe("warning");
    expect(check.detail).toContain("never synced: orders");
  });

  test("a backfill still walking, with a live lease behind it, is a warning", async () => {
    // A sync in progress is not a problem and must not be reported as one.
    const kit = harness({ capabilities: TWO_CURSORS });
    for (const capability of CURSORED) kit.seedCursor(capability, { completed_at: null });
    kit.seedJob({
      [JOB_COLUMNS.status]: "running",
      [JOB_COLUMNS.finishedAt]: null,
      [JOB_COLUMNS.lockedUntil]: new Date(kit.clock.now() + 60_000).toISOString(),
    });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.partialSync);
    expect(check.status).toBe("warning");
    expect(check.detail).toContain("not yet at its horizon");
    expect(report.ok).toBe(true);
  });

  test("the same backfill with no job behind it is a mismatch", async () => {
    // Nothing is going to finish it, which is the whole difference.
    const kit = harness({ capabilities: TWO_CURSORS });
    for (const capability of CURSORED) kit.seedCursor(capability, { completed_at: null });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.partialSync);
    expect(check.status).toBe("mismatch");
    expect(check.detail).toContain("nothing is going to resume it");
    expect(report.ok).toBe(false);
  });

  test("a running job whose lease has lapsed is a corpse, not a worker", async () => {
    // `sync/jobs.ts` leases work precisely because an Edge Function killed by its
    // wall-clock limit never gets to write a status. A `running` row whose lease has
    // gone is that, and the window it was halfway through is unfinished.
    const kit = harness({ capabilities: TWO_CURSORS });
    for (const capability of CURSORED) kit.seedCursor(capability);
    kit.seedJob({
      [JOB_COLUMNS.status]: "running",
      [JOB_COLUMNS.finishedAt]: null,
      [JOB_COLUMNS.lockedUntil]: new Date(kit.clock.now() - 60_000).toISOString(),
    });

    const check = only((await kit.run()).checks, CHECK_NAMES.partialSync);
    expect(check.status).toBe("mismatch");
    expect(check.detail).toContain("job-1");
  });

  test("a job waiting out its backoff is not reported as having died", async () => {
    // THE FALSE MISMATCH. `sync/backoff.ts` writes a *retryable* failure as
    // `status: 'failed'` with `locked_until` pushed out by the ladder, `attempts`
    // incremented and `finished_at` NULL — its own comment says "null on a retry and set
    // on a dead letter". So a Binance 503 thirty seconds ago leaves exactly this row, and
    // it is the most ordinary state in the queue. A predicate that only treats `queued`
    // and live-leased `running` as healthy classifies it as "started and never recorded
    // an end", which turns every transient provider hiccup into a red reconciliation
    // report claiming a job died mid-window. That is the healthy retry ladder being
    // reported as data loss.
    const kit = harness({ capabilities: TWO_CURSORS });
    for (const capability of CURSORED) kit.seedCursor(capability);
    kit.seedJob({
      [JOB_COLUMNS.status]: "failed",
      [JOB_COLUMNS.attempts]: 2,
      [JOB_COLUMNS.finishedAt]: null,
      [JOB_COLUMNS.lockedUntil]: new Date(kit.clock.now() + 90_000).toISOString(),
      [JOB_COLUMNS.error]: "Binance returned 503 Service Unavailable.",
    });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.partialSync);

    expect(check.status).toBe("ok");
    expect(report.ok).toBe(true);
  });

  test("a job whose backoff has elapsed is still not a corpse", async () => {
    // The retry is due and the next tick will claim it — `isRunnable` in the queue counts
    // `failed` with attempts left as claimable for exactly this reason. Between the delay
    // elapsing and a worker arriving there is a gap of up to one cron interval, and an
    // audit landing in that gap must not call it lost.
    const kit = harness({ capabilities: TWO_CURSORS });
    for (const capability of CURSORED) kit.seedCursor(capability);
    kit.seedJob({
      [JOB_COLUMNS.status]: "failed",
      [JOB_COLUMNS.attempts]: 2,
      [JOB_COLUMNS.finishedAt]: null,
      [JOB_COLUMNS.lockedUntil]: new Date(kit.clock.now() - 1_000).toISOString(),
    });

    expect(only((await kit.run()).checks, CHECK_NAMES.partialSync).status).toBe("ok");
  });

  test("a dead-lettered job is reported, even though it recorded an end", async () => {
    // The other half of the same bug. A job at the attempts cap is what `claimJobs` will
    // never reclaim, so it is the one job state that certainly means "this window stopped
    // and nothing will resume it" — and it is the only one worth a mismatch. `jobs.ts`
    // writes `finished_at` on it, so a started-and-never-finished predicate cannot see
    // it: the check was blind to the failure it exists to find and loud about the one it
    // should ignore.
    const kit = harness({ capabilities: TWO_CURSORS });
    for (const capability of CURSORED) kit.seedCursor(capability);
    kit.seedJob({
      [JOB_COLUMNS.status]: "failed",
      [JOB_COLUMNS.attempts]: JOB_BACKOFF.maxAttempts,
      [JOB_COLUMNS.finishedAt]: INSIDE,
      [JOB_COLUMNS.lockedUntil]: INSIDE,
      [JOB_COLUMNS.error]: "Binance rejected the credential: API-key format invalid.",
    });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.partialSync);

    expect(check.status).toBe("mismatch");
    expect(check.detail).toContain("job-1");
    expect(report.ok).toBe(false);
  });

  test("a cursor claiming ground whose rows never landed is a mismatch", async () => {
    // The worst case in the file. Every future window is measured from that cursor, so no
    // later run will ever look there again. This is the failure the write-then-commit
    // ordering in `cursor.ts` exists to prevent, and finding one means it was broken.
    const kit = harness({
      capabilities: TWO_CURSORS,
      fills: [{ items: [fill({ externalId: "f-1" })], done: true }],
    });
    kit.seedCursor("orders");
    kit.seedCursor("executions", { [CURSOR_COLUMNS.rows]: 0 });
    kit.seedJob();

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.partialSync);
    expect(check.status).toBe("mismatch");
    expect(check.detail).toContain("rows never landed");
    expect(report.ok).toBe(false);
  });

  test("a cursor with zero rows over a genuinely empty window is ok", async () => {
    // A brand-new account that has traded nothing has a cursor with zero rows written and
    // a `completed_at`. Flagging that would flag every account that has not traded yet.
    const kit = harness({ capabilities: TWO_CURSORS, fills: [{ items: [], done: true }] });
    for (const capability of CURSORED) {
      kit.seedCursor(capability, { [CURSOR_COLUMNS.rows]: 0 });
    }
    kit.seedJob();

    expect(only((await kit.run()).checks, CHECK_NAMES.partialSync).status).toBe("ok");
  });

  test("a cursor short of the audited window is not accused of overreaching", async () => {
    // It claimed nothing about the period in question, so there is nothing to contradict.
    const kit = harness({
      capabilities: TWO_CURSORS,
      fills: [{ items: [fill()], done: true }],
    });
    kit.seedCursor("orders");
    kit.seedCursor("executions", { [CURSOR_COLUMNS.rows]: 0, [CURSOR_COLUMNS.windowTo]: BEFORE });
    kit.seedJob();

    const check = only((await kit.run()).checks, CHECK_NAMES.partialSync);
    expect(check.detail ?? "").not.toContain("rows never landed");
    expect(check.status).toBe("ok");
  });

  test("a provider serving no paged history is skipped", async () => {
    // Positions and balances are snapshots, overwritten wholesale on every sync. They
    // have no notion of partial progress, so asserting on a cursor for them would put a
    // permanent finding on every account of a snapshot-only provider.
    const kit = harness({ capabilities: ["spot", "positions", "balances"] });

    const report = await kit.run();
    const check = only(report.checks, CHECK_NAMES.partialSync);
    expect(check.status).toBe("skipped");
    expect(check.detail).toContain("historicalBackfill");
    expect(report.ok).toBe(true);
  });

  test("another trader's job is not evidence about this account", async () => {
    // `readJobEvidence` filters on owner and account. A job belonging to someone else, or
    // to another of this trader's accounts, must not make this account look healthy.
    const kit = harness({ capabilities: TWO_CURSORS });
    for (const capability of CURSORED) kit.seedCursor(capability, { completed_at: null });
    kit.seedJob({
      [JOB_COLUMNS.id]: "job-elsewhere",
      [JOB_COLUMNS.accountId]: "acct-row-2",
      [JOB_COLUMNS.status]: "running",
      [JOB_COLUMNS.finishedAt]: null,
      [JOB_COLUMNS.lockedUntil]: new Date(kit.clock.now() + 60_000).toISOString(),
    });

    const check = only((await kit.run()).checks, CHECK_NAMES.partialSync);
    expect(check.status).toBe("mismatch");
    expect(check.detail).toContain("nothing is going to resume it");
  });

  test("the rows-never-landed test is executions-only, deliberately", async () => {
    // LEAD 2, ARGUED RATHER THAN "FIXED". Claiming a cursor recorded progress over ground
    // whose rows never landed needs independent evidence that the ground *had* rows, and
    // the audit only buys that evidence for executions — one paginated provider walk,
    // shared with check 1. An `orders` cursor in the same state is genuinely
    // indistinguishable, from what this audit holds, from an account that placed no orders
    // that week; the same goes for the four transaction capabilities. Extending the test
    // would mean five more paginated walks per audit, against the rate-limit discipline the
    // rest of the file is built around, or an inference from fills to orders that is wrong
    // on any venue whose order history is keyed on placement rather than update — a false
    // positive on the most severe finding in the report.
    //
    // So the bound is real and is asserted here rather than left to be discovered. What
    // check 6 still catches for every capability is the cursor never written, the backfill
    // short of its horizon, and the job that stopped.
    const kit = harness({
      capabilities: TWO_CURSORS,
      fills: [{ items: [fill()], done: true }],
    });
    kit.seedCursor("executions");
    kit.seedCursor("orders", { [CURSOR_COLUMNS.rows]: 0 });
    kit.seedJob();

    const check = only((await kit.run()).checks, CHECK_NAMES.partialSync);
    expect(check.status).toBe("ok");
    expect(check.detail).not.toContain("rows never landed");
  });
});

/* ------------------------------------------------------------------ */
/* summarise                                                           */
/* ------------------------------------------------------------------ */

const stub = (status: ReconciliationCheck["status"], name = "x"): ReconciliationCheck => ({
  name,
  status,
  detail: "",
  expected: null,
  actual: null,
});

describe("summarise", () => {
  test("its counts are the array's counts, always", () => {
    // The one property that must hold whatever the report contains: a summary that says
    // "two discrepancies" over three mismatching cards, or the reverse, is worse than no
    // summary, because a reader who spots the disagreement cannot tell which half to
    // believe. Asserted over every mix rather than one example.
    const statuses = ["ok", "warning", "mismatch", "skipped"] as const;
    for (const mismatches of [0, 1, 3]) {
      for (const warnings of [0, 1, 2]) {
        for (const skips of [0, 1, 4]) {
          const checks = [
            ...Array.from({ length: mismatches }, () => stub("mismatch")),
            ...Array.from({ length: warnings }, () => stub("warning")),
            ...Array.from({ length: skips }, () => stub("skipped")),
            stub("ok"),
          ];
          const line = summarise(checks);
          for (const status of statuses) {
            const actual = checks.filter((check) => check.status === status).length;
            // Every number the sentence prints has to be a count of the array it was
            // handed. Where the sentence names a figure, it names this one.
            if (status === "mismatch" && actual > 0)
              expect(line).toContain(`${actual} discrepancy`);
            if (status === "warning" && actual > 0) {
              // The warning count surfaces in two different clauses depending on whether
              // discrepancies crowded it out, and both have to carry the real number.
              expect(line).toContain(
                mismatches > 0 ? `plus ${actual} thing(s)` : `${actual} check(s) came back`,
              );
            }
            if (status === "skipped" && actual > 0) {
              expect(line).toContain(`${actual} check(s) could not run`);
            }
          }
        }
      }
    }
  });

  test("a skip is reported as unanswerable, never as agreement", () => {
    // The distinction the whole capability system exists to preserve. A spot-only venue
    // skips positions; if that read as "matches the provider" the trader would be told
    // their position state was verified when it was never looked at.
    const line = summarise([stub("ok"), stub("skipped"), stub("skipped")]);
    expect(line).toContain(
      "2 check(s) could not run because the provider does not expose the data",
    );
    // And the passes count is the passes, not the array length: 1 here, not 3.
    expect(line).toContain("all 1 check(s)");
  });

  test("warnings do not read as discrepancies", () => {
    // A rate-limited positions endpoint is a warning. It must not be summarised as our
    // data disagreeing with the exchange, because that is a different and much more
    // alarming claim.
    const line = summarise([stub("ok"), stub("warning")]);
    expect(line).toContain("No discrepancies");
    expect(line).toContain("1 check(s) came back inconclusive");
  });

  test("a mismatch summary says nothing was changed", () => {
    // Reconciliation is read-only and the sentence has to say so, because a trader
    // reading "3 discrepancies found" will otherwise assume something was corrected.
    const line = summarise([stub("mismatch"), stub("mismatch"), stub("mismatch"), stub("warning")]);
    expect(line).toContain("3 discrepancy(ies)");
    expect(line).toContain("plus 1 thing(s) worth a look");
    expect(line).toContain("Nothing has been changed");
  });

  test("an empty report does not claim agreement it cannot have", () => {
    // Degenerate, but reachable if every check were to throw at once. `all 0 check(s)`
    // is honest; a bare "everything matches" would not be.
    expect(summarise([])).toContain("all 0 check(s)");
  });

  test("the report's own summary agrees with the report's own checks", async () => {
    // The property above, asserted end to end rather than on hand-built stubs, on the
    // one shape that produces several mismatch entries from a single check:
    // `checkBalances` returns a summary card plus one card per disagreeing asset, so two
    // bad assets put three `mismatch` entries in the array. The sentence must count
    // entries, which is what a reader counts.
    const kit = harness({
      capabilities: ALL_CAPABILITIES,
      balances: [wallet("BTC", 1), wallet("ETH", 5)],
    });
    kit.seedBalance("BTC", "9");
    kit.seedBalance("ETH", "9");
    kit.seedCursor("executions");
    kit.seedCursor("orders");

    const report = await kit.run();
    const entries = report.checks.filter((check) => check.status === "mismatch").length;
    expect(entries).toBe(3);
    expect(report.summary).toContain(`${entries} discrepancy(ies)`);
    expect(report.ok).toBe(false);
  });

  test("ok tracks the mismatch entries and nothing else", async () => {
    // A report whose `ok` flag disagreed with its own summary line would be worse than
    // either alone. Skips must leave `ok` true: a spot venue with no position endpoint
    // has not been shown to be out of sync, and the summary must say the two questions
    // went unasked rather than counting them as passes.
    const kit = harness({ capabilities: ["spot", "orders", "executions"] });
    kit.seedCursor("executions");
    kit.seedCursor("orders");

    const report = await kit.run();
    expect(report.checks.filter((check) => check.status === "mismatch")).toHaveLength(0);
    expect(report.ok).toBe(true);
    expect(report.checks.filter((check) => check.status === "skipped")).toHaveLength(2);
    expect(report.summary).toContain("all 4 check(s) that could be made");
    expect(report.summary).toContain("2 check(s) could not run");
  });

  test("a warning leaves ok true and is never counted as a discrepancy", async () => {
    // A rate-limited or 500-ing endpoint is the commonest thing that happens to this
    // module in production, and it must not be reported as our data disagreeing with the
    // exchange. `ok` stays true; the sentence leads with "No discrepancies".
    // `TWO_CURSORS` rather than every capability, because an adapter that declares
    // `transactions` and has no transactions cursor yet earns a second, legitimate
    // warning of its own, and this test is about one warning in isolation.
    const kit = harness({
      capabilities: TWO_CURSORS,
      throws: { positions: new Error("429 too many requests") },
    });
    kit.seedCursor("executions");
    kit.seedCursor("orders");

    const report = await kit.run();
    expect(report.checks.filter((check) => check.status === "mismatch")).toHaveLength(0);
    expect(only(report.checks, CHECK_NAMES.positionState).status).toBe("warning");
    expect(report.ok).toBe(true);
    expect(report.summary).toContain("No discrepancies");
    expect(report.summary).toContain("1 check(s) came back inconclusive");
  });
});

/* ------------------------------------------------------------------ */
/* Invariants                                                          */
/* ------------------------------------------------------------------ */

const SOURCE = readFileSync(
  fileURLToPath(
    new URL("../../supabase/functions/integrations/sync/reconcile.ts", import.meta.url),
  ),
  "utf8",
);

describe("invariants", () => {
  test("reconciling writes nothing, on a clean account or a broken one", async () => {
    // The premise the feature is sold on: you can run this against a live account
    // without risk, because it only looks. A reconciler that "helpfully" corrected a
    // balance would be an unaudited write path into money columns, and the trader would
    // have no record of what it changed. Asserted on a deliberately filthy account, so
    // that every branch that might be tempted to repair something is taken.
    const kit = harness({
      capabilities: ALL_CAPABILITIES,
      fills: [{ items: [fill({ externalId: "not-stored" })], done: true }],
      positions: [openPosition({ quantity: 3, entryPrice: 100 })],
      balances: [wallet("BTC", 1)],
    });
    kit.seedExecution({ external_id: "dupe" });
    kit.seedExecution({ external_id: "dupe" });
    kit.seedOrder();
    kit.seedPosition({ quantity: "1" });
    kit.seedPosition({ provider_symbol: "ETHUSDT" });
    kit.seedBalance("BTC", "9");
    kit.seedBalance("XRP", "500");
    kit.seedCursor("executions", { [CURSOR_COLUMNS.rows]: 0 });
    kit.seedJob({ [JOB_COLUMNS.status]: "running" });

    const before = JSON.stringify(
      Object.values(TABLES).map((table) => [table, kit.store.rows(table)]),
    );
    const report = await kit.run();
    // Something must actually have been found, or this asserts nothing.
    expect(report.ok).toBe(false);

    // Every operation the repository saw, in order, and not one of them mutates.
    for (const operation of kit.store.operations) {
      expect(operation).toMatch(/^(select|count) /);
    }
    expect(kit.store.operations.length).toBeGreaterThan(0);
    // And the rows themselves are byte-identical afterwards, which catches a write that
    // went around the recorded operations — an in-place edit of a returned row object,
    // say, which `select` would have logged as a read.
    expect(
      JSON.stringify(Object.values(TABLES).map((table) => [table, kit.store.rows(table)])),
    ).toBe(before);
  });

  test("reconciling never escalates to the service role", async () => {
    // Reads happen through the caller's scoped client, so RLS is what stops account A's
    // audit reading account B. A service-role read here would be a tenancy hole that no
    // amount of correct arithmetic downstream could close.
    const kit = harness({ capabilities: ALL_CAPABILITIES });
    kit.seedCursor("executions");
    await kit.run();
    expect(kit.store.serviceCalls).toBe(0);
  });

  test("every read is scoped to the audited account", async () => {
    // The scope is the second half of the same guarantee, and it is cheap to assert
    // because the double records what it was asked for. A check that forgot the filter
    // would compare our whole database against one account's provider response and
    // report a spectacular fictional discrepancy.
    const kit = harness({ capabilities: ALL_CAPABILITIES });
    // A second account's rows, in every table the audit touches, all of which would show
    // up as findings if any read leaked past the scope.
    for (const table of [TABLES.executions, TABLES.orders, TABLES.positions, TABLES.balances]) {
      kit.store.seed(table, [{ id: `other-${table}`, owner_id: "bob", account_id: "acct-row-2" }]);
    }
    kit.seedCursor("executions");

    const report = await kit.run();
    expect(report.checks.filter((check) => check.status === "mismatch")).toHaveLength(0);
  });

  test("the module never branches on which provider it is auditing", () => {
    // The guarantee reconciliation exists to make is that all providers are judged by the
    // same standard. The moment this file grows `if (providerId === "binance")` that
    // guarantee becomes per-provider folklore, and the venue with the fiddliest quirks
    // gets the weakest audit. Provider-specific knowledge belongs in the adapter and in
    // its declared capabilities, which is the seam this whole suite drives.
    for (const pattern of [
      /providerId\s*[=!]==?/,
      /descriptor\.id\s*[=!]==?/,
      /\.id\s*===\s*["'`]/,
      /["'`](binance|bybit|okx|kraken|coinbase|kucoin|bitget|mt4|mt5|metatrader)["'`]/i,
      /switch\s*\(\s*[\w.]*provider/i,
    ]) {
      expect(SOURCE).not.toMatch(pattern);
    }
  });

  test("the module names capabilities rather than venues", () => {
    // The positive half of the same invariant: it is not enough that provider names are
    // absent, the dispatch has to be going through the capability seam instead. If this
    // ever stops holding, the test above has been satisfied by some other means — a
    // config lookup keyed on provider id, say, which no regex above would catch.
    const gates = SOURCE.match(/canServe\(/g) ?? [];
    expect(gates.length).toBeGreaterThanOrEqual(4);
    // One gate per capability-gated read, and the capability is named as a literal so
    // that the compiler checks it against the `Capability` union.
    for (const capability of ["orders", "executions", "positions", "balances"]) {
      expect(SOURCE).toContain(`canServe(adapter, "${capability}")`);
    }
  });
});
