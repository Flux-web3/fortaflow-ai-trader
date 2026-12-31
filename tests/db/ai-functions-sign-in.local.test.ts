/**
 * The three AI functions against the REAL local Supabase Auth, which signs and checks the tokens. Anthropic is
 * replaced by a counter, so nothing leaves the machine and nothing is spent.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { ANON, configured, SERVICE, URL_ } from "./edge-harness.ts";

test(configured ? "local stack configured" : "SKIPPED: local Supabase not configured", () => {
  if (process.env["REQUIRE_LOCAL_SUPABASE"] === "1") expect(configured).toBe(true);
});

const FUNCTIONS = ["coach", "chart-vision", "strategy-interpret"];
const BODY = {
  question: "Why did my win rate drop?",
  description: "Buy when RSI crosses above 30",
  text: "Buy when RSI crosses above 30",
  image: { mediaType: "image/png", data: "iVBORw0KGgo=" },
};

(configured ? describe : describe.skip)("AI functions, real Auth", () => {
  const options = { auth: { persistSession: false, autoRefreshToken: false } };
  let admin: ReturnType<typeof createClient>;
  const real = { fetch: globalThis.fetch, Deno: (globalThis as { Deno?: unknown }).Deno };
  const handlers = new Map<string, (request: Request) => Promise<Response>>();
  let id = "";
  let jwt = "";
  let models = 0;

  beforeAll(async () => {
    admin = createClient(URL_, SERVICE, options);
    const email = `ai-${crypto.randomUUID()}@example.test`;
    const password = crypto.randomUUID();
    const made = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    id = made.data.user!.id;
    const signed = await createClient(URL_, ANON, options).auth.signInWithPassword({
      email,
      password,
    });
    jwt = signed.data.session!.access_token;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).includes("anthropic")) return real.fetch(input, init);
      models += 1;
      return Promise.resolve(new Response("{}", { status: 500 }));
    }) as unknown as typeof fetch;
    const env: Record<string, string> = {
      SUPABASE_URL: URL_,
      SUPABASE_ANON_KEY: ANON,
      ANTHROPIC_API_KEY: "never-sent-anywhere",
    };
    for (const name of FUNCTIONS) {
      (globalThis as { Deno?: unknown }).Deno = {
        env: { get: (key: string) => env[key] },
        serve: (handler: (request: Request) => Promise<Response>) => handlers.set(name, handler),
      };
      await import(
        `${join(import.meta.dir, "../../supabase/functions", name, "index.ts")}?real-auth`
      );
    }
  });
  afterAll(async () => {
    globalThis.fetch = real.fetch;
    (globalThis as { Deno?: unknown }).Deno = real.Deno;
    if (id) await admin.auth.admin.deleteUser(id);
  });
  const statuses = async (token: string) => {
    const out: number[] = [];
    for (const handler of handlers.values()) {
      const headers = { Authorization: `Bearer ${token}` };
      const request = { method: "POST", headers, body: JSON.stringify(BODY) };
      out.push((await handler(new Request("https://functions.test/", request))).status);
    }
    return out;
  };

  test("the public key, a forged token and a changed one are refused, and no model is asked", async () => {
    const [head, payload, signature] = jwt.split(".") as [string, string, string];
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
    const other = Buffer.from(
      JSON.stringify({ ...claims, sub: "11111111-1111-4111-8111-111111111111" }),
    ).toString("base64url");
    const none = Buffer.from('{"alg":"none","typ":"JWT"}').toString("base64url");
    for (const token of [ANON, `${head}.${other}.${signature}`, `${none}.${payload}.`, "a.b.c"])
      expect(await statuses(token)).toEqual([401, 401, 401]);
    expect(models).toBe(0);
  });

  test("the signed-in person reaches the model; once the account is gone, the same token does not", async () => {
    for (const status of await statuses(jwt)) expect(status).not.toBe(401);
    expect(models).toBeGreaterThan(0);
    const before = models;
    await admin.auth.admin.deleteUser(id);
    id = "";
    expect(await statuses(jwt)).toEqual([401, 401, 401]);
    expect(models).toBe(before);
  });
});
