/**
 * The deployed account-data function after F-3: with an old MetaTrader row it cannot confirm
 * the bridge's copy is gone, so it stops before deleting anything and never contacts a bridge.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import * as supabaseJs from "@supabase/supabase-js";

const PROJECT = "http://project.test";
const STORES = ["https://one.test", "https://two.test"];
const records = new Map<string, string>();
const calls: string[] = [];
let enabled: string | undefined = "true";
let oldConnections: { external_account_id: string }[] = [];
let handler: (request: Request) => Promise<Response>;

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const user = {
  id: "00000000-0000-4000-8000-000000000001",
  aud: "authenticated",
  email: "me@example.test",
};
const realFetch = globalThis.fetch;
const realDeno = (globalThis as { Deno?: unknown }).Deno;

beforeAll(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    calls.push(`${method} ${url.origin}${url.pathname}`);
    if (url.pathname.endsWith("/auth/v1/user")) return reply(user);
    if (url.pathname.endsWith("/rpc/account_identifiers")) return reply([user.email]);
    if (url.pathname.endsWith("/rpc/account_data_audit"))
      return reply({ held: {}, manual: {}, mentioned: {}, blockers: [] });
    if (url.pathname.endsWith("/rpc/account_erase_login_traces"))
      return new Response(null, { status: 204 });
    if (STORES.includes(url.origin)) {
      const name = url.origin + url.pathname;
      if (method === "PUT") records.set(name, String(init?.body));
      return new Response(records.get(name), { status: records.has(name) ? 200 : 404 });
    }
    if (url.pathname.endsWith("/rpc/account_subject_digest")) return reply("digest");
    if (url.pathname.endsWith("/account_deletion_receipts"))
      return method === "PATCH"
        ? new Response(null, { status: 204 })
        : reply({ id: "r1", status: "started", deleting_at: "2026-01-01T00:00:00Z" });
    if (url.pathname.endsWith("/broker_connections")) return reply(oldConnections);
    if (method === "PATCH" && url.pathname.endsWith("/provider_connections"))
      return new Response(null, { status: 204 });
    if (url.pathname.endsWith("/storage/v1/bucket")) return reply([]);
    if (method === "DELETE" && url.pathname.includes("/auth/v1/admin/users/")) return reply({});
    throw new Error(`unexpected request: ${method} ${url}`);
  }) as typeof fetch;
  (globalThis as { Deno?: unknown }).Deno = {
    env: {
      get: (name: string) =>
        ({
          SUPABASE_URL: PROJECT,
          SUPABASE_SERVICE_ROLE_KEY: "service",
          ALLOWED_ORIGINS: "http://app.test",
          ACCOUNT_DELETION_ENABLED: enabled,
          DELETION_RECORD_STORES: JSON.stringify(STORES.map((url) => ({ url, token: "t" }))),
        })[name],
    },
    serve: (serve: typeof handler) => {
      handler = serve;
    },
  };
  mock.module("npm:@supabase/supabase-js@2.112.3", () => supabaseJs);
  // By path, so the test type-check does not pull in Deno code; check:edge covers that file.
  await import(join(import.meta.dir, "../../../supabase/functions/account-data/index.ts"));
});
afterAll(() => {
  globalThis.fetch = realFetch;
  (globalThis as { Deno?: unknown }).Deno = realDeno;
});

const remove = async (extra: Record<string, unknown> = {}) => {
  calls.length = 0;
  records.clear(); // every receipt here has the same id
  const response = await handler(
    new Request("http://functions.test/account-data", {
      method: "POST",
      headers: { Origin: "http://app.test", Authorization: "Bearer token" },
      body: JSON.stringify({ action: "delete", confirmEmail: user.email, ...extra }),
    }),
  );
  return (await response.json()) as Record<string, unknown>;
};
const deleted = () => calls.filter((call) => call.startsWith("DELETE"));

describe("account-data without the MetaTrader bridge", () => {
  test("an account with no old MetaTrader row is deleted", async () => {
    oldConnections = [];
    expect(await remove()).toMatchObject({ status: "completed", remoteUnresolved: 0 });
    expect(deleted()).toHaveLength(1);
    // Connections close after the files and just before the login, never the other way round.
    const at = (part: string) => calls.findIndex((call) => call.includes(part));
    expect(at("PATCH http://project.test/rest/v1/provider_connections")).toBeGreaterThan(
      at("/storage/v1/bucket"),
    );
    expect(at("/auth/v1/admin/users/")).toBeGreaterThan(at("/provider_connections"));
  });

  test("an old row stops the deletion before anything is removed", async () => {
    oldConnections = [{ external_account_id: "ext-1" }];
    expect(await remove()).toMatchObject({
      status: "blocked",
      reason: "remote_cleanup_failed",
      remoteUnresolved: 1,
    });
    expect(deleted()).toEqual([]);
    expect(calls.join()).not.toContain("/provider_connections");
  });

  test("the person can go on, and is told one copy was not confirmed", async () => {
    oldConnections = [{ external_account_id: "ext-1" }];
    expect(await remove({ proceedWithoutRemote: true })).toMatchObject({
      status: "completed",
      remoteUnresolved: 1,
    });
  });

  test("unless the server's own switch says exactly true, nothing is even read", async () => {
    try {
      for (enabled of [undefined, "", "1", "TRUE", "false"]) {
        expect(await remove()).toEqual({
          error: "Account deletion is paused. Nothing was deleted.",
        });
        expect(calls).toEqual([]);
      }
    } finally {
      enabled = "true";
    }
  });

  test("only our own project and the record stores are ever contacted", async () => {
    oldConnections = [{ external_account_id: "ext-1" }];
    await remove({ proceedWithoutRemote: true });
    expect(
      [...new Set(calls.map((call) => new URL(call.split(" ")[1] ?? "").origin))].sort(),
    ).toEqual([PROJECT, ...STORES].sort());
  });
});
