/**
 * The `authorization` header the `integrations` function sends when it verifies a caller.
 *
 * WHY THIS NEEDS TESTS
 * `identify()` in `supabase/functions/integrations/index.ts` built its Supabase client with
 * `global: { headers: { authorization: `Bearer ${token}` } }` — lowercase — from the
 * function's first commit onwards. supabase-js seeds that same client with
 * `Authorization: Bearer <anon key>` and then merges `global.headers` over the top. JS
 * object keys are case-sensitive, so the lowercase key did not replace the seeded one:
 * both survived, and `Headers` combines same-name entries into one comma-joined value.
 *
 * GoTrue rejects that before it looks at the token at all. Probed against the live
 * project on 2026-08-29:
 *
 *   authorization: Bearer <garbage>                     -> 403 bad_jwt
 *   authorization: Bearer <garbage>, Bearer <garbage>    -> 401 no_authorization
 *                                                          "requires a valid Bearer token"
 *
 * So a valid, unexpired JWT failed exactly like a forged one, and `identify()` threw
 * "That sign-in has expired. Sign in again." at traders who were plainly signed in. Every
 * action in the function goes through `identify()`, so the whole exchange and broker
 * section of /accounts was unreachable — a one-character bug that read as a session bug.
 *
 * The assertions are behavioural rather than a grep for the capital A: the trap is not the
 * spelling, it is what the spelling does to the outgoing request, and only a test that
 * watches the request can tell the two casings apart. The last test pins the shipped
 * source as well, because the behavioural pair would still pass if the function itself
 * regressed.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { createClient } from "@supabase/supabase-js";

const TOKEN = "header.payload.signature";

/**
 * What GoTrue would actually receive, for a given spelling of the header key.
 *
 * The client is driven through its real `auth.getUser()` path with a stand-in `fetch`, so
 * this measures supabase-js and auth-js assembling the request rather than a
 * reimplementation of what they are believed to do. `new Headers(...)` is the same
 * normalisation any HTTP stack applies, which is where two keys become one value.
 */
async function outgoingAuthorization(headers: Record<string, string>): Promise<string> {
  let seen = "";
  // Asserted rather than typed: under Bun `typeof fetch` also carries a `preconnect`
  // method, which a stub has no use for and supabase-js never calls.
  const stub = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    seen = new Headers(init?.headers).get("authorization") ?? "";
    return new Response(JSON.stringify({ id: "user-1", aud: "authenticated" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  const client = createClient("https://project.supabase.co", "ANON_KEY_PLACEHOLDER", {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers, fetch: stub },
  });

  await client.auth.getUser(TOKEN);
  return seen;
}

describe("what integrations sends when it verifies a caller", () => {
  test("a lowercase authorization key doubles the header", async () => {
    // The bug, pinned so nobody has to rediscover why the casing matters.
    const sent = await outgoingAuthorization({ authorization: `Bearer ${TOKEN}` });

    expect(sent).toContain(", Bearer ");
    expect(sent.match(/Bearer /g)).toHaveLength(2);
  });

  test("a capitalised Authorization key sends exactly one bearer token", async () => {
    const sent = await outgoingAuthorization({ Authorization: `Bearer ${TOKEN}` });

    expect(sent).toBe(`Bearer ${TOKEN}`);
    expect(sent.match(/Bearer /g)).toHaveLength(1);
  });

  test("the deployed function uses the capitalised key", () => {
    const source = readFileSync("supabase/functions/integrations/index.ts", "utf8");

    expect(source).toContain("headers: { Authorization: `Bearer ${token}` }");
    expect(source).not.toContain("headers: { authorization: `Bearer ${token}` }");
  });
});
