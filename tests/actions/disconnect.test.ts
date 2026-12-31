/**
 * FFB-022 / FFB-048: disconnecting a provider removes its stored credential, stops queued
 * work, and touches nobody else's connection. Runs the real action on the in-memory store.
 */
import { describe, expect, test } from "bun:test";
import { fakeLogger, inMemoryRepo, type InMemoryRepo } from "../support/index.ts";
import {
  type ActionContext,
  disconnectAction,
} from "../../supabase/functions/integrations/actions/connections.ts";
import { TABLES } from "../../supabase/functions/integrations/repo/tables.ts";

const MINE = "11111111-1111-4111-8111-111111111111";
const THEIRS = "22222222-2222-4222-8222-222222222222";

/** One connection with a credential, a queued job and a running job for each of two people. */
async function store(): Promise<InMemoryRepo> {
  const repo = inMemoryRepo();
  const service = repo.service("seed a test");
  for (const [user, tag] of [
    [MINE, "mine"],
    [THEIRS, "theirs"],
  ] as const) {
    await service.insert(TABLES.connections, {
      id: `conn-${tag}`,
      user_id: user,
      provider_id: "binance",
      status: "connected",
    });
    await service.insert(TABLES.credentials, {
      connection_id: `conn-${tag}`,
      user_id: user,
      ciphertext: "sealed",
    });
    for (const status of ["queued", "running"]) {
      await service.insert(TABLES.jobs, {
        id: `job-${tag}-${status}`,
        connection_id: `conn-${tag}`,
        user_id: user,
        status,
      });
    }
  }
  return repo;
}

const disconnect = (repo: InMemoryRepo, body: Record<string, unknown>) =>
  disconnectAction({
    caller: { userId: MINE },
    repo,
    log: fakeLogger(),
    body,
  } as unknown as ActionContext);

const jobStatus = (repo: InMemoryRepo, id: string) =>
  repo.rows(TABLES.jobs).find((row) => row["id"] === id)?.["status"];

describe("disconnecting a provider", () => {
  test("deletes the credential, keeps the history and says so", async () => {
    const repo = await store();
    const result = await disconnect(repo, { connectionId: "conn-mine" });
    expect(result.warning).toContain("history has been kept");
    expect(repo.count(TABLES.credentials, { connection_id: "conn-mine" })).toBe(0);
    const mine = repo.rows(TABLES.connections).find((row) => row["id"] === "conn-mine");
    expect(mine?.["status"]).toBe("disconnected");
    expect(jobStatus(repo, "job-mine-queued")).toBe("cancelled");
    expect(jobStatus(repo, "job-mine-running")).toBe("cancelled");
  });

  test("with purge, the connection goes too", async () => {
    const repo = await store();
    const result = await disconnect(repo, { connectionId: "conn-mine", purge: true });
    expect(result).toMatchObject({ ok: true, outcome: "deleted", historyDeleted: true });
    expect(result.warning).not.toContain("history has been kept");
    expect(repo.count(TABLES.credentials, { connection_id: "conn-mine" })).toBe(0);
    expect(repo.count(TABLES.connections, { id: "conn-mine" })).toBe(0);
  });

  test("another person's connection answers like one that never existed, and is left whole", async () => {
    const repo = await store();
    for (const purge of [false, true]) {
      expect(await disconnect(repo, { connectionId: "conn-theirs", purge })).toEqual(
        await disconnect(repo, { connectionId: "conn-absent", purge }),
      );
    }
    expect(repo.count(TABLES.credentials, { connection_id: "conn-theirs" })).toBe(1);
    expect(repo.count(TABLES.connections, { id: "conn-theirs", status: "connected" })).toBe(1);
    expect(jobStatus(repo, "job-theirs-queued")).toBe("queued");
  });
});
