/**
 * LOCAL-ONLY: serve the real `account-data` function on loopback for the browser E2E.
 *
 * The local stack runs no Edge runtime. This loads supabase/functions/account-data/index.ts
 * unchanged under Bun, with the two things Deno would provide: `Deno.env`/`Deno.serve`, and
 * the pinned `npm:` specifier.
 *
 *   APP_ORIGIN=http://127.0.0.1:4323 bun scripts/e2e/serve-account-data.ts 4399
 */
import { plugin } from "bun";
import * as supabaseJs from "@supabase/supabase-js";

const url = process.env["LOCAL_SUPABASE_URL"] ?? "";
if (!/^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(url)) throw new Error("loopback only");
const env: Record<string, string | undefined> = {
  SUPABASE_URL: url,
  SUPABASE_SERVICE_ROLE_KEY: process.env["LOCAL_SUPABASE_SERVICE_ROLE_KEY"],
  ALLOWED_ORIGINS: process.env["APP_ORIGIN"],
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
