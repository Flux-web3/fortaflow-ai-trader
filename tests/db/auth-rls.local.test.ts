/**
 * REAL Supabase Auth + RLS against the LOCAL stack (`supabase start`). No mocks: every
 * response here comes from GoTrue, PostgREST and Postgres.
 *
 * Runs when LOCAL_SUPABASE_URL / LOCAL_SUPABASE_ANON_KEY / LOCAL_SUPABASE_SERVICE_ROLE_KEY
 * are set (scripts/local-supabase/test.sh sets them from `supabase status`). Without them
 * the suite is SKIPPED, visibly — unless REQUIRE_LOCAL_SUPABASE=1 (CI), in which case a
 * missing stack is a failure, so a skip can never be reported as a pass.
 *
 * The URL must be loopback. The service-role key is used only to set up and to read
 * ground truth server-side; every assertion about isolation is made with a user's own
 * access token or the anon key, because "RLS works" means the database refused, not that
 * a UI hid something.
 *
 * Preconditions: `node scripts/local-supabase/seed.mjs` has run (users A and B).
 */
import { createHmac, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const URL_ = process.env["LOCAL_SUPABASE_URL"] ?? "";
const ANON = process.env["LOCAL_SUPABASE_ANON_KEY"] ?? "";
const SERVICE = process.env["LOCAL_SUPABASE_SERVICE_ROLE_KEY"] ?? "";
const JWT_SECRET = process.env["LOCAL_SUPABASE_JWT_SECRET"] ?? "";
const configured = Boolean(URL_ && ANON && SERVICE);
const required = process.env["REQUIRE_LOCAL_SUPABASE"] === "1";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
if (configured && !LOOPBACK.has(new URL(URL_).hostname))
  throw new Error("auth-rls.local.test.ts refuses to run against a non-loopback Supabase URL");

// Mirrors scripts/local-supabase/env.mjs TEST_USERS (local-only credentials).
const A = {
  id: "aaaaaaaa-0000-4000-8000-00000000000a",
  email: "trader.a@fortaflow.example.test",
  password: "local-only-trader-a-1",
  strategyId: "aaaaaaaa-5555-4000-8000-00000000000a",
};
const B = {
  id: "bbbbbbbb-0000-4000-8000-00000000000b",
  email: "trader.b@fortaflow.example.test",
  password: "local-only-trader-b-1",
  strategyId: "bbbbbbbb-5555-4000-8000-00000000000b",
};

describe("local Supabase availability", () => {
  test(
    configured
      ? "local stack configured"
      : "SKIPPED: local Supabase not configured (set REQUIRE_LOCAL_SUPABASE=1 to fail instead)",
    () => {
      if (required) expect(configured).toBe(true);
    },
  );
});

/** A memory storage adapter so a second client can "restore" a persisted session. */
function memoryStorage() {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    dump: () => new Map(m),
  };
}

function client(storage = memoryStorage()): SupabaseClient {
  return createClient(URL_, ANON, {
    auth: { storage, persistSession: true, autoRefreshToken: false, detectSessionInUrl: false },
  });
}

async function rest(
  path: string,
  token: string | null,
  init: { method?: string; body?: unknown; prefer?: string } = {},
) {
  const headers: Record<string, string> = { apikey: ANON, "content-type": "application/json" };
  if (token) headers["authorization"] = `Bearer ${token}`;
  if (init.prefer) headers["prefer"] = init.prefer;
  const res = await fetch(`${URL_}/rest/v1/${path}`, {
    method: init.method ?? "GET",
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, json };
}

/** Ground truth, read server-side with the service role (bypasses RLS by design). */
async function truth(path: string) {
  const res = await fetch(`${URL_}/rest/v1/${path}`, {
    headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` },
  });
  return (await res.json()) as Array<Record<string, unknown>>;
}

function hs256(payload: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = enc({ alg: "HS256", typ: "JWT" });
  const body = enc(payload);
  const sig = createHmac("sha256", JWT_SECRET).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

describe.skipIf(!configured)("real Supabase Auth (local GoTrue)", () => {
  const created: string[] = [];
  afterAll(async () => {
    for (const id of created)
      await fetch(`${URL_}/auth/v1/admin/users/${id}`, {
        method: "DELETE",
        headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` },
      });
  });

  test("sign-up creates a user, a session and (via trigger) a not-yet-onboarded profile", async () => {
    const c = client();
    const email = `signup-${randomUUID().slice(0, 8)}@fortaflow.example.test`;
    const { data, error } = await c.auth.signUp({ email, password: "local-only-signup-1" });
    expect(error).toBeNull();
    expect(data.user?.email).toBe(email);
    expect(data.session?.access_token).toBeTruthy(); // confirmations are off locally
    if (data.user) created.push(data.user.id);
    const { data: prof } = await c.from("profiles").select("id,email,onboarded").maybeSingle();
    expect(prof).toMatchObject({ id: data.user?.id, email, onboarded: false });
  });

  test("sign-in with the right password works; the wrong one is refused by GoTrue", async () => {
    const c = client();
    const ok = await c.auth.signInWithPassword({ email: A.email, password: A.password });
    expect(ok.error).toBeNull();
    expect(ok.data.user?.id).toBe(A.id);
    const bad = await client().auth.signInWithPassword({ email: A.email, password: "wrong-pass" });
    expect(bad.data.session).toBeNull();
    expect(bad.error?.status).toBe(400);
    expect(bad.error?.code).toBe("invalid_credentials");
  });

  test("a persisted session is restored by a new client on the same storage", async () => {
    const storage = memoryStorage();
    const c1 = client(storage);
    await c1.auth.signInWithPassword({ email: A.email, password: A.password });
    const c2 = client(storage);
    const { data } = await c2.auth.getSession();
    expect(data.session?.user.id).toBe(A.id);
    const { data: u } = await c2.auth.getUser(); // validated by the server, not just decoded
    expect(u.user?.id).toBe(A.id);
  });

  test("refresh issues a new access token that the API accepts", async () => {
    const c = client();
    const s1 = (await c.auth.signInWithPassword({ email: A.email, password: A.password })).data
      .session;
    const r = await c.auth.refreshSession();
    expect(r.error).toBeNull();
    expect(r.data.session?.refresh_token).not.toBe(s1?.refresh_token); // rotation is on
    const res = await rest("profiles?select=id", r.data.session?.access_token ?? null);
    expect(res.json).toEqual([{ id: A.id }]);
  });

  test("sign-out revokes the refresh token server-side", async () => {
    const c = client();
    const s = (await c.auth.signInWithPassword({ email: A.email, password: A.password })).data
      .session;
    const refresh = s?.refresh_token ?? "";
    expect((await c.auth.signOut()).error).toBeNull();
    expect((await c.auth.getSession()).data.session).toBeNull();
    const reuse = await fetch(`${URL_}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { apikey: ANON, "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: refresh }),
    });
    expect(reuse.status).toBe(400);
    // GoTrue also refuses the (still unexpired) access token: its session is gone.
    const user = await fetch(`${URL_}/auth/v1/user`, {
      headers: { apikey: ANON, authorization: `Bearer ${s?.access_token ?? ""}` },
    });
    expect([401, 403]).toContain(user.status);
  });

  test("invalid and expired tokens are rejected by GoTrue and PostgREST", async () => {
    const garbage = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.bad";
    expect((await rest("profiles?select=id", garbage)).status).toBe(401);
    const u = await fetch(`${URL_}/auth/v1/user`, {
      headers: { apikey: ANON, authorization: `Bearer ${garbage}` },
    });
    expect([401, 403]).toContain(u.status);
    if (JWT_SECRET) {
      const now = Math.floor(Date.now() / 1000);
      const expired = hs256({
        sub: A.id,
        role: "authenticated",
        aud: "authenticated",
        exp: now - 60,
        iat: now - 3600,
      });
      const r = await rest("profiles?select=id", expired);
      expect(r.status).toBe(401);
      expect(JSON.stringify(r.json)).toMatch(/expired/i);
    }
  });

  test("user switching on one client: B replaces A completely", async () => {
    const c = client();
    // Other suites (e.g. the browser E2E) may add rows for A or B on the same local stack, so
    // assert ownership rather than an exact row set: own seeded row present, every row the
    // caller's, the other user's seeded row absent.
    await c.auth.signInWithPassword({ email: A.email, password: A.password });
    const asA = (await c.from("strategies").select("id,user_id")).data ?? [];
    expect(asA.map((r) => r.id)).toContain(A.strategyId);
    expect(asA.every((r) => r.user_id === A.id)).toBe(true);
    expect(asA.map((r) => r.id)).not.toContain(B.strategyId);
    await c.auth.signOut();
    await c.auth.signInWithPassword({ email: B.email, password: B.password });
    expect((await c.auth.getUser()).data.user?.id).toBe(B.id);
    const asB = (await c.from("strategies").select("id,user_id")).data ?? [];
    expect(asB.map((r) => r.id)).toContain(B.strategyId);
    expect(asB.every((r) => r.user_id === B.id)).toBe(true);
    expect(asB.map((r) => r.id)).not.toContain(A.strategyId);
  });
});

describe.skipIf(!configured)("RLS with two real users (database-enforced)", () => {
  let tokA = "";
  let tokB = "";
  beforeAll(async () => {
    const a = await client().auth.signInWithPassword({ email: A.email, password: A.password });
    const b = await client().auth.signInWithPassword({ email: B.email, password: B.password });
    tokA = a.data.session?.access_token ?? "";
    tokB = b.data.session?.access_token ?? "";
    expect(tokA && tokB).toBeTruthy();
  });

  test("profile and strategy loading return only the caller's rows", async () => {
    expect((await rest("profiles?select=id,onboarded", tokA)).json).toEqual([
      { id: A.id, onboarded: true },
    ]);
    expect((await rest("profiles?select=id,onboarded", tokB)).json).toEqual([
      { id: B.id, onboarded: true },
    ]);
    // Ownership, not an exact row set (other suites may add A's rows on a shared stack).
    const rows = (await rest("strategies?select=id,user_id", tokA)).json as Array<{
      id: string;
      user_id: string;
    }>;
    expect(rows).toContainEqual({ id: A.strategyId, user_id: A.id });
    expect(rows.every((r) => r.user_id === A.id)).toBe(true);
    expect(rows.map((r) => r.id)).not.toContain(B.strategyId);
  });

  test("ID tampering: A asking for B's rows by id gets nothing", async () => {
    expect((await rest(`strategies?id=eq.${B.strategyId}`, tokA)).json).toEqual([]);
    expect((await rest(`profiles?id=eq.${B.id}`, tokA)).json).toEqual([]);
    expect((await rest(`strategies?user_id=eq.${B.id}`, tokA)).json).toEqual([]);
  });

  test("A cannot update or delete B's rows; ground truth is unchanged", async () => {
    const upd = await rest(`strategies?id=eq.${B.strategyId}`, tokA, {
      method: "PATCH",
      body: { name: "hijacked" },
      prefer: "return=representation",
    });
    expect([upd.status, upd.json]).toEqual([200, []]);
    const del = await rest(`strategies?id=eq.${B.strategyId}`, tokA, {
      method: "DELETE",
      prefer: "return=representation",
    });
    expect([del.status, del.json]).toEqual([200, []]);
    const profUpd = await rest(`profiles?id=eq.${B.id}`, tokA, {
      method: "PATCH",
      body: { name: "hijacked" },
      prefer: "return=representation",
    });
    expect(profUpd.json).toEqual([]);
    const row = (await truth(`strategies?id=eq.${B.strategyId}&select=name,user_id`))[0];
    expect(row).toMatchObject({ user_id: B.id });
    expect(row?.["name"]).not.toBe("hijacked");
    expect((await truth(`profiles?id=eq.${B.id}&select=name`))[0]?.["name"]).not.toBe("hijacked");
  });

  test("A cannot create a row owned by B, nor move their own row to B", async () => {
    const ins = await rest("strategies", tokA, {
      method: "POST",
      body: { user_id: B.id, name: "planted", timeframe: "H1" },
    });
    expect(ins.status).toBe(403);
    // Since 0023 a direct strategy INSERT is refused by the version write guard (a BEFORE
    // trigger, so it fires before the RLS check); before 0023, by RLS. Either way the
    // database refused and no row exists for B. strategy_drafts (0024) covers the pure
    // RLS case in strategy-builder.local.test.ts.
    expect(JSON.stringify(ins.json)).toMatch(
      /row-level security|a strategy is created with its first version by create_strategy/,
    );
    const move = await rest(`strategies?id=eq.${A.strategyId}`, tokA, {
      method: "PATCH",
      body: { user_id: B.id },
    });
    expect(move.status).toBe(403);
    expect((await truth(`strategies?id=eq.${A.strategyId}&select=user_id`))[0]?.["user_id"]).toBe(
      A.id,
    );
  });

  test("anon (no user token) reads nothing and cannot write", async () => {
    expect((await rest("strategies?select=id", null)).json).toEqual([]);
    expect((await rest("profiles?select=id", null)).json).toEqual([]);
    const ins = await rest("strategies", null, {
      method: "POST",
      body: { user_id: A.id, name: "anon", timeframe: "H1" },
    });
    expect([401, 403]).toContain(ins.status);
  });

  test("credential tables are not readable by authenticated users at all", async () => {
    for (const t of ["broker_credentials", "provider_credentials"]) {
      const r = await rest(`${t}?select=*`, tokA);
      expect(r.status).toBe(403); // permission denied (no grant), not merely an empty set
    }
  });

  test("the service-role key is distinct from the anon key the browser receives", () => {
    const role = (jwt: string) =>
      JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()).role as string;
    expect(role(ANON)).toBe("anon");
    expect(role(SERVICE)).toBe("service_role");
  });
});
