/**
 * The budget on the background retry that re-asks `sync` for a `pending` connection.
 *
 * WHAT THIS IS PROTECTING
 * MetaApi hands back an account id one to three minutes before the terminal behind it has
 * logged in to the broker. Until then `broker` answers `sync` with a 202 and the row stays
 * `pending`, and nothing on the server re-asks — an Edge Function cannot hold a request
 * open that long. So `/accounts` re-asks from the client, and every rule in
 * `src/lib/broker/pendingRetry.ts` is about how many paid provider requests one stuck
 * connection may cost.
 *
 * Both directions of getting that wrong are invisible in the UI. Too few asks and an
 * account is abandoned mid-handshake with the pill still reading "Starting up" — the exact
 * failure the retry was added to fix, reintroduced one rung further along. Too many and a
 * permanently broken account bills for a request every twenty seconds for as long as the
 * tab stays open, with nothing on screen to say so.
 *
 * WHY IT IS TESTED HERE RATHER THAN THROUGH THE HOOK
 * The hook is timers, refs and `document.visibilityState`. `tsconfig.tests.json` excludes
 * `.tsx` and the suite has no DOM, so the hook cannot be rendered at all; extracting the
 * arithmetic into a plain module is what makes it assertable. What is left in the hook is
 * plumbing around the answers below.
 */
import { describe, expect, test } from "bun:test";

import {
  allSpent,
  dueForRetry,
  isSpent,
  PENDING_SYNC_MAX_ATTEMPTS,
  PENDING_SYNC_POLL_MS,
  prunePendingAttempts,
} from "../../../src/lib/broker/pendingRetry.ts";

/** A retry state with nothing blocking, so each test can name only what it is about. */
const state = (overrides: {
  attempts?: Map<string, number>;
  inFlight?: Set<string>;
  busy?: string[];
}) => ({
  attempts: overrides.attempts ?? new Map<string, number>(),
  inFlight: overrides.inFlight ?? new Set<string>(),
  isBusy: (id: string) => (overrides.busy ?? []).includes(id),
});

const spentMap = (...ids: string[]) => new Map(ids.map((id) => [id, PENDING_SYNC_MAX_ATTEMPTS]));

describe("the budget itself", () => {
  test("gives up at roughly the point MetaApi's own wait does", () => {
    // Not an arbitrary 15. MetaApi's SDK waits up to 300s for a terminal to reach a broker,
    // so a retry that stopped much sooner would abandon accounts the provider still expects
    // to come up, and one that ran much longer would keep billing after the provider had
    // given up too.
    expect(PENDING_SYNC_MAX_ATTEMPTS * PENDING_SYNC_POLL_MS).toBe(300_000);
  });

  test("asks often enough to be worth doing and rarely enough to be cheap", () => {
    expect(PENDING_SYNC_POLL_MS).toBe(20_000);
    expect(PENDING_SYNC_MAX_ATTEMPTS).toBe(15);
  });
});

describe("isSpent", () => {
  test("a connection nobody has asked about yet has its whole budget", () => {
    expect(isSpent(new Map(), "a")).toBe(false);
  });

  test("one attempt short of the ceiling is still askable", () => {
    // The off-by-one that matters: getting this wrong drops the last attempt, which on a
    // slow first connection is the one that would have succeeded.
    expect(isSpent(new Map([["a", PENDING_SYNC_MAX_ATTEMPTS - 1]]), "a")).toBe(false);
  });

  test("the ceiling is spent, and so is anything past it", () => {
    expect(isSpent(new Map([["a", PENDING_SYNC_MAX_ATTEMPTS]]), "a")).toBe(true);
    expect(isSpent(new Map([["a", PENDING_SYNC_MAX_ATTEMPTS + 5]]), "a")).toBe(true);
  });

  test("counters are per connection", () => {
    const attempts = spentMap("a");
    expect(isSpent(attempts, "a")).toBe(true);
    expect(isSpent(attempts, "b")).toBe(false);
  });
});

describe("allSpent — whether the timer may stop", () => {
  test("nothing pending means no later tick could do anything", () => {
    // `false` is the only answer that keeps a timer alive, so an empty set must read as
    // exhausted: a timer that can only run an empty loop should not outlive the page.
    expect(allSpent([], new Map())).toBe(true);
  });

  test("one connection with budget left keeps the timer alive", () => {
    expect(allSpent(["a", "b"], spentMap("a"))).toBe(false);
  });

  test("every connection spent stops the timer", () => {
    expect(allSpent(["a", "b"], spentMap("a", "b"))).toBe(true);
  });

  test("in-flight and busy do not stop the timer", () => {
    // Both are momentary. Stopping on either would end the retry for good the first time
    // the trader pressed Sync now, or the first time a request outlived the cadence.
    expect(allSpent(["a"], new Map())).toBe(false);
  });
});

describe("prunePendingAttempts", () => {
  test("drops the counter for a connection that is no longer pending", () => {
    const attempts = new Map([
      ["came-up", 4],
      ["still-waiting", 2],
    ]);

    prunePendingAttempts(attempts, ["still-waiting"]);

    expect([...attempts]).toEqual([["still-waiting", 2]]);
  });

  test("drops everything when nothing is pending any more", () => {
    // The regression this file exists for. An earlier version pruned inside a branch that
    // returned early on an empty pending set, so the last connection's spent count survived
    // for the life of the mount. A row that goes back to `pending` — a retryable sync
    // failure after a success — then inherited an exhausted budget and was never asked
    // again, which is the original "Starting up" for ever, one rung further along.
    const attempts = spentMap("a");

    prunePendingAttempts(attempts, []);

    expect(attempts.size).toBe(0);
    expect(isSpent(attempts, "a")).toBe(false);
  });

  test("leaves a pending connection's spent count alone", () => {
    // The other half: pruning too eagerly would hand every poll a fresh budget and the
    // ceiling would never be reached at all.
    const attempts = new Map([["a", 7]]);

    prunePendingAttempts(attempts, ["a", "b"]);

    expect(attempts.get("a")).toBe(7);
  });

  test("does not invent counters for connections it has never asked about", () => {
    const attempts = new Map<string, number>();

    prunePendingAttempts(attempts, ["a", "b"]);

    expect(attempts.size).toBe(0);
  });
});

describe("dueForRetry", () => {
  test("asks about every pending connection when nothing is blocking", () => {
    expect(dueForRetry(["a", "b"], state({}))).toEqual(["a", "b"]);
  });

  test("skips a connection that has spent its budget", () => {
    expect(dueForRetry(["a", "b"], state({ attempts: spentMap("a") }))).toEqual(["b"]);
  });

  test("skips a connection this retry already has a request out for", () => {
    // A request can outlive the 20s cadence. Two syncs against one account double the
    // provider requests and can interleave writes to the same trade rows.
    expect(dueForRetry(["a", "b"], state({ inFlight: new Set(["a"]) }))).toEqual(["b"]);
  });

  test("yields to the trader's own Sync now or Disconnect", () => {
    // Their click owns the connection: it is the one with a spinner and a toast attached,
    // and a background attempt racing a disconnect would sync an account being deleted.
    expect(dueForRetry(["a", "b"], state({ busy: ["b"] }))).toEqual(["a"]);
  });

  test("skips only the blocked connection, not the whole tick", () => {
    const blocked = state({
      attempts: new Map([["a", PENDING_SYNC_MAX_ATTEMPTS]]),
      inFlight: new Set(["b"]),
      busy: ["c"],
    });

    expect(dueForRetry(["a", "b", "c", "d"], blocked)).toEqual(["d"]);
  });

  test("nothing pending asks about nothing", () => {
    expect(dueForRetry([], state({}))).toEqual([]);
  });
});

describe("what a whole mount costs", () => {
  test("an account that never comes up is asked exactly its budget and then left alone", () => {
    // The cost ceiling, driven the way the hook drives it: increment on the way past, and
    // stop when `allSpent` says no tick could do anything. A regression here does not fail
    // anything visible — it just bills.
    const attempts = new Map<string, number>();
    let requests = 0;

    for (let tick = 0; tick < PENDING_SYNC_MAX_ATTEMPTS * 3; tick += 1) {
      if (allSpent(["a"], attempts)) break;
      for (const id of dueForRetry(["a"], state({ attempts }))) {
        attempts.set(id, (attempts.get(id) ?? 0) + 1);
        requests += 1;
      }
    }

    expect(requests).toBe(PENDING_SYNC_MAX_ATTEMPTS);
    expect(allSpent(["a"], attempts)).toBe(true);
  });

  test("a connection that comes up and later goes back to pending gets a fresh budget", () => {
    // End to end over the two functions the hook calls, because the bug was in the seam
    // between them rather than in either one.
    const attempts = spentMap("a");

    prunePendingAttempts(attempts, []); // 'a' reached `connected`.
    prunePendingAttempts(attempts, ["a"]); // …and a later retryable sync put it back.

    expect(dueForRetry(["a"], state({ attempts }))).toEqual(["a"]);
  });
});
