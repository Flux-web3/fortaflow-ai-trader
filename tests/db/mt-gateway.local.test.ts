/**
 * FFB-134 — the managed gateway against the REAL local Supabase stack (migration 0025, real
 * GoTrue users, real RLS, real SQL lease functions), with the SIMULATED broker runtime and an
 * ingest double that authenticates devices against the real `connector_devices` table.
 *
 * What this proves: the customer-side flow (JWT → create → seal → store) and the gateway-side
 * flow (lease → credential → rotate → finish → revoke → purge) are consistent through the
 * real database. What it does NOT prove: a real MT5 terminal or broker, or the deployed
 * `connector` Edge Function. The customer has no process in this test at all.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

import {
  generateGatewayKeyPair,
  importGatewayPrivateKey,
  importGatewayPublicKey,
  sealForGateway,
} from "../../supabase/functions/integrations/core/gatewaySeal";
import type {
  HeartbeatBody,
  IngestBody,
  IngestPort,
  IngestReceipt,
} from "../../gateway/src/ingest";
import { GatewayManager } from "../../gateway/src/manager";
import { DEFAULT_LIMITS, GatewayError } from "../../gateway/src/model";
import { PostgrestControlPlane } from "../../gateway/src/postgrest";
import { InProcessRunner } from "../../gateway/src/runners";
import { SimulatedBroker, SimulatedBrokerRuntime } from "../../gateway/src/simulated";

const URL_ = process.env["LOCAL_SUPABASE_URL"] ?? "";
const ANON = process.env["LOCAL_SUPABASE_ANON_KEY"] ?? "";
const SERVICE = process.env["LOCAL_SUPABASE_SERVICE_ROLE_KEY"] ?? "";
const configured = Boolean(URL_ && ANON && SERVICE);
if (configured && !["127.0.0.1", "localhost"].includes(new URL(URL_).hostname)) {
  throw new Error("mt-gateway.local.test.ts refuses to run against a non-loopback Supabase URL");
}

const A = { email: "trader.a@fortaflow.example.test", password: "local-only-trader-a-1" };
const B = { email: "trader.b@fortaflow.example.test", password: "local-only-trader-b-1" };
const SERVER = "FortaSim-Demo";
const LOGIN = `8${String(Date.now()).slice(-8)}`;
const PW = "inv-local-S3cret!";

async function signIn(u: { email: string; password: string }): Promise<SupabaseClient> {
  const c = createClient(URL_, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
  const { error } = await c.auth.signInWithPassword(u);
  if (error) throw error;
  return c;
}

async function sha256Hex(t: string) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)));
  return Array.from(d, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Authenticates the bearer exactly as `connector/auth.ts` does: sha256 → live device row. */
class DbIngest implements IngestPort {
  readonly bodies: Array<{ device: Record<string, unknown>; body: IngestBody }> = [];
  constructor(private readonly admin: SupabaseClient) {}
  private async device(token: string) {
    const { data } = await this.admin
      .from("connector_devices")
      .select("id,user_id,connection_id,revoked_at")
      .eq("token_hash", await sha256Hex(token))
      .is("revoked_at", null)
      .maybeSingle();
    if (!data) throw new GatewayError("revoked", "401", false);
    return data as Record<string, unknown>;
  }
  async heartbeat(token: string, _b: HeartbeatBody) {
    await this.device(token);
  }
  async ingest(token: string, body: IngestBody): Promise<IngestReceipt> {
    const device = await this.device(token);
    this.bodies.push({ device, body });
    return {
      accepted: {
        account: 1,
        positions: body.positions?.length ?? 0,
        orders: body.orders.length,
        deals: body.deals.length,
      },
    };
  }
}

describe.skipIf(!configured)("managed MT gateway on the local stack (simulated broker)", () => {
  let alice: SupabaseClient;
  let bob: SupabaseClient;
  let admin: SupabaseClient;
  let connectionId = "";

  beforeAll(async () => {
    alice = await signIn(A);
    bob = await signIn(B);
    admin = createClient(URL_, SERVICE, { auth: { persistSession: false } });
  });
  afterAll(async () => {
    if (connectionId) await admin.from("provider_connections").delete().eq("id", connectionId);
  });

  test("customer connects; FortaFlow's gateway validates, backfills, and revokes", async () => {
    const pair = await generateGatewayKeyPair();
    const pub = await importGatewayPublicKey(pair.publicJwk);
    const priv = await importGatewayPrivateKey(pair.privateJwk);

    // 1. Customer (browser JWT): create + seal + store. Nothing else from the customer.
    const created = await alice.rpc("mt_gateway_create", {
      p_server: SERVER,
      p_login: LOGIN,
      p_consent_version: "mt-managed-readonly-v1",
    });
    expect(created.error).toBeNull();
    connectionId = String(created.data);
    const { data: me } = await alice.auth.getUser();
    const sealed = await sealForGateway(
      pub,
      { investorPassword: PW },
      {
        connectionId,
        userId: me.user!.id,
        server: SERVER,
        login: LOGIN,
        purpose: "mt5-investor-readonly",
      },
    );
    const stored = await alice.rpc("mt_gateway_store_credential", {
      p_connection_id: connectionId,
      p_ciphertext: sealed.ciphertext,
      p_iv: sealed.iv,
      p_key_version: sealed.keyVersion,
    });
    expect(stored.error).toBeNull();
    // The browser can never read the credential back.
    const peek = await alice.from("mt_gateway_credentials").select("*");
    expect(peek.error).not.toBeNull();

    // 2. FortaFlow's gateway, with the real SQL control plane.
    const broker = new SimulatedBroker();
    broker.addServer(SERVER, 7200);
    broker.addAccount({
      server: SERVER,
      login: LOGIN,
      investorPassword: PW,
      masterPassword: "m-pass-xx",
      currency: "USD",
      balance: 1000,
      equity: 1000,
      positions: [],
      openOrders: [],
      historyOrders: [],
      deals: [],
    });
    const ingest = new DbIngest(admin);
    const manager = new GatewayManager({
      store: new PostgrestControlPlane(URL_, SERVICE),
      key: priv,
      runner: new InProcessRunner(new SimulatedBrokerRuntime(broker), ingest, () => {}),
      limits: {
        ...DEFAULT_LIMITS,
        maxConcurrentJobs: 4,
        maxTerminals: 4,
        hostMemoryBudgetMiB: 4096,
      },
      log: { info: () => {}, warn: () => {}, error: () => {} },
      workerId: "local-test-worker",
      dataRoot: "/tmp/ffgw-local",
      requestedHistoryDays: 30,
    });
    const t1 = await manager.tick();
    expect(t1.outcomes.find((o) => o.ok)).toBeDefined();
    const t2 = await manager.tick();
    expect(t2.outcomes.some((o) => o.ok)).toBe(true);

    // Ingest saw only Alice's device, stamped with Alice's tenancy.
    expect(ingest.bodies.length).toBeGreaterThan(0);
    expect(new Set(ingest.bodies.map((b) => b.device["user_id"]))).toEqual(new Set([me.user!.id]));

    // 3. Customer sees accurate state; Bob sees nothing.
    const view = await alice
      .from("mt_gateway_connections")
      .select("state,last_success_at,history_from,history_to")
      .eq("connection_id", connectionId)
      .single();
    expect(view.data).toMatchObject({ state: "active" });
    expect(view.data!["last_success_at"]).not.toBeNull();
    expect((await bob.from("mt_gateway_connections").select("*")).data).toEqual([]);
    const audit = await alice
      .from("mt_gateway_audit")
      .select("event")
      .eq("connection_id", connectionId);
    expect(audit.data!.map((r) => r["event"])).toEqual(
      expect.arrayContaining(["created", "credential_stored", "validated", "synced"]),
    );
    expect(JSON.stringify(audit.data)).not.toContain(PW);

    // 4. Revoke: no credential, no device, no new work, instance purged.
    expect(
      (await bob.rpc("mt_gateway_revoke", { p_connection_id: connectionId })).error,
    ).not.toBeNull();
    expect(
      (await alice.rpc("mt_gateway_revoke", { p_connection_id: connectionId })).error,
    ).toBeNull();
    expect(
      (
        await admin
          .from("mt_gateway_credentials")
          .select("connection_id")
          .eq("connection_id", connectionId)
      ).data,
    ).toEqual([]);
    expect(
      (
        await admin
          .from("connector_devices")
          .select("id")
          .eq("connection_id", connectionId)
          .is("revoked_at", null)
      ).data,
    ).toEqual([]);
    const t3 = await manager.tick();
    expect(t3.purged).toBeGreaterThanOrEqual(1);
    expect(t3.started).toBe(0);
  }, 30_000);
});
