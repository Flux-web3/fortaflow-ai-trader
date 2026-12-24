/**
 * SPR-09 through the REAL local Auth, PostgREST, Postgres and Storage: export and deletion of
 * whole accounts (FFB-048), the attempt record (FFB-023) and the measurement consent
 * (FFB-021). Every test makes its own users; the seeded ones are left alone.
 *
 * Skipped visibly without LOCAL_SUPABASE_*; a failure when REQUIRE_LOCAL_SUPABASE=1 (CI).
 */
import { memoryStore, memoryWitness } from "./memory-store.ts";
import { beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { buildExport } from "../../src/lib/account/buildExport.ts";
import { exportSource } from "../../src/lib/account/exportSource.ts";
import { EXPORT_TABLES, NOT_EXPORTED } from "../../src/lib/account/exportRegistry.ts";
import { deleteAccount, type DeletionPorts } from "../../supabase/functions/account-data/core.ts";
import type { RecordStore } from "../../supabase/functions/account-data/records.ts";

// Loaded by path: check:edge types it against the real client; this config has only a stub.
import type { Witness } from "../../supabase/functions/account-data/witness.ts";

const { deletionPorts } = (await import(
  join(import.meta.dir, "../../supabase/functions/account-data/adapter.ts")
)) as {
  deletionPorts: (
    db: SupabaseClient,
    remove: (id: string) => Promise<void>,
    stores: readonly RecordStore[],
    witness: Witness,
  ) => DeletionPorts;
};
const kept = [memoryStore(), memoryStore()];

const URL_ = process.env["LOCAL_SUPABASE_URL"] ?? "";
const witness = memoryWitness("this project");
const ANON = process.env["LOCAL_SUPABASE_ANON_KEY"] ?? "";
const SERVICE = process.env["LOCAL_SUPABASE_SERVICE_ROLE_KEY"] ?? "";
const configured = Boolean(URL_ && ANON && SERVICE);
const required = process.env["REQUIRE_LOCAL_SUPABASE"] === "1";
if (configured && !["127.0.0.1", "localhost", "::1", "[::1]"].includes(new URL(URL_).hostname))
  throw new Error("account-data.local.test.ts refuses a non-loopback Supabase URL");

test("local Supabase is configured when required", () => {
  if (required) expect(configured).toBe(true);
});

const options = { auth: { persistSession: false, autoRefreshToken: false } };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const DEFINITION = {
  name: "Mine",
  description: "",
  market: "Forex",
  instruments: ["EUR/USD"],
  timeframe: "H1",
  sessions: [],
  entry_conditions: [],
  exit_conditions: [],
  actions: [],
  risk: {},
};
const ok = <T extends { error: unknown }>(r: T): T => {
  if (r.error) throw new Error(JSON.stringify(r.error));
  return r;
};

(configured ? describe : describe.skip)("whole accounts", () => {
  let admin: SupabaseClient;
  beforeAll(() => {
    admin = createClient(URL_, SERVICE, options);
  });

  async function person(files = 2) {
    const email = `spr09-${randomUUID()}@fortaflow.example.test`;
    const password = randomUUID();
    const made = ok(await admin.auth.admin.createUser({ email, password, email_confirm: true }));
    const id = made.data.user!.id;
    const db = createClient(URL_, ANON, options);
    ok(await db.auth.signInWithPassword({ email, password }));
    ok(
      await db.rpc("create_strategy", {
        p_strategy: DEFINITION,
        p_change_summary: "First version",
        p_authoring: null,
        p_request_id: randomUUID(),
      }),
    );
    const connection = ok(
      await admin
        .from("broker_connections")
        .insert({
          user_id: id,
          platform: "mt5",
          label: "x",
          account_login: "1",
          external_account_id: `ext-${id}`,
        })
        .select("id")
        .single(),
    ).data as { id: string };
    ok(
      await admin
        .from("broker_credentials")
        .insert({ connection_id: connection.id, user_id: id, secret: { access_token: "t" } }),
    );
    for (let i = 0; i < files; i += 1) {
      ok(
        await db.storage
          .from("journal-images")
          .upload(`${id}/${randomUUID()}.png`, PNG, { contentType: "image/png" }),
      );
    }
    return { id, email, password, db };
  }
  const held = async (id: string) =>
    ok(await admin.rpc("account_footprint", { p_user: id })).data as Record<string, number>;
  const receipt = async (id: string) =>
    ok(await admin.from("account_deletion_receipts").select("*").eq("id", id).single())
      .data as Record<string, unknown>;

  test("every table that can hold a person's data is exported or declared left out", async () => {
    const res = await fetch(`${URL_}/rest/v1/`, {
      headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` },
    });
    const { definitions } = (await res.json()) as {
      definitions: Record<string, { properties?: Record<string, unknown> }>;
    };
    const personal = Object.entries(definitions)
      .filter(([, d]) => d.properties && "user_id" in d.properties)
      .map(([name]) => name);
    expect(personal.length).toBeGreaterThan(30);
    const known = new Set([...EXPORT_TABLES.map((t) => t.table), ...Object.keys(NOT_EXPORTED)]);
    expect(personal.filter((t) => !known.has(t))).toEqual([]);
    expect([...known].filter((t) => !(t in definitions))).toEqual([]);
  });

  test("an export holds one person's rows and files, and only theirs", async () => {
    const [me, other] = await Promise.all([person(), person()]);
    const { manifest, entries } = await buildExport(exportSource(me.db, me.id));
    expect(manifest.tables["strategies"]?.rows).toBe(1);
    expect(manifest.tables["profiles"]?.rows).toBe(1);
    expect(manifest.tables["broker_connections"]?.rows).toBe(1);
    expect(Object.keys(manifest.tables)).toHaveLength(EXPORT_TABLES.length);
    expect(entries.filter((e) => e.name.startsWith("files/")).map((e) => e.bytes)).toEqual([
      PNG,
      PNG,
    ]);
    const all = entries.map((e) => new TextDecoder().decode(e.bytes)).join("\n");
    expect(all).toContain(me.id);
    expect(all).not.toContain(other.id);
    expect(all).not.toContain("access_token");
  });

  test("deletion leaves no row, file or token, and touches nobody else", async () => {
    const [me, other] = await Promise.all([person(3), person(1)]);
    const removed: string[] = [];
    const ports = deletionPorts(admin, async (id) => void removed.push(id), kept, witness);
    const before = await held(me.id);
    expect(before["storage.objects"]).toBe(3);
    const otherBefore = await held(other.id);

    const result = await deleteAccount(ports, me.id, { proceedWithoutRemote: false });
    expect(result.status).toBe("completed");
    expect(removed).toEqual([`ext-${me.id}`]);
    expect(await held(me.id)).toEqual({});
    expect(await held(other.id)).toEqual(otherBefore);

    const signIn = await createClient(URL_, ANON, options).auth.signInWithPassword(me);
    expect(signIn.error).not.toBeNull();
    const row = await receipt(result.receiptId);
    expect(row).toMatchObject({
      status: "completed",
      residual: {},
      files_deleted: 3,
      remote_unresolved: 0,
    });
    expect(JSON.stringify(row)).not.toContain(me.id);
    expect(JSON.stringify(row)).not.toContain(me.email);
  });

  test("a blocked deletion changes nothing and can be finished later", async () => {
    const me = await person();
    let up = false;
    const ports = deletionPorts(
      admin,
      async () => {
        if (!up) throw new Error("bridge down");
      },
      kept,
      witness,
    );
    const before = await held(me.id);
    const first = await deleteAccount(ports, me.id, { proceedWithoutRemote: false });
    expect(first).toMatchObject({ status: "blocked", reason: "remote_cleanup_failed" });
    expect(await held(me.id)).toEqual(before);
    up = true;
    expect((await deleteAccount(ports, me.id, { proceedWithoutRemote: false })).status).toBe(
      "completed",
    );
  });

  test("a signed-in person cannot read receipts or call the deletion helpers", async () => {
    const me = await person(0);
    expect((await me.db.from("account_deletion_receipts").select("id")).error).not.toBeNull();
    expect((await me.db.rpc("account_footprint", { p_user: me.id })).error).not.toBeNull();
    expect((await me.db.rpc("ops_health_snapshot")).error).not.toBeNull();
    expect((await me.db.rpc("product_events_purge")).error).not.toBeNull();
  });

  test("an attempt is its owner's, and cannot be finished by someone else", async () => {
    const [me, other] = await Promise.all([person(0), person(0)]);
    const id = randomUUID();
    ok(await me.db.rpc("begin_backtest_attempt", { p_id: id, p_timeframe: "H1" }));
    await other.db.rpc("finish_backtest_attempt", {
      p_id: id,
      p_state: "failed",
      p_reason: "unknown",
      p_backtest_id: null,
    });
    ok(
      await me.db.rpc("finish_backtest_attempt", {
        p_id: id,
        p_state: "cancelled",
        p_reason: "cancelled_by_user",
        p_backtest_id: null,
      }),
    );
    expect(
      ok(await me.db.from("backtest_attempts").select("state,reason_code").eq("id", id)).data,
    ).toEqual([{ state: "cancelled", reason_code: "cancelled_by_user" }]);
    expect(ok(await other.db.from("backtest_attempts").select("id")).data).toEqual([]);
  });

  test("measurement is off, so consent is refused and nothing is recorded", async () => {
    const me = await person(0);
    const status = ok(await me.db.rpc("product_measurement_status").single()).data as {
      enabled: boolean;
    };
    expect(status.enabled).toBe(false);
    const asked = await me.db.rpc("record_product_measurement_consent", {
      p_state: "granted",
      p_notice_version: "x",
    });
    expect(asked.error).not.toBeNull();
    expect(ok(await me.db.from("product_events").select("event_id")).data).toEqual([]);
  });
});
