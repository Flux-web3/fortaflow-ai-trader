/**
 * Reading where a capability has reached — the read half of the machinery that decides
 * which days the next sync asks the provider for.
 *
 * This is the highest-stakes file in the sync engine and the reason is worth stating
 * once: every duplicate trade and every missing trade in the product comes from a
 * cursor that was believed when it should not have been. A cursor read as "synced" when
 * nothing was ever written makes a first sync read three days instead of two years, and
 * the missing history is never fetched by any later run, because every subsequent window
 * is measured from the same wrong position. A cursor read as "complete" when a backfill
 * died on page forty makes the reconciler report a healthy account.
 *
 * So the assertions below are all about the distinctions this module has to keep: never
 * synced versus synced and empty, reached versus completed, a stored value versus an
 * absent one, and one trader's row versus another's.
 *
 * The repo double is local to this file and typed against `repo/port.ts` rather than
 * imported from `tests/support/`, which keeps it honest in one specific way: every
 * method the read path is not supposed to touch throws, so a change that made
 * `readCursor` write, count or claim anything fails here by name.
 */

import { describe, expect, test } from "bun:test";

import { fakeClock } from "../support/clock.ts";
import type {
  Row,
  ScopedRepo,
  UpsertResult,
  Where,
} from "../../supabase/functions/integrations/repo/port.ts";
import {
  CONFLICT_KEYS,
  CURSOR_COLUMNS,
  TABLES,
} from "../../supabase/functions/integrations/repo/tables.ts";
import {
  DAY_MS,
  FIRST_SYNC_DAYS,
  RESYNC_OVERLAP_DAYS,
  readCursor,
  readCursors,
} from "../../supabase/functions/integrations/sync/cursor.ts";

const OWNER = "user-1";
const ACCOUNT = "acct-1";

/** Column equality, which is the whole of the filtering this read path needs. */
const matches = (row: Row, where: Where): boolean =>
  Object.entries(where).every(([column, value]) => row[column] === value);

/**
 * A scoped handle over a fixed set of cursor rows.
 *
 * Only `select` and `selectOne` are implemented. Everything else on the port throws,
 * because a read that reached for `upsert` or `setCursor` would be writing during a
 * read — and it records the filters it was given, so the tenancy of the query is
 * assertable rather than assumed.
 */
class StoredCursors implements ScopedRepo {
  readonly owner: string;
  readonly selects: Array<{ table: string; where: Where }> = [];
  readonly #rows: Row[];

  constructor(owner: string, rows: Row[]) {
    this.owner = owner;
    this.#rows = rows;
  }

  select(table: string, where: Where = {}): Promise<Row[]> {
    return Promise.resolve(this.#candidates(table, where));
  }

  selectOne(table: string, where: Where = {}): Promise<Row | undefined> {
    return Promise.resolve(this.#candidates(table, where)[0]);
  }

  count(): Promise<number> {
    return this.#unreached("count");
  }
  insert(): Promise<Row> {
    return this.#unreached("insert");
  }
  upsert(): Promise<UpsertResult> {
    return this.#unreached("upsert");
  }
  update(): Promise<number> {
    return this.#unreached("update");
  }
  delete(): Promise<number> {
    return this.#unreached("delete");
  }
  cursor(): Promise<string | undefined> {
    return this.#unreached("cursor");
  }
  setCursor(): Promise<void> {
    return this.#unreached("setCursor");
  }
  clearCursor(): Promise<void> {
    return this.#unreached("clearCursor");
  }
  disconnectConnection(): Promise<undefined> {
    return this.#unreached("disconnectConnection");
  }
  purgeConnection(): Promise<boolean> {
    return this.#unreached("purgeConnection");
  }

  #candidates(table: string, where: Where): Row[] {
    if (table !== TABLES.cursors) {
      throw new Error(`the cursor read asked for "${table}" rather than the cursors table.`);
    }
    this.selects.push({ table, where });
    return this.#rows.filter((row) => matches(row, where));
  }

  #unreached(method: string): never {
    throw new Error(`the cursor read path reached ${method}(), which it must never touch.`);
  }
}

/** Monday 2026-01-05T09:00:00.000Z. Every instant below is derived from this one. */
const clock = fakeClock();

/** An instant relative to the fake clock, so that no test reads the wall clock. */
const isoAgo = (ms: number): string => new Date(clock.now() - ms).toISOString();

/**
 * A stored cursor row in the column names the table uses.
 *
 * `capability` is checked for presence rather than defaulted with `??`, because a row
 * whose capability is explicitly null is one of the cases under test.
 */
const cursorRow = (
  fields: {
    user?: string;
    account?: string;
    capability?: unknown;
    cursor?: unknown;
    reachedAt?: unknown;
    completedAt?: unknown;
    windowFrom?: unknown;
    windowTo?: unknown;
    rows?: unknown;
  } = {},
): Row => ({
  [CURSOR_COLUMNS.userId]: fields.user ?? OWNER,
  [CURSOR_COLUMNS.accountId]: fields.account ?? ACCOUNT,
  [CURSOR_COLUMNS.capability]: "capability" in fields ? fields.capability : "executions",
  [CURSOR_COLUMNS.cursor]: fields.cursor ?? null,
  [CURSOR_COLUMNS.reachedAt]: fields.reachedAt ?? null,
  [CURSOR_COLUMNS.completedAt]: fields.completedAt ?? null,
  [CURSOR_COLUMNS.windowFrom]: fields.windowFrom ?? null,
  [CURSOR_COLUMNS.windowTo]: fields.windowTo ?? null,
  [CURSOR_COLUMNS.rows]: fields.rows ?? null,
});

/** One stored row, read back as the engine would read it. */
const readOne = (row: Row) => readCursor(new StoredCursors(OWNER, [row]), ACCOUNT, "executions");

describe("never synced is not the same as synced and empty", () => {
  test("a capability with no row reads back undefined rather than a zeroed state", async () => {
    const repo = new StoredCursors(OWNER, []);
    // This is what makes a first sync reach the horizon. A zeroed state here would look
    // like "synced, found nothing", the window would be drawn as an incremental one, and
    // two years of history would never be requested by this or any later run.
    expect(await readCursor(repo, ACCOUNT, "executions")).toBeUndefined();
  });

  test("a quiet account has a real cursor state with nothing in it", async () => {
    const state = await readOne(
      cursorRow({ reachedAt: clock.iso(), completedAt: clock.iso(), rows: 0 }),
    );
    // Two years of no trades is a finished backfill, not an absent one. Collapsing the
    // two would make every quiet account re-read two years of nothing on every tick.
    expect(state).not.toBeUndefined();
    expect(state?.rows).toBe(0);
    expect(state?.completedAt).toBe("2026-01-05T09:00:00.000Z");
    expect(state?.cursor).toBeNull();
  });
});

describe("a cursor never claims progress the run did not make", () => {
  test("an interrupted backfill reads back reached but not completed", async () => {
    const state = await readOne(
      cursorRow({
        cursor: "page-40",
        reachedAt: isoAgo(60 * 60 * 1000),
        completedAt: null,
        rows: 4_000,
        windowFrom: isoAgo(FIRST_SYNC_DAYS * DAY_MS),
        windowTo: clock.iso(),
      }),
    );

    // Four thousand rows written and the horizon not reached. `completedAt` staying null
    // is the single fact reconciliation depends on: a capability in scope with no
    // completion is one of the discrepancies it is required to find, and a read that
    // inferred completion from "it has a cursor" would hide every dead backfill.
    expect(state?.completedAt).toBeNull();
    expect(state?.cursor).toBe("page-40");
    expect(state?.reachedAt).toBe("2026-01-05T08:00:00.000Z");
    expect(state?.rows).toBe(4_000);
  });

  test("an absent reached-at is not silently replaced with now", async () => {
    const state = await readOne(cursorRow({ cursor: "page-1", reachedAt: null }));
    // A read that defaulted this to the current instant would report a run as having
    // reached today, and the next incremental window would start from a day nothing was
    // ever written for.
    expect(state?.reachedAt).toBeNull();
  });

  test("a timestamp stored as an empty string is not a timestamp", async () => {
    const state = await readOne(cursorRow({ cursor: "", reachedAt: "", completedAt: "" }));
    // An empty string is a string, so a truthiness check on the raw column would pass it
    // through to a window planner, which would parse it as an invalid date and draw a
    // window of NaN. Null is the honest answer.
    expect(state?.cursor).toBeNull();
    expect(state?.reachedAt).toBeNull();
    expect(state?.completedAt).toBeNull();
  });

  test("a row count that arrives from PostgREST as a string is read as a number", async () => {
    // Postgres returns `numeric` as a string through PostgREST, and `Number(null)` is
    // zero. The habit of parsing explicitly is cheap here and load-bearing on a balance,
    // where an absent value read as zero manufactures a discrepancy out of nothing.
    const cases: Array<[unknown, number]> = [
      ["1234", 1_234],
      [12, 12],
      [null, 0],
      ["", 0],
      ["   ", 0],
      ["n/a", 0],
    ];
    for (const [stored, expected] of cases) {
      const state = await readOne(cursorRow({ rows: stored }));
      expect(state?.rows).toBe(expected);
    }
  });
});

describe("whose cursor it is", () => {
  test("a cursor is identified by owner, account and capability together", async () => {
    const repo = new StoredCursors(OWNER, [
      cursorRow({ cursor: "mine" }),
      cursorRow({ account: "acct-2", cursor: "another-account" }),
      cursorRow({ user: "user-2", cursor: "another-trader" }),
      cursorRow({ capability: "orders", cursor: "another-capability" }),
    ]);

    const state = await readCursor(repo, ACCOUNT, "executions");
    // Any two of the three would match one of the decoys. Reading another trader's
    // position would sync their window into this account's rows.
    expect(state?.cursor).toBe("mine");
    expect(repo.selects[0]?.where).toEqual({
      [CURSOR_COLUMNS.userId]: OWNER,
      [CURSOR_COLUMNS.accountId]: ACCOUNT,
      [CURSOR_COLUMNS.capability]: "executions",
    });
  });

  test("the owner comes from the handle rather than from an argument", async () => {
    // The scope is the handle's, so a caller cannot ask for a cursor as somebody else.
    const repo = new StoredCursors("user-2", [
      cursorRow({ cursor: "mine" }),
      cursorRow({ user: "user-2", cursor: "theirs" }),
    ]);
    const state = await readCursor(repo, ACCOUNT, "executions");
    expect(state?.cursor).toBe("theirs");
  });
});

describe("every capability at once", () => {
  test("readCursors keys each capability and takes one round trip", async () => {
    const repo = new StoredCursors(OWNER, [
      cursorRow({ capability: "executions", cursor: "exec-40", rows: "900" }),
      cursorRow({ capability: "orders", cursor: "order-12", completedAt: clock.iso() }),
      cursorRow({ capability: "balances", cursor: null, rows: 3 }),
      cursorRow({ capability: "positions", account: "acct-2", cursor: "not-this-account" }),
      cursorRow({ capability: "positions", user: "user-2", cursor: "not-this-trader" }),
    ]);

    const found = await readCursors(repo, ACCOUNT);

    expect([...found.keys()].sort()).toEqual(["balances", "executions", "orders"]);
    expect(found.get("executions")?.cursor).toBe("exec-40");
    expect(found.get("executions")?.rows).toBe(900);
    expect(found.get("orders")?.completedAt).toBe("2026-01-05T09:00:00.000Z");
    expect(found.get("balances")?.cursor).toBeNull();
    // One query for the account, not one per capability: the reconciler reads all of
    // these on every tick and an N+1 here is a per-capability round trip inside a
    // function with a wall-clock limit.
    expect(repo.selects).toHaveLength(1);
    expect(repo.selects[0]?.where).toEqual({
      [CURSOR_COLUMNS.userId]: OWNER,
      [CURSOR_COLUMNS.accountId]: ACCOUNT,
    });
  });

  test("a row with no capability is skipped rather than keyed under nothing", async () => {
    const repo = new StoredCursors(OWNER, [
      cursorRow({ capability: "executions", cursor: "exec-40" }),
      cursorRow({ capability: null, cursor: "orphan" }),
      cursorRow({ capability: "", cursor: "blank" }),
    ]);

    const found = await readCursors(repo, ACCOUNT);
    // A malformed row keyed under "" would answer for whichever capability asked next,
    // and `orphan` would become the position of something it never described.
    expect([...found.keys()]).toEqual(["executions"]);
    expect(found.size).toBe(1);
  });
});

describe("the two numbers a window is drawn from", () => {
  // The planner that composes these into a `SyncWindow` is not in this module — nothing
  // here exports one — so what is asserted is the size and the sign of each constant.
  // Both are the kind of value that gets "tidied" by someone who does not know what it
  // is for, and both are silent when wrong.

  test("the overlap re-reads days that have already been pulled", async () => {
    const reachedAt = clock.iso();
    const state = await readOne(cursorRow({ reachedAt, completedAt: reachedAt, rows: 900 }));
    expect(state?.reachedAt).toBe(reachedAt);

    // An incremental window measured back from Monday morning opens on the preceding
    // Friday. That re-read is deliberate: brokers book swap and commission late, so a
    // fill that settled on Monday can have its financing adjusted on Wednesday, and a
    // window starting exactly where the last one ended would keep Monday's fee forever.
    const windowFrom = new Date(clock.now() - RESYNC_OVERLAP_DAYS * DAY_MS).toISOString();
    expect(windowFrom).toBe("2026-01-02T09:00:00.000Z");
    expect(Date.parse(windowFrom)).toBeLessThan(Date.parse(reachedAt));

    expect(RESYNC_OVERLAP_DAYS).toBe(3);
    expect(DAY_MS).toBe(86_400_000);
  });

  test("the re-read is free because the conflict key, not the engine, prevents duplicates", () => {
    // The overlap is only affordable because every write is an upsert. A fill's
    // `external_id` is the provider's own id for it, so the second pass over Monday
    // updates the row in place. If this key were ever narrowed to something the engine
    // computes, three days of trades would be duplicated on every single sync.
    expect(CONFLICT_KEYS.executions).toEqual(["user_id", "account_id", "external_id"]);
    expect(CONFLICT_KEYS.cursors).toEqual(["user_id", "account_id", "capability"]);
  });

  test("a first sync reaches back two years, far past the overlap", () => {
    expect(FIRST_SYNC_DAYS).toBe(730);
    // 730 days before Monday 2026-01-05, through a leap year.
    expect(new Date(clock.now() - FIRST_SYNC_DAYS * DAY_MS).toISOString()).toBe(
      "2024-01-06T09:00:00.000Z",
    );
    // The horizon and the overlap are different orders of magnitude on purpose: a first
    // sync that reached back three days would look like a working connection with almost
    // no history, which is the failure that is hardest to notice.
    expect(FIRST_SYNC_DAYS).toBeGreaterThan(RESYNC_OVERLAP_DAYS * 100);
  });
});
