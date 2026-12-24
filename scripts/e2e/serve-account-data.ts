/**
 * LOCAL-ONLY: serve the real `account-data` function on loopback for the browser E2E.
 *
 * The local stack runs no Edge runtime. This loads supabase/functions/account-data/index.ts
 * unchanged under Bun, with the two things Deno would provide: `Deno.env`/`Deno.serve`, and
 * the pinned `npm:` specifier.
 *
 * Deletion records go to two stores in this process, unless DELETION_RECORD_STORES names others, and
 * the witness is a third with a checkpoint signed just now, unless DELETION_WITNESS names another.
 *
 *   APP_ORIGIN=http://127.0.0.1:4323 bun scripts/e2e/serve-account-data.ts 4399
 */
import { plugin } from "bun";
import * as supabaseJs from "@supabase/supabase-js";
import { custodian } from "./test-witness.ts";

const url = process.env["LOCAL_SUPABASE_URL"] ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(url)) throw new Error("loopback only");
/** Keeps what it is given, in memory: PUT stores, GET returns. */
function recordStore(...first: [string, string][]): string {
  const kept = new Map<string, string>(first.map(([name, text]) => [`/${name}`, text]));
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      if (request.method === "PUT") kept.set(pathname, await request.text());
      const text = kept.get(pathname);
      return text === undefined ? new Response(null, { status: 404 }) : new Response(text);
    },
  });
  return `http://127.0.0.1:${server.port}`;
}
const by = custodian(new URL(url).host);
const env: Record<string, string | undefined> = {
  SUPABASE_URL: url,
  SUPABASE_SERVICE_ROLE_KEY: process.env["LOCAL_SUPABASE_SERVICE_ROLE_KEY"],
  ALLOWED_ORIGINS: process.env["APP_ORIGIN"],
  ACCOUNT_DELETION_ENABLED: process.env["ACCOUNT_DELETION_ENABLED"] ?? "true",
  // The proposed values, so the tests run what the owner is asked to approve.
  ACCOUNT_DELETION_SIGN_IN_SECONDS: process.env["ACCOUNT_DELETION_SIGN_IN_SECONDS"] ?? "300",
  ACCOUNT_DELETION_HOLD_HOURS: process.env["ACCOUNT_DELETION_HOLD_HOURS"] ?? "24",
  DELETION_RECORD_STORES:
    process.env["DELETION_RECORD_STORES"] ??
    JSON.stringify(
      [recordStore(), recordStore()].map((url, i) => ({
        url,
        token: `local-store-${i}-`.padEnd(32, "x"),
        provider: `test company ${i}`,
        administrator: `test custodian ${i}`,
        location: `test place ${i}`,
      })),
    ),
  DELETION_CHECKPOINT_MAX_AGE_HOURS: process.env["DELETION_CHECKPOINT_MAX_AGE_HOURS"] ?? "168",
  DELETION_WITNESS:
    process.env["DELETION_WITNESS"] ??
    JSON.stringify({
      url: recordStore(by.seal()),
      token: "local-witness-".padEnd(32, "x"),
      provider: "test witness company",
      administrator: "test witness custodian",
      location: "test witness place",
      key: by.key,
    }),
};

plugin({
  name: "npm-specifier",
  setup(build) {
    build.module("npm:@supabase/supabase-js@2.112.3", () => ({
      exports: supabaseJs,
      loader: "object",
    }));
  },
});
Object.assign(globalThis, {
  Deno: {
    env: { get: (key: string) => env[key] },
    serve: (fetch: (request: Request) => Response | Promise<Response>) =>
      Bun.serve({ hostname: "127.0.0.1", port: Number(process.argv[2] ?? 4399), fetch }),
  },
});
await import("../../supabase/functions/account-data/index.ts");
console.log("account-data ready");
