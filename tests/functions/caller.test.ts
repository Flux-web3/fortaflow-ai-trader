/** The three AI functions answer signed-in people, and nobody else. Supabase Auth decides who that is. */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { join } from "node:path";

const FUNCTIONS = ["coach", "chart-vision", "strategy-interpret"];
const ORIGIN = "https://app.test";
const AUTH = "https://project.test/auth/v1/user";
const ID = "11111111-1111-4111-8111-111111111111";
const token = (claims: object) =>
  `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`;
const post = (authorization?: string, body: object = {}) =>
  new Request("https://functions.test/", {
    method: "POST",
    headers: { Origin: ORIGIN, ...(authorization ? { Authorization: authorization } : {}) },
    body: JSON.stringify(body),
  });
const handlers = new Map<string, (request: Request) => Promise<Response>>();
const real = { fetch: globalThis.fetch, Deno: (globalThis as { Deno?: unknown }).Deno };
let env: Record<string, string | undefined> = {};
let answer: () => Response | Promise<Response>;
let asked: { url: string; headers: Headers }[] = [];

beforeAll(async () => {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    asked.push({ url: String(input), headers: new Headers(init?.headers) });
    return String(input) === AUTH ? answer() : new Response("{}", { status: 500 });
  }) as unknown as typeof fetch;
  for (const name of FUNCTIONS) {
    (globalThis as { Deno?: unknown }).Deno = {
      env: { get: (key: string) => env[key] },
      serve: (handler: (request: Request) => Promise<Response>) => handlers.set(name, handler),
    };
    await import(`${join(import.meta.dir, "../../supabase/functions", name, "index.ts")}?caller`);
  }
});
afterAll(() => {
  globalThis.fetch = real.fetch;
  (globalThis as { Deno?: unknown }).Deno = real.Deno;
});
beforeEach(() => {
  env = {
    ANTHROPIC_API_KEY: "test-key",
    ALLOWED_ORIGINS: ORIGIN,
    SUPABASE_URL: "https://project.test",
    SUPABASE_ANON_KEY: "public",
  };
  answer = () => Response.json({ id: ID });
  asked = [];
});
/** Asks all three, and gives back what each one answered. */
async function all(request: () => Request) {
  expect(handlers.size).toBe(3);
  const out: { status: number; text: string }[] = [];
  for (const handler of handlers.values()) {
    const response = await handler(request());
    out.push({ status: response.status, text: await response.text() });
  }
  return out;
}
const models = () => asked.filter(({ url }) => url.includes("anthropic"));

test("no token: refused without asking anybody", async () => {
  for (const authorization of [undefined, "Bearer", "Basic abc"])
    for (const { status } of await all(() => post(authorization))) expect(status).toBe(401);
  expect(asked).toEqual([]);
});

test("Auth's refusal decides, whatever the token or the request says about itself", async () => {
  const claims = token({ role: "authenticated", sub: ID });
  for (const status of [400, 401, 403, 404]) {
    answer = () => Response.json({ msg: "bad_jwt: internal detail" }, { status });
    for (const reply of await all(() => post(`Bearer ${claims}`, { user_id: ID }))) {
      expect(reply.status).toBe(401);
      expect(JSON.parse(reply.text)).toEqual({
        error: "Sign in again to use this.",
        retryable: false,
      });
    }
  }
  for (const body of [{}, { id: null }, { id: "me" }]) {
    answer = () => Response.json(body);
    for (const { status } of await all(() => post(`Bearer ${claims}`))) expect(status).toBe(401);
  }
  expect(models()).toEqual([]);
});

test("when Auth cannot answer, nobody gets in, and nothing about the setup is told", async () => {
  const closed = async () => {
    for (const { status, text } of await all(() => post("Bearer a.b.c"))) {
      expect(status).toBe(202);
      expect(JSON.parse(text).retryable).toBe(true);
      expect(text).not.toMatch(/SUPABASE|project\.test|ANTHROPIC|test-key/);
    }
  };
  for (const status of [429, 500, 503]) {
    answer = () => new Response("{}", { status });
    await closed();
  }
  answer = () => Promise.reject(new Error("https://project.test is down"));
  await closed();
  env["SUPABASE_ANON_KEY"] = undefined;
  await closed();
  expect(models()).toEqual([]);
});

test("a signed-in person gets through, and the person's own token is what Auth saw", async () => {
  for (const { status } of await all(() => post("Bearer a.b.c"))) expect(status).not.toBe(401);
  expect(asked.filter(({ url }) => url === AUTH)).toHaveLength(3);
  for (const { headers } of asked) expect(headers.get("Authorization")).toBe("Bearer a.b.c");
  // Without a model key they still say so, as they did before.
  env["ANTHROPIC_API_KEY"] = undefined;
  for (const { status, text } of await all(() =>
    post("Bearer a.b.c", { question: "Why?", text: "Buy", image: "x" }),
  ))
    expect([status, JSON.parse(text).configured]).toEqual([200, false]);
});
