/**
 * The deployed account-data function after F-3: with an old MetaTrader row it cannot confirm
 * the bridge's copy is gone, so it stops before deleting anything and never contacts a bridge.
 */
import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import * as supabaseJs from "@supabase/supabase-js";
import { custodian } from "../../../scripts/e2e/test-witness.ts";

const PROJECT = "http://project.test";
const STORES = ["https://one.test", "https://two.test"];
const WITNESS = "https://three.test";
const by = custodian("project.test");
let gate: unknown = "open";
const records = new Map<string, string>();
const calls: string[] = [];
let enabled: string | undefined = "true";
let signInSeconds: string | undefined = "300";
let oldConnections: { external_account_id: string }[] = [];
let handler: (request: Request) => Promise<Response>;

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
/** A token as the auth server makes it. The fake server below accepts any; the claims matter. */
const token = (age = 0, change: Record<string, unknown> = {}) => {
  const claims = {
    sub: user.id,
    session_id: "00000000-0000-4000-8000-00000000000a",
    aal: "aal1",
    amr: [{ method: "password", timestamp: Math.floor(Date.now() / 1000) - age }],
    ...change,
  };
  return `h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s`;
};
let factors: { status: string }[] = [];
let used: unknown = true;
let changedAt: unknown = null;
let authAnswers: () => Response | Promise<Response> = () => reply({ ...user, factors });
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
    if (url.pathname.endsWith("/auth/v1/user")) return authAnswers();
    if (url.pathname.endsWith("/rpc/account_credentials_changed_at"))
      return changedAt === undefined ? reply({ message: "no" }, 500) : reply(changedAt);
    if (url.pathname.endsWith("/rpc/account_use_session"))
      return used === null ? reply({ message: "no" }, 500) : reply(used);
    if (url.pathname.endsWith("/rpc/account_end_sessions"))
      return new Response(null, { status: 204 });
    if (url.pathname.endsWith("/rpc/account_identifiers")) return reply([user.email]);
    if (url.pathname.endsWith("/rpc/account_data_audit"))
      return reply({ held: {}, manual: {}, mentioned: {}, blockers: [] });
    if (url.pathname.endsWith("/rpc/account_erase_login_traces"))
      return new Response(null, { status: 204 });
    if (url.pathname.endsWith("/rpc/database_gate_state"))
      return gate === undefined ? reply({ message: "no" }, 500) : reply(gate);
    if (url.pathname.endsWith("/rpc/deletion_history_check")) return reply([]);
    if (url.pathname.endsWith("/rpc/note_deletion_seal"))
      return new Response(null, { status: 204 });
    if (url.pathname.endsWith("/deletion_seals")) return reply([]);
    if ([...STORES, WITNESS].includes(url.origin)) {
      const name = url.origin + url.pathname;
      if (method === "PUT") records.set(name, String(init?.body));
      return new Response(records.get(name), { status: records.has(name) ? 200 : 404 });
    }
    if (url.pathname.endsWith("/rpc/account_subject_digest")) return reply("digest");
    // The history: no deletion before this one.
    if (url.pathname.endsWith("/account_deletion_receipts") && url.search.includes("deletion_no"))
      return reply([]);
    if (url.pathname.endsWith("/account_deletion_receipts"))
      return method === "PATCH"
        ? new Response(null, { status: 204 })
        : reply({
            id: "r1",
            status: "started",
            deleting_at: "2026-01-01T00:00:00Z",
            deletion_no: 1,
            chain: "c".repeat(64),
          });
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
          ACCOUNT_DELETION_SIGN_IN_SECONDS: signInSeconds,
          ACCOUNT_DELETION_HOLD_HOURS: "24",
          DELETION_RECORD_STORES: JSON.stringify(
            STORES.map((url, i) => ({
              url,
              token: `token-${i}-`.padEnd(32, "x"),
              provider: `p${i}`,
              administrator: `a${i}`,
              location: `l${i}`,
            })),
          ),
          DELETION_WITNESS: JSON.stringify({
            url: WITNESS,
            token: "token-w-".padEnd(32, "x"),
            provider: "pw",
            administrator: "aw",
            location: "lw",
            key: by.key,
          }),
          DELETION_CHECKPOINT_MAX_AGE_HOURS: "24",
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

const remove = async (extra: Record<string, unknown> = {}, jwt = token()) => {
  calls.length = 0;
  records.clear(); // every receipt here has the same id
  records.set(`${WITNESS}/seal-1.json`, by.seal()[1]);
  const response = await handler(
    new Request("http://functions.test/account-data", {
      method: "POST",
      headers: { Origin: "http://app.test", Authorization: `Bearer ${jwt}` },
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

  test("a session is not enough: the person must have signed in just now", async () => {
    oldConnections = [];
    const now = Math.floor(Date.now() / 1000);
    const at = (method: string, age: number) => ({ amr: [{ method, timestamp: now - age }] });
    for (const [why, jwt] of [
      ["an old sign-in", token(301)],
      // Renewing gives a new token and a new `iat`, and keeps the time of the sign-in.
      ["an old sign-in, renewed", token(3600, { iat: now, exp: now + 3600 })],
      ["a time from the future", token(-31)],
      ["no proof", token(0, { amr: [] })],
      ["no list", token(0, { amr: undefined })],
      ["names without times", token(0, { amr: ["password"] })],
      ["a time as text", token(0, { amr: [{ method: "password", timestamp: String(now) }] })],
      ["an emailed code", token(0, at("otp", 0))],
      ["an emailed link", token(0, at("magiclink", 0))],
      ["a password reset", token(0, at("recovery", 0))],
      ["a renewal", token(0, at("token_refresh", 0))],
      ["somebody else's", token(0, { sub: "00000000-0000-4000-8000-000000000002" })],
      ["no session", token(0, { session_id: undefined })],
      ["anonymous", token(0, { is_anonymous: true })],
    ] as const) {
      expect([why, await remove({}, jwt)]).toEqual([
        why,
        expect.objectContaining({ code: "recent_sign_in_required" }),
      ]);
      // Asked who it is and whether the database is open, and nothing else.
      expect([why, calls]).toEqual([
        why,
        [`GET ${PROJECT}/auth/v1/user`, `POST ${PROJECT}/rest/v1/rpc/database_gate_state`],
      ]);
    }
    expect(await remove({}, token(290))).toMatchObject({ status: "completed" });
    expect(await remove({}, token(0, at("oauth", 10)))).toMatchObject({ status: "completed" });
    expect((await remove({}, "not-a-token"))["error"]).toMatch(/Something went wrong/);
    expect(deleted()).toEqual([]);
  });

  test("with a second factor set up, it must have been used now too", async () => {
    const now = Math.floor(Date.now() / 1000);
    const both = (age: number) => [
      { method: "password", timestamp: now },
      { method: "totp", timestamp: now - age },
    ];
    try {
      factors = [{ status: "verified" }];
      const refused = { code: "recent_sign_in_required" };
      expect(await remove()).toMatchObject(refused);
      expect(await remove({}, token(0, { amr: both(0) }))).toMatchObject(refused); // still aal1
      expect(await remove({}, token(0, { aal: "aal2", amr: both(400) }))).toMatchObject(refused);
      expect(deleted()).toEqual([]);
      expect(await remove({}, token(0, { aal: "aal2", amr: both(0) }))).toMatchObject({
        status: "completed",
      });
      factors = [{ status: "unverified" }];
      expect(await remove()).toMatchObject({ status: "completed" });
    } finally {
      factors = [];
    }
  });

  test("a sign-in that was used before, or cannot be used up, deletes nothing", async () => {
    try {
      for (used of [false, null, "true", 1]) {
        expect((await remove())["error"]).toMatch(/Sign in again|Something went wrong/);
        expect(calls.at(-1)).toBe(`POST ${PROJECT}/rest/v1/rpc/account_use_session`);
      }
    } finally {
      used = true;
    }
  });

  test("switched on without the approved limits, nothing is even read", async () => {
    try {
      signInSeconds = undefined;
      expect((await remove())["error"]).toBe(
        "Something went wrong. Nothing was deleted. Try again later.",
      );
      expect(calls).toEqual([]);
    } finally {
      signInSeconds = "300";
    }
  });

  test("a sign-in service that fails is not taken for an answer", async () => {
    const good = authAnswers;
    try {
      for (const [what, answer, says] of [
        ["500", () => reply({ message: "x" }, 500), /could not check who you are/],
        ["503", () => new Response("<html>", { status: 503 }), /could not check who you are/],
        ["cut off", () => Promise.reject(new Error("reset")), /could not check who you are/],
        ["expired", () => reply({ code: 403, error_code: "bad_jwt" }, 403), /Sign in again/],
        ["signed out", () => reply({ error_code: "session_not_found" }, 403), /Sign in again/],
        ["refused", () => reply({ message: "x" }, 401), /Sign in again/],
        ["nobody", () => reply({}), /Sign in again|Type your|Something went wrong/],
      ] as const) {
        authAnswers = answer;
        expect([what, (await remove())["error"]]).toEqual([what, expect.stringMatching(says)]);
        expect([what, calls.filter((c) => !c.includes("/auth/v1/user"))]).toEqual([what, []]);
      }
    } finally {
      authAnswers = good;
    }
  });

  test("a password changed lately stops it, before the sign-in is used up", async () => {
    try {
      for (changedAt of [new Date().toISOString(), "2999-01-01T00:00:00Z", "?"]) {
        expect(await remove()).toMatchObject({ code: "credentials_changed_recently" });
        expect(calls.some((c) => c.endsWith("account_use_session"))).toBe(false);
      }
      changedAt = undefined; // the database cannot say
      expect((await remove())["error"]).toMatch(/Nothing was deleted/);
      expect(deleted()).toEqual([]);
      changedAt = new Date(Date.now() - 25 * 3600_000).toISOString();
      expect(await remove()).toMatchObject({ status: "completed" });
    } finally {
      changedAt = null;
    }
  });

  test("a database that is closed, has no gate or cannot say deletes nothing", async () => {
    try {
      for (gate of ["closed", "unarmed", undefined, null, "OPEN", true]) {
        expect((await remove())["error"]).toBe(
          "Account deletion is not available right now. Nothing was deleted.",
        );
        expect(calls.at(-1)).toBe(`POST ${PROJECT}/rest/v1/rpc/database_gate_state`);
      }
    } finally {
      gate = "open";
    }
  });

  test("the address must be repeated, and other words are not a confirmation", async () => {
    for (const extra of [
      { confirmEmail: undefined },
      { confirmEmail: "" },
      { confirmEmail: true },
      { confirmEmail: "you@example.test" },
      { confirmEmail: `${user.email}.evil.test` },
      { action: undefined },
      { action: "export" },
    ]) {
      expect((await remove(extra))["error"]).toMatch(/^Type your account/);
      expect(deleted()).toEqual([]);
    }
  });

  test("only our own project, the record stores and the witness are ever contacted", async () => {
    oldConnections = [{ external_account_id: "ext-1" }];
    await remove({ proceedWithoutRemote: true });
    expect(
      [...new Set(calls.map((call) => new URL(call.split(" ")[1] ?? "").origin))].sort(),
    ).toEqual([PROJECT, ...STORES, WITNESS].sort());
  });
});
