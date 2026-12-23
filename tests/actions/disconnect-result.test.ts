/** What disconnectAction reports. The real database behaviour is in tests/db. */
import { describe, expect, test } from "bun:test";
import { fakeLogger, inMemoryRepo } from "../support/index.ts";
import {
  type ActionContext,
  disconnectAction,
} from "../../supabase/functions/integrations/actions/connections.ts";
import type { DisconnectState } from "../../supabase/functions/integrations/repo/port.ts";

const state = (more: Partial<DisconnectState> = {}): DisconnectState => ({
  changed: true,
  providerId: "metatrader5",
  disconnectedAt: "2026-12-01T10:00:00Z",
  devices: { total: 0, confirmed: 0 },
  remaining: 0,
  ...more,
});

const run = (
  found: DisconnectState | undefined,
  { purge, purgeFails = false }: { purge?: boolean; purgeFails?: boolean } = {},
) => {
  const repo = inMemoryRepo();
  const scoped = {
    disconnectConnection: async () => found,
    purgeConnection: async () => {
      if (purgeFails) throw new Error("down");
      return true;
    },
  };
  return disconnectAction({
    caller: { userId: "u" },
    repo: { ...repo, scoped: () => scoped },
    log: fakeLogger(),
    body: { connectionId: "c", purge },
  } as unknown as ActionContext);
};

describe("the provider side is reported from evidence, never from the local disconnect", () => {
  test.each([
    [0, 0, "nothing_to_revoke"],
    [1, 0, "awaiting_connector"],
    [2, 1, "awaiting_connector"],
    [2, 2, "connector_stopped"],
  ] as const)("%i computers, %i confirmed: %s", async (total, confirmed, expected) => {
    const result = await run(state({ devices: { total, confirmed } }));
    expect(result.outcome).toBe("disconnected");
    expect(result.providerSide).toEqual({ state: expected, computers: total, confirmed });
    expect(result.warning?.includes("unpair")).toBe(expected === "awaiting_connector");
    expect(result.warning).toContain("history has been kept");
  });

  test("an exchange key is always left to the trader, on the first request and on a repeat", async () => {
    for (const changed of [true, false]) {
      const result = await run(state({ providerId: "binance", changed }));
      expect(result.providerSide.state).toBe("manual");
      expect(result.warning).toContain("still works at Binance");
    }
  });

  test("a connection that is not there says nothing about the provider", async () => {
    const result = await run(undefined, { purge: true });
    expect(result).toMatchObject({
      outcome: "already_removed",
      providerSide: { state: "unknown" },
    });
  });
});

test("a failed purge is reported as disconnected, not deleted", async () => {
  const result = await run(state(), { purge: true, purgeFails: true });
  expect(result).toMatchObject({ outcome: "disconnected", historyDeleted: false });
  expect(result.warning).toContain("could not be deleted");
});

test("anything left behind fails the request instead of reporting success", async () => {
  await expect(run(state({ remaining: 1 }))).rejects.toThrow("left 1 live rows");
});
