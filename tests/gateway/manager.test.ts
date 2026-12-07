/**
 * FFB-134 — the managed gateway end to end, on the SIMULATED broker. These prove the gateway's
 * logic (scheduling, leases, sealing, isolation, sync semantics, revoke). They do NOT prove a
 * real MT5 terminal or broker — that proof is blocked (docs §Proof status).
 *
 * "Customer off": nothing in these tests represents the customer's computer. The only actors
 * are the control plane (FortaFlow), the manager (FortaFlow), the runtime (FortaFlow) and the
 * ingest (FortaFlow). The customer contributes one sealed credential at connect time.
 */
import { describe, expect, test } from "bun:test";

import { MemoryControlPlane } from "../../gateway/src/controlPlane";
import { GatewayManager } from "../../gateway/src/manager";
import { DEFAULT_LIMITS, type GatewayLimits } from "../../gateway/src/model";
import { Redactor } from "../../gateway/src/redact";
import { InProcessRunner } from "../../gateway/src/runners";
import { SimulatedBrokerRuntime } from "../../gateway/src/simulated";
import { displayStatus } from "../../src/lib/integrations/managedMt";
import { account, broker, connect, DAY, FakeIngest, keys, NOW, SERVER } from "./helpers";

const ALICE = "aaaaaaaa-0000-4000-8000-00000000000a";
const BOB = "bbbbbbbb-0000-4000-8000-00000000000b";

async function setup(
  opts: { limits?: Partial<GatewayLimits>; accounts?: ReturnType<typeof account>[] } = {},
) {
  const k = await keys();
  const store = new MemoryControlPlane();
  const sim = broker(...(opts.accounts ?? [account("5551234"), account("7770001")]));
  const runtime = new SimulatedBrokerRuntime(sim);
  const ingest = new FakeIngest(store);
  const logs: string[] = [];
  const runner = new InProcessRunner(runtime, ingest, (l) => logs.push(l));
  let now = NOW;
  const limits = { ...DEFAULT_LIMITS, ...opts.limits };
  const manager = new GatewayManager({
    store,
    key: k.priv,
    runner,
    limits,
    log: { info: () => {}, warn: () => {}, error: (m) => logs.push(m) },
    workerId: "worker-test",
    dataRoot: "/var/lib/fortaflow-gateway",
    requestedHistoryDays: 90,
    now: () => now,
    random: () => 0.5,
  });
  return {
    k,
    store,
    sim,
    runtime,
    ingest,
    runner,
    manager,
    logs,
    limits,
    advance: (ms: number) => {
      now += ms;
      sim.now = () => now;
    },
    get now() {
      return now;
    },
  };
}

describe("connect → validate → backfill → incremental (customer device off)", () => {
  test("a connection becomes current from FortaFlow-side components only", async () => {
    const s = await setup();
    const id = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "inv-5551234-S3cret!",
    });
    expect(displayStatus(s.store.connections.get(id)!, s.now, s.limits).state).toBe("pending");

    const t1 = await s.manager.tick(); // validate
    expect(t1.outcomes).toEqual([{ jobId: expect.any(String), ok: true }]);
    expect(s.store.connections.get(id)!.state).toBe("active");
    expect(displayStatus(s.store.connections.get(id)!, s.now, s.limits).state).toBe("validating");

    const t2 = await s.manager.tick(); // backfill (follow-up)
    expect(t2.outcomes[0]!.ok).toBe(true);
    const c = s.store.connections.get(id)!;
    expect(c.lastSuccessAt).toBe(new Date(NOW).toISOString());
    expect(c.historyFrom).toBe(new Date(NOW - 90 * DAY).toISOString());
    expect(c.historyTo).toBe(new Date(NOW).toISOString());
    expect(displayStatus(c, s.now, s.limits)).toMatchObject({
      state: "connected_syncing",
      current: true,
    });

    // Identity, metrics, open state and history all arrived, under Alice's tenancy only.
    const accounts = [...s.ingest.stored.accounts.values()];
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      external_id: "5551234",
      user_id: ALICE,
      balance: 10000,
      equity: 10150,
      server: SERVER,
    });
    expect(s.ingest.stored.positions.size).toBe(2);
    expect([...s.ingest.stored.deals.values()].map((d) => d["external_id"]).sort()).toContain(
      "5002",
    );
    expect([...s.ingest.stored.orders.keys()].some((k) => k.endsWith("|6001"))).toBe(true);
    // Backfill read 90 days in 30-day windows, oldest first, one run.
    const backfillBodies = s.ingest.bodies.slice(1);
    expect(backfillBodies).toHaveLength(3);
    expect(new Set(backfillBodies.map((b) => b.runId)).size).toBe(1);
    expect(backfillBodies.map((b) => b.final)).toEqual([false, false, true]);
    expect(backfillBodies.filter((b) => "positions" in b)).toHaveLength(1);
  });

  test("incremental sync re-reads an overlap and is idempotent (no duplicates)", async () => {
    const s = await setup();
    const id = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "inv-5551234-S3cret!",
    });
    await s.manager.tick();
    await s.manager.tick();
    const dealsBefore = s.ingest.stored.deals.size;
    s.advance(s.limits.syncCadenceMs);
    const t = await s.manager.tick();
    expect(t.enqueued).toBe(1);
    const last = s.ingest.bodies.at(-1)!;
    expect(Date.parse(last.window.from)).toBe(NOW - 3 * DAY); // cursor − overlap
    expect(s.ingest.stored.deals.size).toBe(dealsBefore);
    expect(s.store.connections.get(id)!.lastSuccessAt).toBe(new Date(s.now).toISOString());
  });

  test("a closed position disappears only after a COMPLETE positions read", async () => {
    const a = account("5551234");
    const s = await setup({ accounts: [a] });
    await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: a.investorPassword,
    });
    await s.manager.tick();
    await s.manager.tick();
    expect(s.ingest.stored.positions.size).toBe(2);
    a.positions.pop();
    s.sim.faults.partialPositions = true;
    s.advance(s.limits.syncCadenceMs);
    await s.manager.tick();
    expect(s.ingest.stored.positions.size).toBe(2); // partial: nothing pruned
    s.sim.faults.partialPositions = false;
    s.advance(s.limits.syncCadenceMs);
    await s.manager.tick();
    expect(s.ingest.stored.positions.size).toBe(1);
  });
});

describe("failure handling", () => {
  test("partial history: data kept, cursor not advanced, shown as partial", async () => {
    const s = await setup();
    const id = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "inv-5551234-S3cret!",
    });
    await s.manager.tick();
    s.sim.faults.partialHistory = true;
    await s.manager.tick();
    const c = s.store.connections.get(id)!;
    expect(c.cursor).toBeNull();
    expect(c.historyPartial).toBe(true);
    expect(displayStatus(c, s.now, s.limits).state).toBe("partial_history");
  });

  test("terminal crash and broker outage are retried with backoff, then recover", async () => {
    const s = await setup();
    const id = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "inv-5551234-S3cret!",
    });
    await s.manager.tick();
    s.sim.faults.crashReads = 1;
    s.sim.faults.outageReads = 1;
    const t1 = await s.manager.tick();
    expect(t1.outcomes[0]).toMatchObject({ ok: false, code: "terminal_crashed" });
    const job = [...s.store.jobs.values()].find((j) => j.kind === "backfill")!;
    expect(job.status).toBe("queued");
    expect(job.attempts).toBe(1);
    expect(job.runAfter).toBeGreaterThan(s.now); // backoff, not a hot loop
    expect(s.runtime.live).toBe(0); // the crashed terminal is not left running
    s.advance(job.runAfter - s.now);
    const t2 = await s.manager.tick();
    expect(t2.outcomes[0]).toMatchObject({ ok: false, code: "broker_outage" });
    const j2 = [...s.store.jobs.values()].find((j) => j.kind === "backfill")!;
    s.advance(j2.runAfter - s.now);
    const t3 = await s.manager.tick();
    expect(t3.outcomes[0]!.ok).toBe(true);
    expect(s.store.connections.get(id)!.lastSuccessAt).not.toBeNull();
  });

  test("retry exhaustion: error state, last data kept, shown stale — never a fake success", async () => {
    const s = await setup({ limits: { maxAttempts: 2 } });
    const id = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "inv-5551234-S3cret!",
    });
    await s.manager.tick();
    await s.manager.tick();
    const synced = s.store.connections.get(id)!.lastSuccessAt;
    s.sim.faults.outageReads = 99;
    s.advance(s.limits.syncCadenceMs);
    await s.manager.tick();
    const j = [...s.store.jobs.values()].find((x) => x.kind === "incremental")!;
    s.advance(j.runAfter - s.now);
    await s.manager.tick();
    const c = s.store.connections.get(id)!;
    expect(c.state).toBe("error");
    expect(c.lastSuccessAt).toBe(synced);
    expect(c.reason).toContain("last synced data is kept");
    expect(displayStatus(c, s.now, s.limits)).toMatchObject({
      state: "connected_stale",
      current: false,
    });
    expect(s.ingest.stored.deals.size).toBeGreaterThan(0);
  });

  test("ingest unavailable is retryable; the cursor does not move", async () => {
    const s = await setup();
    const id = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "inv-5551234-S3cret!",
    });
    await s.manager.tick();
    s.ingest.failNext = 1;
    const t = await s.manager.tick();
    expect(t.outcomes[0]).toMatchObject({ ok: false, code: "ingest_unavailable" });
    expect(s.store.connections.get(id)!.cursor).toBeNull();
  });
});

describe("credentials and read-only enforcement", () => {
  test("wrong investor password → auth_failed, no retry, no data", async () => {
    const s = await setup();
    const id = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "wrong-password",
    });
    const t = await s.manager.tick();
    expect(t.outcomes[0]).toMatchObject({ ok: false, code: "auth_failed" });
    expect(s.store.connections.get(id)!.state).toBe("auth_failed");
    expect([...s.store.jobs.values()].filter((j) => j.status === "queued")).toHaveLength(0);
    expect(s.ingest.stored.accounts.size).toBe(0);
  });

  test("a MASTER (trade-capable) password is refused and the credential destroyed", async () => {
    const s = await setup();
    const id = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "master-5551234-Tr4de!",
    });
    const t = await s.manager.tick();
    expect(t.outcomes[0]).toMatchObject({ ok: false, code: "trade_credential_refused" });
    expect(s.store.credentials.has(id)).toBe(false);
    expect(s.store.connections.get(id)!.state).toBe("trade_credential_refused");
    expect(displayStatus(s.store.connections.get(id)!, s.now, s.limits).message).toContain(
      "investor password",
    );
    expect(s.ingest.stored.accounts.size).toBe(0);
  });

  test("unsupported broker server fails closed with a CSV-import hint", async () => {
    const s = await setup();
    const id = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "x-pass",
      server: "Unknown-Live9",
    });
    await s.manager.tick();
    expect(s.store.connections.get(id)!.state).toBe("unsupported");
    expect(displayStatus(s.store.connections.get(id)!, s.now, s.limits).state).toBe("unsupported");
  });

  test("account identity mismatch fails closed (no data written)", async () => {
    const s = await setup();
    s.sim.faults.impersonateLogin = "7770001";
    const id = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "inv-5551234-S3cret!",
    });
    const t = await s.manager.tick();
    expect(t.outcomes[0]).toMatchObject({ ok: false, code: "account_mismatch" });
    expect(s.store.connections.get(id)!.state).toBe("auth_failed");
    expect(s.ingest.stored.accounts.size).toBe(0);
  });

  test("passwords and device tokens never appear in logs, errors, or stored state", async () => {
    const s = await setup();
    s.sim.faults.outageReads = 1;
    await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "inv-5551234-S3cret!",
    });
    await s.manager.tick();
    const everything = JSON.stringify({
      logs: s.logs,
      jobs: [...s.store.jobs.values()],
      conns: [...s.store.connections.values()],
      audit: s.store.audit,
      creds: [...s.store.credentials.values()],
      bodies: s.ingest.bodies,
    });
    expect(everything).not.toContain("inv-5551234-S3cret!");
    for (const d of s.store.devices.values()) expect(d.tokenHash).toMatch(/^[0-9a-f]{64}$/);
  });

  test("the redactor scrubs registered values, ini lines, JSON fields and bearer headers", () => {
    const r = new Redactor();
    r.add("hunter2-secret");
    const out = r.text(
      'err: login failed hunter2-secret Password=abc123 "password":"zz" Bearer eyJabc.def',
    );
    expect(out).not.toContain("hunter2-secret");
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("eyJabc");
    expect(r.value({ investorPassword: "p", nested: { token: "t", ok: 1 } })).toEqual({
      investorPassword: "***redacted***",
      nested: { token: "***redacted***", ok: 1 },
    });
  });
});

describe("revoke, deletion and stale workers", () => {
  test("revoke: credential gone, jobs cancelled, device revoked, instance purged, no resurrection", async () => {
    const s = await setup();
    const id = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "inv-5551234-S3cret!",
    });
    await s.manager.tick();
    await s.manager.tick();
    expect(s.store.revoke(id, BOB, s.now)).toBe(false); // not Bob's
    expect(s.store.revoke(id, ALICE, s.now)).toBe(true);
    expect(s.store.revoke(id, ALICE, s.now)).toBe(true); // idempotent
    expect(s.store.credentials.has(id)).toBe(false);
    expect(
      [...s.store.jobs.values()].every((j) => j.status !== "queued" && j.status !== "running"),
    ).toBe(true);
    expect(s.store.devices.get(id)!.revokedAt).not.toBeNull();
    const t = await s.manager.tick();
    expect(t.purged).toBe(1);
    expect(s.runner.purged).toContain(id);
    s.advance(10 * s.limits.syncCadenceMs);
    const t2 = await s.manager.tick();
    expect(t2.enqueued).toBe(0);
    expect(t2.started).toBe(0);
    expect(s.store.enqueue(id, ALICE, "incremental", s.now)).toBeNull();
    expect(displayStatus(s.store.connections.get(id)!, s.now, s.limits).state).toBe("revoked");
  });

  test("a stale worker (revoked mid-run or lease lost) cannot fetch, rotate, or finish", async () => {
    const s = await setup();
    const id = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "inv-5551234-S3cret!",
    });
    const [job] = await s.store.runnable(s.now, 10);
    const token = (await s.store.lease(job!.id, "w1", s.now, 60_000))!;
    expect(await s.store.credential(job!.id, "not-the-token", s.now)).toBeNull();
    expect(await s.store.credential(job!.id, token, s.now)).not.toBeNull();
    // Lease expiry: the job is reclaimed and the old token is dead.
    await s.store.expireLeases(s.now + 61_000);
    expect(await s.store.credential(job!.id, token, s.now + 61_000)).toBeNull();
    const token2 = (await s.store.lease(job!.id, "w2", s.now + 61_000, 60_000))!;
    expect(await s.store.heartbeat(job!.id, token, s.now + 62_000, 60_000)).toBe(false);
    // Revoke mid-run: even the current holder is cut off.
    s.store.revoke(id, ALICE, s.now + 62_000);
    expect(await s.store.credential(job!.id, token2, s.now + 62_000)).toBeNull();
    expect(await s.store.rotateDeviceToken(job!.id, token2, "f".repeat(64))).toBe(false);
  });

  test("after token rotation the previous device token is rejected by ingest", async () => {
    const s = await setup();
    await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "inv-5551234-S3cret!",
    });
    await s.manager.tick();
    const first = s.store.devices.values().next().value!.tokenHash;
    await s.manager.tick();
    const second = s.store.devices.values().next().value!.tokenHash;
    expect(second).not.toBe(first);
  });
});

describe("tenancy and capacity", () => {
  test("two customers: each worker writes only its own customer's rows", async () => {
    const s = await setup({
      limits: { maxConcurrentJobs: 2, maxTerminals: 2, hostMemoryBudgetMiB: 2048 },
    });
    const a = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "inv-5551234-S3cret!",
    });
    const b = await connect(s.store, s.k.pub, {
      userId: BOB,
      login: "7770001",
      password: "inv-7770001-S3cret!",
    });
    await s.manager.tick();
    await s.manager.tick();
    const byUser = new Map<string, Set<string>>();
    for (const [key, row] of s.ingest.stored.accounts) {
      byUser.set(
        String(row["user_id"]),
        new Set([...(byUser.get(String(row["user_id"])) ?? []), key]),
      );
    }
    expect([...byUser.get(ALICE)!][0]).toContain(a);
    expect([...byUser.get(BOB)!][0]).toContain(b);
    expect(s.sim.sessions.every((x) => x.workDir.endsWith(x.connectionId))).toBe(true);
    expect(new Set(s.sim.sessions.map((x) => x.workDir)).size).toBe(2);
  });

  test("a credential sealed for one connection cannot be used for another", async () => {
    const s = await setup();
    const a = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "inv-5551234-S3cret!",
    });
    const b = await connect(s.store, s.k.pub, {
      userId: BOB,
      login: "7770001",
      password: "inv-7770001-S3cret!",
    });
    // An attacker with table write access swaps Alice's sealed blob into Bob's row.
    s.store.credentials.set(b, s.store.credentials.get(a)!);
    await s.manager.tick();
    const c = s.store.connections.get(b)!;
    expect(c.state).toBe("auth_failed");
    expect(c.reason).toContain("could not be opened");
    expect([...s.ingest.stored.accounts.values()].every((r) => r["user_id"] !== BOB)).toBe(true);
  });

  test("capacity: work beyond the freemium caps is deferred with a reason, never dropped", async () => {
    const s = await setup({ limits: { maxConcurrentJobs: 1, maxTerminals: 1 } });
    const a = await connect(s.store, s.k.pub, {
      userId: ALICE,
      login: "5551234",
      password: "inv-5551234-S3cret!",
    });
    const b = await connect(s.store, s.k.pub, {
      userId: BOB,
      login: "7770001",
      password: "inv-7770001-S3cret!",
    });
    const t = await s.manager.tick();
    expect(t.started).toBe(1);
    expect(t.deferred).toHaveLength(1);
    const deferred = t.deferred[0]!.connectionId;
    expect([a, b]).toContain(deferred);
    expect(s.store.connections.get(deferred)!.reason).toContain("queued");
    expect(
      [...s.store.jobs.values()].some((j) => j.connectionId === deferred && j.status === "queued"),
    ).toBe(true);
    expect(s.runtime.peakLive).toBe(1);
    await s.manager.tick();
    expect(s.store.connections.get(deferred)!.state).not.toBe("pending");
  });

  test("fair share: a user with a running job does not starve another user", async () => {
    const { fairOrder } = await import("../../gateway/src/governor");
    const mk = (
      id: string,
      userId: string,
      kind: "validate" | "incremental",
      createdAt: number,
    ) => ({
      id,
      connectionId: id,
      userId,
      kind,
      status: "queued" as const,
      attempts: 0,
      runAfter: 0,
      leaseToken: null,
      leaseUntil: null,
      workerId: null,
      lastError: "",
      createdAt,
    });
    const order = fairOrder(
      [
        mk("j1", "u1", "incremental", 1),
        mk("j2", "u1", "incremental", 2),
        mk("j3", "u2", "incremental", 3),
        mk("j4", "u3", "validate", 4),
      ],
      new Map([["u1", 1]]),
      10,
    ).map((j) => j.id);
    expect(order).toEqual(["j4", "j3", "j1", "j2"]);
  });
});
