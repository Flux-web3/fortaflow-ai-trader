/**
 * Disconnecting MetaTrader 5 (and the exchanges), end to end: the REAL `integrations` and
 * `connector` functions over HTTP, against the REAL local Auth, PostgREST and Postgres.
 * Only the exchange is a stub. Nothing leaves the machine.
 *
 * "In flight" is exact here, not a matter of timing: tests/db/edge-harness.ts parks one chosen
 * database request, the disconnect runs to completion, and then the parked write is let go.
 *
 * Skipped visibly without LOCAL_SUPABASE_*; a failure when REQUIRE_LOCAL_SUPABASE=1 (CI).
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { createClient } from "@supabase/supabase-js";
import { ANON, configured, startEdge, type TestUser, URL_ } from "./edge-harness.ts";

setDefaultTimeout(8_000);

describe("local Supabase availability (disconnect)", () => {
  test(configured ? "local stack configured" : "SKIPPED: local Supabase not configured", () => {
    if (process.env["REQUIRE_LOCAL_SUPABASE"] === "1") expect(configured).toBe(true);
  });
});

const CONNECTION_TABLES = [
  "provider_credentials",
  "provider_accounts",
  "provider_sync_jobs",
  "connector_pairings",
  "connector_devices",
];
const ACCOUNT_TABLES = [
  "provider_positions",
  "provider_orders",
  "provider_executions",
  "provider_balances",
  "provider_transactions",
  "provider_instruments",
  "provider_sync_cursors",
];
const to = (method: string, table: string) => (m: string, path: string) =>
  m === method && path.startsWith(`/rest/v1/${table}?`);
const rpc = (name: string) => (_: string, path: string) => path === `/rest/v1/rpc/${name}`;

(configured ? describe : describe.skip)("disconnect, on the real functions and database", () => {
  let edge: Awaited<ReturnType<typeof startEdge>>;
  let alice: TestUser;
  let bob: TestUser;
  const extra: TestUser[] = [];

  beforeAll(async () => {
    edge = await startEdge();
    [alice, bob] = await Promise.all([edge.user(), edge.user()]);
  });
  afterAll(async () => {
    if (!edge) return;
    for (const user of [alice, bob, ...extra]) await edge.service.auth.admin.deleteUser(user.id);
    edge.stop();
  });

  /* ---------------------------------------------------------------- helpers */

  const rows = async (table: string, column: string, value: string) => {
    const { data, error } = await edge.service.from(table).select("*").eq(column, value);
    if (error) throw new Error(`${table}: ${error.message}`);
    return data as Record<string, unknown>[];
  };
  const connection = async (id: string) => (await rows("provider_connections", "id", id))[0];

  /** Everything synced for a connection, in a stable form: equal strings mean nothing changed. */
  const history = async (id: string) => {
    const accounts = await rows("provider_accounts", "connection_id", id);
    const stored: unknown[] = [accounts];
    for (const account of accounts)
      for (const table of ACCOUNT_TABLES)
        stored.push([
          table,
          (await rows(table, "account_id", String(account["id"]))).sort((a, b) =>
            JSON.stringify(a) < JSON.stringify(b) ? -1 : 1,
          ),
        ]);
    return JSON.stringify(stored);
  };
  /** What could still act for a connection: [credentials, live devices, usable codes, open jobs]. */
  const live = async (id: string) => {
    const [credentials, jobs, codes, devices] = await Promise.all(
      ["provider_credentials", "provider_sync_jobs", "connector_pairings", "connector_devices"].map(
        (t) => rows(t, "connection_id", id),
      ),
    );
    return [
      credentials!.length,
      devices!.filter((d) => d["revoked_at"] === null).length,
      codes!.filter(
        (c) => c["claimed_at"] === null && Date.parse(String(c["expires_at"])) > Date.now(),
      ).length,
      jobs!.filter((j) => ["queued", "running", "failed"].includes(String(j["status"]))).length,
    ];
  };

  const connectMt5 = async (user: TestUser): Promise<string> => {
    const { status, body } = await edge.api(user, {
      action: "connect",
      providerId: "metatrader5",
      credentials: {},
    });
    expect(status).toBe(200);
    return body.connectionId;
  };
  const code = async (user: TestUser, connectionId: string): Promise<string> =>
    (await edge.api(user, { action: "connector-pair", connectionId })).body.code;
  const claim = (pairingCode: string) =>
    edge.connector(null, {
      action: "pair",
      code: pairingCode,
      device: { label: "Desk PC", platform: "mt5" },
    });
  const paired = async (user: TestUser) => {
    const id = await connectMt5(user);
    const token = (await claim(await code(user, id))).body.deviceToken as string;
    expect(token.length).toBeGreaterThan(20);
    return { id, token };
  };
  const connectBybit = async (user: TestUser): Promise<string> => {
    const { status, body } = await edge.api(user, {
      action: "connect",
      providerId: "bybit",
      credentials: { apiKey: "k".repeat(18), apiSecret: "s".repeat(36) },
    });
    expect(status).toBe(200);
    return body.connectionId;
  };
  /** One complete push; `n` makes its tickets distinct. */
  const push = (n: number, more: Record<string, unknown> = {}) => {
    const now = new Date().toISOString();
    return {
      action: "ingest",
      runId: `run-${n}`,
      window: { from: now, to: now },
      final: true,
      account: { login: 555, server: "Demo", currency: "USD", balance: n, equity: n },
      positions: [{ ticket: n * 10 + 1, symbol: `POS${n}`, type: 0, volume: 1, priceOpen: 1.1 }],
      orders: [{ ticket: n * 10 + 2, symbol: "EURUSD", type: 0, volumeInitial: 1 }],
      deals: [
        {
          ticket: n * 10 + 3,
          symbol: "EURUSD",
          type: 0,
          volume: 1,
          price: 1.1,
          time: 1_700_000_000,
        },
      ],
      ...more,
    };
  };
  const heartbeat = { action: "heartbeat", terminalOnline: true };
  const disconnect = (user: TestUser, connectionId: string, purge?: boolean) =>
    edge.api(user, {
      action: "disconnect",
      connectionId,
      ...(purge === undefined ? {} : { purge }),
    });

  /* ------------------------------------------------------------- lifecycle */

  test("stops a paired computer at once, keeps the history, and reports only what it has evidence for", async () => {
    const { id, token } = await paired(alice);
    expect((await edge.connector(token, push(1))).status).toBe(200);
    const spare = await code(alice, id);
    const before = await history(id);
    expect(await live(id)).toEqual([1, 1, 1, 0]);

    const first = await disconnect(alice, id);
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({
      ok: true,
      outcome: "disconnected",
      historyDeleted: false,
      // The connector has not been heard from, so this must not say it stopped.
      providerSide: { state: "awaiting_connector", computers: 1, confirmed: 0 },
    });
    expect(first.body.warning).toContain("has not yet confirmed");
    expect(await live(id)).toEqual([0, 0, 0, 0]);

    for (const body of [heartbeat, push(2)])
      expect((await edge.connector(token, body)).status).toBe(401);
    expect((await claim(spare)).status).toBe(401);
    expect(await history(id)).toBe(before);

    // Now it has called and been refused. That, and only that, changes the answer.
    const again = await disconnect(alice, id);
    expect(again.body).toMatchObject({
      outcome: "already_disconnected",
      disconnectedAt: first.body.disconnectedAt,
      providerSide: { state: "connector_stopped", computers: 1, confirmed: 1 },
      warning: "The imported history has been kept.",
    });

    const listed = (await edge.api(alice, { action: "connections" })).body.connections.find(
      (c: { id: string }) => c.id === id,
    );
    expect(listed.status).toBe("disconnected");
    expect(listed.disconnectedAt).toBe(first.body.disconnectedAt);
    expect(listed.connector.devices).toEqual([]);
    expect(listed.connector.retired).toHaveLength(1);
    expect(listed.connector.retired[0].refusedAt).not.toBeNull();
    expect(listed.connector.retired[0].unpairedAt).toBeNull();
    expect(JSON.stringify(listed)).not.toContain("token");
  });

  test("a disconnected connection refuses pairing, checking, syncing and reconciling", async () => {
    const { id } = await paired(alice);
    await disconnect(alice, id);
    const before = await connection(id);
    for (const action of ["connector-pair", "verify", "sync", "reconcile"]) {
      const { status, body } = await edge.api(alice, { action, connectionId: id });
      expect([action, status, body.error.message]).toEqual([
        action,
        400,
        expect.stringContaining("has been disconnected"),
      ]);
    }
    expect(await connection(id)).toEqual(before!);
    expect(await live(id)).toEqual([0, 0, 0, 0]);
  });

  test("with purge: the history goes, the journal entry written about it stays, and repeating is a success", async () => {
    const { id, token } = await paired(alice);
    await edge.connector(token, push(1));
    const [account] = await rows("provider_accounts", "connection_id", id);
    const strategy = await edge.service
      .from("strategies")
      .insert({ user_id: alice.id, name: "S", timeframe: "H1", version: "1.0" })
      .select("id")
      .single();
    const entry = await edge.service
      .from("journal_entries")
      .insert({
        user_id: alice.id,
        strategy_id: strategy.data!.id,
        provider_account_id: account!["id"],
        traded_at: new Date().toISOString(),
        instrument: "EURUSD",
        direction: "long",
        entry_price: 1.1,
        exit_price: 1.2,
        outcome: "win",
        session: "London",
        notes: "mine",
      })
      .select("id")
      .single();
    expect(entry.error).toBeNull();

    const gone = await disconnect(alice, id, true);
    expect(gone.body).toMatchObject({
      outcome: "deleted",
      historyDeleted: true,
      providerSide: { state: "awaiting_connector" },
    });
    expect(await connection(id)).toBeUndefined();
    expect(await rows("provider_accounts", "connection_id", id)).toEqual([]);
    expect(await rows("provider_executions", "account_id", String(account!["id"]))).toEqual([]);
    const [kept] = await rows("journal_entries", "id", entry.data!.id);
    expect([kept!["notes"], kept!["provider_account_id"]]).toEqual(["mine", null]);

    expect((await edge.connector(token, push(2))).status).toBe(401);
    expect(await rows("provider_accounts", "connection_id", id)).toEqual([]);
    const again = await disconnect(alice, id, true);
    expect([again.status, again.body.outcome, again.body.providerSide.state]).toEqual([
      200,
      "already_removed",
      "unknown",
    ]);
  });

  /* ------------------------------------------------- in-flight connector work */

  for (const [name, method, table, stored] of [
    ["the account", "POST", "provider_accounts", []],
    ["positions", "POST", "provider_positions", []],
    ["orders", "POST", "provider_orders", ["provider_positions"]],
    ["deals", "POST", "provider_executions", ["provider_positions", "provider_orders"]],
    [
      "the closed-position clean-up",
      "DELETE",
      "provider_positions",
      ["provider_positions", "provider_orders", "provider_executions"],
    ],
    [
      "the run record",
      "POST",
      "provider_sync_jobs",
      ["provider_positions", "provider_orders", "provider_executions"],
    ],
  ] as const) {
    test(`an ingest parked just before writing ${name} stores nothing more after a disconnect`, async () => {
      const { id, token } = await paired(alice);
      expect((await edge.connector(token, push(1))).status).toBe(200);
      const held = edge.hold(to(method, table));
      const inFlight = edge.connector(token, push(2));
      await held.arrived;
      expect((await disconnect(alice, id)).body.outcome).toBe("disconnected");
      const atDisconnect = await history(id);
      // The test is only meaningful if the push really was part way through.
      for (const t of stored)
        expect(atDisconnect).toContain(
          t === "provider_positions" ? "POS2" : t === "provider_orders" ? '"22"' : '"23"',
        );
      held.release();

      const answer = await inFlight;
      expect([answer.status, answer.body.error.retryable]).toEqual([401, false]);
      expect(await history(id)).toBe(atDisconnect);
      expect(await live(id)).toEqual([0, 0, 0, 0]);
      // Being refused mid-push is the connector being told to stop.
      expect(
        (await rows("connector_devices", "connection_id", id))[0]!["refused_at"],
      ).not.toBeNull();
    });
  }

  test("a pairing code being claimed while the connection is disconnected pairs nothing", async () => {
    const id = await connectMt5(alice);
    const held = edge.hold(rpc("claim_connector_pairing"));
    const claiming = claim(await code(alice, id));
    await held.arrived;
    await disconnect(alice, id);
    held.release();
    expect((await claiming).status).toBe(401);
    expect(await rows("connector_devices", "connection_id", id)).toEqual([]);
  });

  test("a pairing code being created while the connection is disconnected is not created", async () => {
    const id = await connectMt5(alice);
    const held = edge.hold(to("POST", "connector_pairings"));
    const minting = edge.api(alice, { action: "connector-pair", connectionId: id });
    await held.arrived;
    await disconnect(alice, id);
    held.release();
    expect((await minting).status).toBe(401);
    expect(await rows("connector_pairings", "connection_id", id)).toEqual([]);
  });

  test("retiring one computer mid-push stops that push and leaves the connection working", async () => {
    const { id, token } = await paired(alice);
    const [device] = await rows("connector_devices", "connection_id", id);
    const second = (await claim(await code(alice, id))).body.deviceToken as string;
    const held = edge.hold(to("POST", "provider_positions"));
    const inFlight = edge.connector(token, push(1));
    await held.arrived;
    expect(
      (await edge.api(alice, { action: "connector-revoke", deviceId: device!["id"] })).body,
    ).toEqual({ revoked: true });
    held.release();
    expect((await inFlight).status).toBe(401);
    const stored = await history(id);
    expect(stored).toContain("POS1"); // The write already sent completes...
    expect(stored).not.toContain('"12"'); // ...and nothing after it does.
    expect((await connection(id))!["status"]).toBe("connected");
    expect((await edge.connector(second, push(3))).status).toBe(200);
  });

  /* ------------------------------------------------------ in-flight workers */

  test("a credential check in progress cannot turn a disconnected connection back on", async () => {
    for (const make of [connectMt5, connectBybit]) {
      const id = await make(alice);
      const held = edge.hold(to("PATCH", "provider_connections"));
      const verifying = edge.api(alice, { action: "verify", connectionId: id });
      await held.arrived;
      await disconnect(alice, id);
      held.release();
      expect((await verifying).status).toBe(401);
      expect((await connection(id))!["status"]).toBe("disconnected");
      expect(await live(id)).toEqual([0, 0, 0, 0]);
    }
  });

  test("a failed credential check cannot replace 'disconnected' with 'error'", async () => {
    const id = await connectBybit(alice);
    edge.exchange(false);
    const held = edge.hold(to("PATCH", "provider_connections"));
    const verifying = edge.api(alice, { action: "verify", connectionId: id });
    await held.arrived;
    await disconnect(alice, id);
    held.release();
    edge.exchange(true);
    expect((await verifying).status).toBe(401);
    expect((await connection(id))!["status"]).toBe("disconnected");
  });

  for (const [when, match] of [
    ["claimed but not started", to("PATCH", "provider_sync_jobs")],
    ["reading its first page", (_: string, path: string) => path.includes("/wallet-balance")],
    ["about to store a page", to("POST", "provider_balances")],
    ["about to save its position", to("POST", "provider_sync_cursors")],
  ] as const) {
    test(`a sync worker that is ${when} stores nothing after a disconnect and is not queued again`, async () => {
      const user = await edge.user();
      extra.push(user);
      const id = await connectBybit(user);
      const [account] = (await rows("provider_accounts", "connection_id", id)).filter(
        (a) => a["external_id"] === "unified",
      );
      expect(
        (await edge.api(user, { action: "sync", connectionId: id, accountId: account!["id"] }))
          .status,
      ).toBe(200);
      const held = edge.hold(match);
      const working = edge.api(user, { action: "run-jobs" });
      await held.arrived;
      expect((await disconnect(user, id)).body.providerSide.state).toBe("manual");
      const before = await history(id);
      edge.requests();
      held.release();
      expect((await working).status).toBe(200);
      expect(await history(id)).toBe(before);
      expect(
        (await rows("provider_sync_jobs", "connection_id", id)).map((j) => j["status"]),
      ).toEqual(["cancelled"]);
      if (when === "claimed but not started")
        expect(edge.requests().filter((r) => r.includes("bybit"))).toEqual([]);
      expect((await edge.api(user, { action: "run-jobs" })).body).toEqual({ ran: 0, remaining: 0 });
      expect(await live(id)).toEqual([0, 0, 0, 0]);
    });
  }

  test("a job waiting to retry is cancelled too", async () => {
    const user = await edge.user();
    extra.push(user);
    const id = await connectBybit(user);
    const [account] = await rows("provider_accounts", "connection_id", id);
    edge.exchange(false);
    await edge.api(user, { action: "sync", connectionId: id, accountId: account!["id"] });
    await edge.api(user, { action: "run-jobs" });
    edge.exchange(true);
    expect((await rows("provider_sync_jobs", "connection_id", id))[0]!["status"]).toBe("failed");
    await disconnect(user, id);
    expect((await rows("provider_sync_jobs", "connection_id", id))[0]!["status"]).toBe("cancelled");
    await edge.service
      .from("provider_sync_jobs")
      .update({ locked_until: null })
      .eq("connection_id", id);
    expect((await edge.api(user, { action: "run-jobs" })).body.ran).toBe(0);
  });

  /* ------------------------------------------------------- real contention */

  test("20 disconnects at once: one does it, the rest report the same disconnect", async () => {
    const { id } = await paired(alice);
    const all = await Promise.all(Array.from({ length: 20 }, () => disconnect(alice, id)));
    expect(all.map((r) => r.status)).toEqual(Array(20).fill(200));
    expect(all.filter((r) => r.body.outcome === "disconnected")).toHaveLength(1);
    expect(all.filter((r) => r.body.outcome === "already_disconnected")).toHaveLength(19);
    expect(new Set(all.map((r) => r.body.disconnectedAt)).size).toBe(1);
  });

  test("20 purges at once: every one succeeds and nothing is left", async () => {
    const { id, token } = await paired(alice);
    await edge.connector(token, push(1));
    const all = await Promise.all(Array.from({ length: 20 }, () => disconnect(alice, id, true)));
    expect(all.map((r) => r.status)).toEqual(Array(20).fill(200));
    expect(all.every((r) => r.body.historyDeleted === true)).toBe(true);
    for (const table of CONNECTION_TABLES)
      expect(await rows(table, "connection_id", id)).toEqual([]);
  });

  test("under load, whatever a disconnect left when it answered is what is there afterwards", async () => {
    // Unscripted: 8 connections, each with 6 pushes running when the disconnect arrives at a
    // different moment. Reports how many pushes were really cut off, so a run in which nothing
    // overlapped cannot pass quietly.
    let cutOff = 0;
    await Promise.all(
      Array.from({ length: 8 }, async (_, i) => {
        const { id, token } = await paired(alice);
        const pushes = Array.from({ length: 6 }, (_, n) => edge.connector(token, push(n + 1)));
        await Bun.sleep(i * 12);
        const answer = await disconnect(alice, id);
        expect(answer.status).toBe(200);
        const atAnswer = await history(id);
        const statuses = (await Promise.all(pushes)).map((r) => r.status);
        // 500 would be a deadlock or an unmapped refusal.
        expect(statuses.filter((s) => s !== 200 && s !== 401)).toEqual([]);
        cutOff += statuses.filter((s) => s === 401).length;
        expect(await history(id)).toBe(atAnswer);
        expect(await live(id)).toEqual([0, 0, 0, 0]);
      }),
    );
    expect(cutOff).toBeGreaterThan(0);
  });

  /* ------------------------------------------------------ failure and retry */

  test("database unavailable: the request fails, nothing changes, and a retry completes it", async () => {
    const { id, token } = await paired(alice);
    const before = [await connection(id), await live(id)];
    edge.refuse(rpc("disconnect_provider_connection"), 503);
    const failed = await disconnect(alice, id);
    expect([failed.status, failed.body.error.retryable]).toEqual([500, true]);
    expect([await connection(id), await live(id)]).toEqual(before);
    expect((await edge.connector(token, heartbeat)).status).toBe(200);
    expect((await disconnect(alice, id)).body.outcome).toBe("disconnected");
    expect((await edge.connector(token, heartbeat)).status).toBe(401);
  });

  test("migration 0031 missing: the disconnect fails outright instead of claiming a partial one", async () => {
    const { id } = await paired(alice);
    edge.refuse(rpc("disconnect_provider_connection"), 404, {
      code: "PGRST202",
      message: "no such function",
    });
    expect((await disconnect(alice, id)).status).toBe(500);
    expect((await connection(id))!["status"]).toBe("connected");
    expect(await live(id)).toEqual([1, 1, 0, 0]);
  });

  test("answer lost after the disconnect committed: the retry reports it as already done", async () => {
    const { id } = await paired(alice);
    edge.loseReply(rpc("disconnect_provider_connection"));
    expect((await disconnect(alice, id)).status).toBe(500);
    expect(await live(id)).toEqual([0, 0, 0, 0]);
    expect((await disconnect(alice, id)).body.outcome).toBe("already_disconnected");
  });

  test("deleting the history fails: says disconnected but not deleted, and a retry deletes it", async () => {
    const { id, token } = await paired(alice);
    await edge.connector(token, push(1));
    edge.refuse(rpc("purge_provider_connection"), 503);
    const partial = await disconnect(alice, id, true);
    expect(partial.body).toMatchObject({ outcome: "disconnected", historyDeleted: false });
    expect(partial.body.warning).toContain("could not be deleted");
    expect(await live(id)).toEqual([0, 0, 0, 0]);
    expect((await edge.connector(token, heartbeat)).status).toBe(401);
    expect((await disconnect(alice, id, true)).body).toMatchObject({
      outcome: "deleted",
      historyDeleted: true,
    });
  });

  test("the exchange being down does not matter: it is never contacted, and the key is reported as still valid there", async () => {
    const id = await connectBybit(alice);
    edge.exchange(false);
    edge.requests();
    const { status, body } = await disconnect(alice, id);
    edge.exchange(true);
    expect(status).toBe(200);
    expect(edge.requests().filter((r) => r.includes("bybit"))).toEqual([]);
    expect(body.providerSide.state).toBe("manual");
    expect(body.warning).toContain("still works at Bybit until you delete it there");
    expect(await live(id)).toEqual([0, 0, 0, 0]);
  });

  test("failing to record the evidence never turns a refusal into something the connector retries", async () => {
    const { id, token } = await paired(alice);
    await disconnect(alice, id);
    edge.refuse(to("PATCH", "connector_devices"), 503);
    expect((await edge.connector(token, heartbeat)).status).toBe(401);
    expect((await disconnect(alice, id)).body.providerSide.state).toBe("awaiting_connector");
    expect(edge.pendingRules()).toBe(0);
  });

  /* ----------------------------------------------------------------- unpair */

  test("unpair: revokes a live pairing, can be repeated, and is evidence after a disconnect", async () => {
    const { id, token } = await paired(alice);
    expect(await edge.connector(token, { action: "unpair" })).toEqual({
      status: 200,
      body: { ok: true },
    });
    const [device] = await rows("connector_devices", "connection_id", id);
    expect(device!["revoked_at"]).not.toBeNull();
    expect((await edge.connector(token, { action: "unpair" })).status).toBe(200);
    expect((await rows("connector_devices", "connection_id", id))[0]).toMatchObject({
      revoked_at: device!["revoked_at"],
      unpaired_at: device!["unpaired_at"],
    });
    expect((await edge.connector(token, push(1))).status).toBe(401);
    expect((await connection(id))!["status"]).toBe("connected");

    const other = await paired(alice);
    await disconnect(alice, other.id);
    expect((await edge.connector(other.token, { action: "unpair" })).status).toBe(200);
    expect((await disconnect(alice, other.id)).body.providerSide).toEqual({
      state: "connector_stopped",
      computers: 1,
      confirmed: 1,
    });
    expect((await edge.connector("not-a-token", { action: "unpair" })).status).toBe(401);
  });

  test("two computers: one confirmation is not two", async () => {
    const { id, token } = await paired(alice);
    await claim(await code(alice, id));
    await disconnect(alice, id);
    await edge.connector(token, { action: "unpair" });
    expect((await disconnect(alice, id)).body.providerSide).toEqual({
      state: "awaiting_connector",
      computers: 2,
      confirmed: 1,
    });
  });

  test("nothing was ever paired: there is nothing to revoke, and it says so", async () => {
    const id = await connectMt5(alice);
    expect((await disconnect(alice, id)).body).toMatchObject({
      providerSide: { state: "nothing_to_revoke" },
      warning: "The imported history has been kept.",
    });
  });

  /* ------------------------------------------------------------- cross-user */

  test("another trader's connection answers exactly like one that never existed, and is untouched", async () => {
    const { id, token } = await paired(alice);
    const before = [await connection(id), await live(id)];
    const [device] = await rows("connector_devices", "connection_id", id);
    const absent = crypto.randomUUID();
    for (const purge of [false, true])
      expect(await disconnect(bob, id, purge)).toEqual(await disconnect(bob, absent, purge));
    expect(await disconnect(bob, "not-a-uuid")).toEqual(await disconnect(bob, absent));
    for (const action of ["connector-pair", "verify", "sync", "reconcile"])
      expect(await edge.api(bob, { action, connectionId: id })).toEqual(
        await edge.api(bob, { action, connectionId: absent }),
      );
    expect(await edge.api(bob, { action: "connector-revoke", deviceId: device!["id"] })).toEqual(
      await edge.api(bob, { action: "connector-revoke", deviceId: absent }),
    );
    expect([await connection(id), await live(id)]).toEqual(before);
    expect((await edge.connector(token, heartbeat)).status).toBe(200);
  });

  test("the database functions and tables cannot be used directly by a browser", async () => {
    const { id } = await paired(alice);
    const anon = createClient(URL_, ANON, { auth: { persistSession: false } });
    for (const client of [anon, alice.client, bob.client]) {
      for (const fn of ["disconnect_provider_connection", "purge_provider_connection"]) {
        const { error } = await client.rpc(fn, { p_user_id: alice.id, p_connection_id: id });
        expect(error?.code).toBe("42501");
      }
      expect(
        (await client.rpc("provider_connection_retire", { p_connection: id })).error?.code,
      ).toBe("42501");
      expect((await client.from("connector_devices").select("id, token_hash")).data ?? []).toEqual(
        [],
      );
      expect((await client.from("provider_credentials").select("*")).data ?? []).toEqual([]);
      await client.from("provider_connections").update({ status: "disconnected" }).eq("id", id);
    }
    expect((await connection(id))!["status"]).toBe("connected");
  });

  /* ------------------------------------------------------- account deletion */

  const residue = async (userId: string) => {
    const left: string[] = [];
    for (const table of ["provider_connections", ...CONNECTION_TABLES, ...ACCOUNT_TABLES])
      if ((await rows(table, "user_id", userId)).length > 0) left.push(table);
    return left;
  };

  test("deleting the account removes every connection row, and the old token stops working", async () => {
    const user = await edge.user();
    const { token } = await paired(user);
    await edge.connector(token, push(1));
    const exchange = await connectBybit(user);
    await edge.api(user, { action: "sync", connectionId: exchange });
    const other = await paired(user);
    await disconnect(user, other.id);
    expect((await edge.service.auth.admin.deleteUser(user.id)).error).toBeNull();
    expect(await residue(user.id)).toEqual([]);
    for (const t of [token, other.token]) {
      expect((await edge.connector(t, push(2))).status).toBe(401);
      expect((await edge.connector(t, { action: "unpair" })).status).toBe(401);
    }
    expect(await residue(user.id)).toEqual([]);
  });

  test("the documented order (disconnect everything, then delete) succeeds first time under load", async () => {
    let overlapped = 0;
    await Promise.all(
      Array.from({ length: 6 }, async (_, i) => {
        const user = await edge.user();
        const { token } = await paired(user);
        const pushes = Array.from({ length: 5 }, (_, n) => edge.connector(token, push(n + 1)));
        await Bun.sleep(i * 15);
        const stopped = await edge.service
          .from("provider_connections")
          .update({ status: "disconnected" })
          .eq("user_id", user.id);
        expect(stopped.error).toBeNull();
        expect((await edge.service.auth.admin.deleteUser(user.id)).error).toBeNull();
        const statuses = (await Promise.all(pushes)).map((r) => r.status);
        overlapped += statuses.filter((s) => s !== 200).length;
        expect(await residue(user.id)).toEqual([]);
      }),
    );
    expect(overlapped).toBeGreaterThan(0);
  });

  test("deleting without disconnecting first: may need a retry, never leaves anything behind", async () => {
    await Promise.all(
      Array.from({ length: 6 }, async (_, i) => {
        const user = await edge.user();
        const { token } = await paired(user);
        const pushes = Array.from({ length: 5 }, (_, n) => edge.connector(token, push(n + 1)));
        await Bun.sleep(i * 15);
        let attempts = 1;
        while ((await edge.service.auth.admin.deleteUser(user.id)).error !== null && attempts < 5)
          attempts += 1;
        await Promise.all(pushes);
        expect(attempts).toBeLessThan(5);
        expect(await residue(user.id)).toEqual([]);
      }),
    );
  });

  /* ---------------------------------------------------------------- cTrader */

  test("cTrader: a user's broker connection, credentials and trades are byte-for-byte unchanged", async () => {
    const columns = await edge.service
      .from("broker_connections")
      .insert({
        user_id: alice.id,
        platform: "ctrader",
        label: "cT",
        account_login: "1",
        status: "connected",
      })
      .select("id")
      .single();
    expect(columns.error).toBeNull();
    const snapshot = async () =>
      JSON.stringify([
        await rows("broker_connections", "user_id", alice.id),
        await rows("broker_credentials", "connection_id", columns.data!.id),
        await rows("broker_trades", "user_id", alice.id),
      ]);
    const before = await snapshot();
    const { id } = await paired(alice);
    await disconnect(alice, id);
    await disconnect(alice, id, true);
    expect(await snapshot()).toBe(before);
    // And its own writes are not fenced by the new rule.
    expect(
      (
        await edge.service
          .from("broker_connections")
          .update({ status: "error" })
          .eq("id", columns.data!.id)
      ).error,
    ).toBeNull();
    expect(
      (
        await edge.service
          .from("broker_connections")
          .update({ status: "connected" })
          .eq("id", columns.data!.id)
      ).error,
    ).toBeNull();
  });
});
