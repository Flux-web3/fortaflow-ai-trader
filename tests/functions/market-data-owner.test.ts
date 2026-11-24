import { describe, expect, test } from "bun:test";
import {
  isOwnerUser,
  isUuid,
  resolveSupabaseUserId,
} from "../../supabase/functions/market-data/auth.ts";
import { isMarketDataProviderEnabled } from "../../supabase/functions/market-data/policy.ts";
import { json } from "../../supabase/functions/market-data/shared.ts";

const OWNER = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const CONFIG = {
  supabaseUrl: "https://staging-project.supabase.co",
  anonKey: "staging-anon-key",
};

describe("market-data owner authentication", () => {
  test("requires a bearer token and does not call Auth without one", async () => {
    let called = false;
    const result = await resolveSupabaseUserId(
      new Request("https://local.test/market-data"),
      CONFIG,
      async () => {
        called = true;
        return new Response("{}");
      },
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
    const result = await resolveSupabaseUserId(request, CONFIG, async (input, init) => {
      requestedUrl = String(input);
      requestedInit = init;
      requestedHeaders = new Headers(init?.headers);
      return new Response(JSON.stringify({ id: OWNER }), { status: 200 });
    });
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
      async () => new Response("{}", { status: 401 }),
    );
    expect(result.kind).toBe("unauthenticated");
  });

  test("Auth outage fails closed as unavailable", async () => {
    const result = await resolveSupabaseUserId(
      new Request("https://local.test/market-data", { headers: { Authorization: "Bearer token" } }),
      CONFIG,
      async () => new Response("{}", { status: 503 }),
    );
    expect(result.kind).toBe("unavailable");
  });

  test("malformed Auth response cannot establish an identity", async () => {
    const result = await resolveSupabaseUserId(
      new Request("https://local.test/market-data", { headers: { Authorization: "Bearer token" } }),
      CONFIG,
      async () => new Response(JSON.stringify({ id: "not-a-uuid" }), { status: 200 }),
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
  test("all live providers remain disabled until their exact rights are approved", () => {
    expect(isMarketDataProviderEnabled("binance")).toBe(false);
    expect(isMarketDataProviderEnabled("yahoo")).toBe(false);
  });
});
