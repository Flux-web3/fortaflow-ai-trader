/**
 * Every combination of the six settings that have to be there before anything is deleted. Only all of them together get
 * past the settings, and that is still not a deletion: the request has to prove who sends it. None has a default.
 */
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { join } from "node:path";
import * as supabaseJs from "@supabase/supabase-js";
import { custodian } from "../../../scripts/e2e/test-witness.ts";

const place = (i: number) => ({
  url: `https://records.place-${i}.test`,
  token: `token-${i}-`.padEnd(32, "x"),
  provider: `p${i}`,
  administrator: `a${i}`,
  location: `l${i}`,
});
const SETTINGS: Record<string, string> = {
  ACCOUNT_DELETION_ENABLED: "true",
  ACCOUNT_DELETION_SIGN_IN_SECONDS: "300",
  ACCOUNT_DELETION_HOLD_HOURS: "24",
  DELETION_CHECKPOINT_MAX_AGE_HOURS: "168",
  DELETION_RECORD_STORES: JSON.stringify([place(0), place(1)]),
  DELETION_WITNESS: JSON.stringify({ ...place(2), key: custodian("project.test").key }),
};
const NAMES = Object.keys(SETTINGS);
let env: Record<string, string | undefined> = {};
let handler: (request: Request) => Promise<Response>;
let asked = 0;
const real = { fetch: globalThis.fetch, Deno: (globalThis as { Deno?: unknown }).Deno };

beforeAll(async () => {
  globalThis.fetch = (async () => {
    asked += 1;
    return new Response("{}", { status: 500 });
  }) as unknown as typeof fetch;
  (globalThis as { Deno?: unknown }).Deno = {
    env: { get: (name: string) => env[name] },
    serve: (serve: typeof handler) => {
      handler = serve;
    },
  };
  mock.module("npm:@supabase/supabase-js@2.112.3", () => supabaseJs);
  // Another test may have loaded the file already, and it calls `serve` only once for each address.
  await import(
    `${join(import.meta.dir, "../../../supabase/functions/account-data/index.ts")}?settings`
  );
});
afterAll(() => {
  globalThis.fetch = real.fetch;
  (globalThis as { Deno?: unknown }).Deno = real.Deno;
});

async function ask(settings: Record<string, string | undefined>, headers = {}) {
  env = {
    SUPABASE_URL: "http://project.test",
    SUPABASE_SERVICE_ROLE_KEY: "service",
    ALLOWED_ORIGINS: "http://app.test",
    ...settings,
  };
  asked = 0;
  const response = await handler(
    new Request("http://functions.test/account-data", {
      method: "POST",
      headers: { Origin: "http://app.test", ...headers },
      body: JSON.stringify({ action: "delete", confirmEmail: "person@example.test" }),
    }),
  );
  return { status: response.status, text: await response.text(), asked };
}
const some = (bits: number) =>
  Object.fromEntries(NAMES.filter((_, i) => bits & (1 << i)).map((name) => [name, SETTINGS[name]]));

test("all 64 combinations: only the complete one gets as far as asking who you are", async () => {
  const past: number[] = [];
  for (let bits = 0; bits < 1 << NAMES.length; bits += 1) {
    const answer = await ask(some(bits));
    if (answer.status === 401) past.push(bits);
    else {
      expect({ bits, ...answer }).toMatchObject({ bits, asked: 0 });
      expect([500, 503]).toContain(answer.status);
      // The answer does not say which setting is missing.
      for (const name of NAMES) expect(answer.text).not.toContain(name);
    }
    if (!("ACCOUNT_DELETION_ENABLED" in some(bits))) expect(answer.text).toContain("paused");
  }
  expect(past).toEqual([63]);
});

test("a wrong value is as good as none", async () => {
  const wrong: Record<string, string[]> = {
    ACCOUNT_DELETION_ENABLED: ["TRUE", "1", "yes", " true", "true ", "false", ""],
    ACCOUNT_DELETION_SIGN_IN_SECONDS: ["59", "901", "300.5", "5m", "-300", ""],
    ACCOUNT_DELETION_HOLD_HOURS: ["0", "169", "24h", ""],
    DELETION_CHECKPOINT_MAX_AGE_HOURS: ["0", "745", "168h", ""],
    DELETION_RECORD_STORES: ["[]", JSON.stringify([place(0)]), "true"],
    DELETION_WITNESS: ["{}", JSON.stringify(place(2)), "true"],
  };
  expect(Object.keys(wrong).sort()).toEqual([...NAMES].sort());
  for (const [name, values] of Object.entries(wrong))
    for (const value of values) {
      const { status, asked: calls } = await ask({ ...SETTINGS, [name]: value });
      expect({ name, value, refused: status === 500 || status === 503, calls }).toEqual({
        name,
        value,
        refused: true,
        calls: 0,
      });
    }
});

test("nothing that the browser or the app's build sends switches it on", async () => {
  const { ACCOUNT_DELETION_ENABLED: _, ...rest } = SETTINGS;
  const answer = await ask(
    { ...rest, VITE_ACCOUNT_DATA_UI_ENABLED: "true", VITE_ACCOUNT_DELETION_ENABLED: "true" },
    { "x-account-deletion-enabled": "true", cookie: "ACCOUNT_DELETION_ENABLED=true" },
  );
  expect(answer).toMatchObject({ status: 503, asked: 0 });
});
