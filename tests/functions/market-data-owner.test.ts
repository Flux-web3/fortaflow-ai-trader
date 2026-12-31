import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  isOwnerUser,
  isUuid,
  resolveSupabaseUserId,
} from "../../supabase/functions/market-data/auth.ts";
import { mayAsk } from "../../supabase/functions/market-data/policy.ts";
import { json } from "../../supabase/functions/market-data/shared.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const CONFIG = {
  supabaseUrl: "https://staging-project.supabase.co",
  anonKey: "staging-anon-key",
};

/** Bun's `fetch` type also has `preconnect`, which these stand-ins do not need. */
const asFetch = (stand: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) =>
  stand as unknown as typeof fetch;

describe("market-data owner authentication", () => {
  test("requires a bearer token and does not call Auth without one", async () => {
    let called = false;
    const result = await resolveSupabaseUserId(
      new Request("https://local.test/market-data"),
      CONFIG,
      asFetch(async () => {
        called = true;
        return new Response("{}");
      }),
    );
    expect(result.kind).toBe("unauthenticated");
    expect(called).toBe(false);
  });

  test("resolves the user through Supabase Auth, not request JSON", async () => {
    let requestedUrl = "";
    let requestedHeaders: Headers | undefined;
    let requestedInit: RequestInit | undefined;
    const request = new Request("https://local.test/market-data", {
      method: "POST",
      headers: { Authorization: "Bearer signed-user-jwt" },
      body: JSON.stringify({ user_id: OTHER }),
    });
    const result = await resolveSupabaseUserId(
      request,
      CONFIG,
      asFetch(async (input, init) => {
        requestedUrl = String(input);
        requestedInit = init;
        requestedHeaders = new Headers(init?.headers);
        return new Response(JSON.stringify({ id: OWNER }), { status: 200 });
      }),
    );
    expect(result).toEqual({ kind: "authenticated", userId: OWNER });
    expect(requestedUrl).toBe("https://staging-project.supabase.co/auth/v1/user");
    expect(requestedHeaders?.get("apikey")).toBe(CONFIG.anonKey);
    expect(requestedHeaders?.get("Authorization")).toBe("Bearer signed-user-jwt");
    expect(requestedInit?.cache).toBe("no-store");
    expect(requestedInit?.redirect).toBe("error");
    expect(requestedInit?.signal).toBeInstanceOf(AbortSignal);
  });

  test("invalid JWT is unauthenticated", async () => {
    const result = await resolveSupabaseUserId(
      new Request("https://local.test/market-data", { headers: { Authorization: "Bearer bad" } }),
      CONFIG,
      asFetch(async () => new Response("{}", { status: 401 })),
    );
    expect(result.kind).toBe("unauthenticated");
  });

  test("Auth outage fails closed as unavailable", async () => {
    const result = await resolveSupabaseUserId(
      new Request("https://local.test/market-data", { headers: { Authorization: "Bearer token" } }),
      CONFIG,
      asFetch(async () => new Response("{}", { status: 503 })),
    );
    expect(result.kind).toBe("unavailable");
  });

  test("malformed Auth response cannot establish an identity", async () => {
    const result = await resolveSupabaseUserId(
      new Request("https://local.test/market-data", { headers: { Authorization: "Bearer token" } }),
      CONFIG,
      asFetch(async () => new Response(JSON.stringify({ id: "not-a-uuid" }), { status: 200 })),
    );
    expect(result.kind).toBe("unauthenticated");
  });

  test("owner comparison requires valid UUIDs and exact identity", () => {
    expect(isUuid(OWNER)).toBe(true);
    expect(isUuid("not-a-uuid")).toBe(false);
    expect(isOwnerUser(OWNER, OWNER)).toBe(true);
    expect(isOwnerUser(OWNER.toUpperCase(), OWNER)).toBe(true);
    expect(isOwnerUser(OTHER, OWNER)).toBe(false);
    expect(isOwnerUser(OWNER, "not-a-uuid")).toBe(false);
  });
});

test("all JSON responses are private and non-cacheable", () => {
  const response = json({ ok: true });
  expect(response.headers.get("Cache-Control")).toBe("private, no-store");
});

describe("market-data source policy", () => {
  test("Yahoo is never asked, and its adapter is gone", () => {
    expect(mayAsk("yahoo")).toBe(false);
    expect(mayAsk("binance")).toBe(true);
    expect(existsSync(join(import.meta.dir, "../../supabase/functions/market-data/yahoo.ts"))).toBe(
      false,
    );
  });
});

describe("the function itself", () => {
  const real = { fetch: globalThis.fetch, Deno: (globalThis as { Deno?: unknown }).Deno };
  let env: Record<string, string | undefined> = {};
  let signedIn: string | null = OWNER;
  let asked: string[] = [];
  let handler: (request: Request) => Promise<Response>;

  beforeAll(async () => {
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      asked.push(url.host);
      if (url.pathname === "/auth/v1/user")
        return signedIn ? Response.json({ id: signedIn }) : new Response("{}", { status: 401 });
      return Response.json([[Date.UTC(2026, 0, 1), "1", "2", "0.5", "1.5", "10"]]);
    }) as unknown as typeof fetch;
    (globalThis as { Deno?: unknown }).Deno = {
      env: { get: (name: string) => env[name] },
      serve: (serve: typeof handler) => {
        handler = serve;
      },
    };
    await import(join(import.meta.dir, "../../supabase/functions/market-data/index.ts"));
  });
  afterAll(() => {
    globalThis.fetch = real.fetch;
    (globalThis as { Deno?: unknown }).Deno = real.Deno;
  });
  beforeEach(() => {
    env = {
      SUPABASE_URL: CONFIG.supabaseUrl,
      SUPABASE_ANON_KEY: CONFIG.anonKey,
      MARKET_DATA_OWNER_USER_ID: OWNER,
    };
    signedIn = OWNER;
    asked = [];
  });
  const AUTH = new URL(CONFIG.supabaseUrl).host;
  const ask = (instrument: string, extra: object = {}) =>
    handler(
      new Request("https://local.test/market-data", {
        method: "POST",
        headers: { Authorization: "Bearer signed-user-jwt" },
        body: JSON.stringify({
          instrument,
          timeframe: "H1",
          from: "2026-01-01",
          to: "2026-01-02",
          ...extra,
        }),
      }),
    );

  test("the owner gets Binance prices, and nothing in between may keep them", async () => {
    const response = await ask("BTC/USD");
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("private, no-store");
    expect(await response.json()).toMatchObject({ provider: "binance", ticker: "BTCUSDT" });
    expect(asked).toEqual([AUTH, "api.binance.com"]);
  });

  test("anybody else is refused before a price is asked for, whatever the request says", async () => {
    signedIn = OTHER;
    const response = await ask("BTC/USD", { user_id: OWNER, owner: OWNER });
    expect(response.status).toBe(403);
    expect(asked).toEqual([AUTH]);
    signedIn = null;
    expect((await ask("BTC/USD")).status).toBe(401);
    expect(asked).toEqual([AUTH, AUTH]);
  });

  test("without a valid owner setting nobody is answered, not even the owner", async () => {
    for (const value of [undefined, "", "true", "*", `${OWNER},${OTHER}`]) {
      env["MARKET_DATA_OWNER_USER_ID"] = value;
      expect((await ask("BTC/USD")).status).toBe(503);
    }
    expect(asked).toEqual([]);
  });

  test("the owner cannot get Yahoo prices either, by any spelling", async () => {
    for (const name of ["EUR/USD", "XAU/USD", "US100", "^GSPC", "EURUSD=X", "GC=F", "AAPL"]) {
      const response = await ask(name);
      expect([name, response.status]).toEqual([name, 400]);
      expect(((await response.json()) as { error: string }).error).toContain("licensed");
    }
    expect(asked.filter((host) => host !== AUTH)).toEqual([]);
  });
});
