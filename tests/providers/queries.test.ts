/**
 * The provider query keys, and the two numbers that make them correct.
 *
 * WHY THIS FILE EXISTS
 * Three claims elsewhere in the codebase are true only by coincidence unless something
 * checks them, and each one fails silently rather than loudly.
 *
 * 1. `refreshIntegrations` (`src/components/integrations/queries.ts`) invalidates the
 *    literal `["providers"]` rather than importing `providerKeys.all`, so that module
 *    keeps its current direction of dependency. Rename the prefix in the factory and
 *    the literal keeps compiling, keeps running, and simply stops matching — a
 *    disconnected account lingers on the dashboard until the next poll, with no error
 *    anywhere.
 * 2. Every key in the factory must actually sit under that prefix, or the one
 *    `invalidateQueries` above reaches some of the provider reads and not others.
 * 3. `PROVIDER_POLL_MS` is not a taste decision. It has to stay below the staleness
 *    threshold, or the UI starts calling a healthy connector stale purely because the
 *    browser had not asked recently enough — a false alarm about somebody's live
 *    trading connection.
 *
 * WHY IT READS SOURCE TEXT FOR THE FIRST CLAIM
 * Same reason as `tests/architecture/wire-contract.test.ts`: the module holding the
 * literal imports `@/lib/services`, which reaches `@supabase/supabase-js`, and
 * `tsconfig.tests.json` records that Bun cannot resolve the `npm:` specifier behind it.
 * So that half cannot be imported and the claim has to be made against the text. The
 * cost is honest: this checks the string is present at a call site, not that the call
 * runs.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  PROVIDER_HISTORY_POLL_MS,
  PROVIDER_POLL_MS,
  providerKeys,
} from "../../src/components/providers/keys";
import { PROVIDER_STALE_AFTER_MS } from "../../src/lib/supabase/providerRows";

const INTEGRATION_QUERIES = fileURLToPath(
  new URL("../../src/components/integrations/queries.ts", import.meta.url),
);
const CONNECTOR_CONFIG = fileURLToPath(
  new URL("../../connector/fortaflow_connector/config.py", import.meta.url),
);

/** Runs of whitespace collapsed, so prettier reflowing a call cannot fail the match. */
const collapse = (text: string): string => text.replace(/\s+/g, " ");

/** Every key the factory can produce, with the arguments a caller actually passes. */
const everyKey: readonly (readonly unknown[])[] = [
  providerKeys.all,
  providerKeys.accounts(),
  providerKeys.account("acc-1"),
  providerKeys.positions(),
  providerKeys.positions("acc-1"),
  providerKeys.orders(),
  providerKeys.orders("acc-1", "working"),
  providerKeys.deals(),
  providerKeys.deals("acc-1", 25),
  providerKeys.recentExecutions(),
  providerKeys.recentExecutions(10),
  providerKeys.summary(),
  providerKeys.summary("acc-1"),
  providerKeys.syncStatus(),
  providerKeys.syncStatus("acc-1"),
];

describe("provider query keys", () => {
  test("the prefix is the single segment the invalidation matches on", () => {
    expect(providerKeys.all).toEqual(["providers"]);
  });

  test("every key sits under that prefix", () => {
    for (const key of everyKey) {
      expect(key[0]).toBe("providers");
    }
  });

  test("no two distinct reads share a key", () => {
    // A collision would not throw; it would quietly serve one read's rows to another,
    // which on this surface means one account's positions under a different account's
    // heading. `all` is the prefix rather than a read, so it is not in the comparison.
    const reads = everyKey.slice(1).map((key) => JSON.stringify(key));
    expect(new Set(reads).size).toBe(reads.length);
  });

  test("an absent accountId is a stable segment, not a hole", () => {
    // `undefined` inside a key array is legal but serialises to a hash that is easy to
    // collide with a literal "undefined" elsewhere, so the factory substitutes "all".
    expect(providerKeys.positions()).toEqual(["providers", "positions", "all"]);
    expect(providerKeys.positions(undefined)).toEqual(providerKeys.positions());
    for (const key of everyKey) {
      expect(key.includes(undefined)).toBe(false);
    }
  });

  test("orders are keyed by scope, so the three filters cannot share a cache entry", () => {
    expect(providerKeys.orders("acc-1", "working")).not.toEqual(
      providerKeys.orders("acc-1", "historical"),
    );
    // The default has to match what `useProviderOrders` passes when given no options.
    expect(providerKeys.orders("acc-1")).toEqual(providerKeys.orders("acc-1", "all"));
  });
});

describe("refreshIntegrations reaches the provider surface", () => {
  test("it invalidates the same literal the factory produces", () => {
    const source = collapse(readFileSync(INTEGRATION_QUERIES, "utf8"));
    const literal = JSON.stringify(providerKeys.all);
    expect(source).toContain(`client.invalidateQueries({ queryKey: ${literal} })`);
  });
});

describe("poll cadences", () => {
  test("the current-state poll stays well inside the staleness threshold", () => {
    // Strict, and with headroom: at exactly the threshold a single delayed refetch is
    // enough to tip a healthy connector into the stale badge.
    expect(PROVIDER_POLL_MS).toBeLessThan(PROVIDER_STALE_AFTER_MS / 2);
  });

  test("the current-state poll is at most half the connector's push interval", () => {
    // Cross-language pin, in the spirit of `PAIRING_TTL_MS` mirroring the server's copy.
    // The connector is the writer; if its default loop slows down, polling faster than
    // it stops buying anything, and if it speeds up this number has to follow or the
    // browser becomes the slowest link in the chain.
    const config = readFileSync(CONNECTOR_CONFIG, "utf8");
    const match = /^DEFAULT_SYNC_SECONDS\s*=\s*(\d+)$/m.exec(config);
    expect(match).not.toBeNull();
    const pushMs = Number((match as RegExpExecArray)[1]) * 1_000;
    expect(PROVIDER_POLL_MS).toBeLessThanOrEqual(pushMs / 2);
  });

  test("history is polled no faster than current state", () => {
    expect(PROVIDER_HISTORY_POLL_MS).toBeGreaterThanOrEqual(PROVIDER_POLL_MS);
  });
});
