/**
 * LOCAL-ONLY: serve one real edge function on loopback, for tests.
 *
 * The local stack runs no Edge runtime. This loads supabase/functions/<name>/index.ts
 * unchanged under Bun, supplying the two things Deno would: `Deno.env`/`Deno.serve`, and the
 * pinned `npm:` specifier. The function reads its configuration from this process's env.
 *
 *   SUPABASE_URL=http://127.0.0.1:55321 ... bun scripts/e2e/serve-edge-function.ts connector 4401
 *
 * NOTHING LEAVES THE MACHINE. A request to any other host goes to EXTERNAL_STUB_URL as
 * /<host>/<path>, and without a stub it fails: a test must never reach a real exchange.
 */
import { plugin } from "bun";
import * as supabaseJs from "@supabase/supabase-js";

const [name, port] = [process.argv[2] ?? "", Number(process.argv[3])];
if (!["connector", "integrations", "broker", "vie-alerts"].includes(name))
  throw new Error("not one of the functions with the service key");

const LOOPBACK = /^http:\/\/(127\.0\.0\.1|localhost):\d+(\/|$)/;
if (!LOOPBACK.test(process.env["SUPABASE_URL"] ?? "")) throw new Error("loopback only");
const stub = process.env["EXTERNAL_STUB_URL"];
if (stub !== undefined && !LOOPBACK.test(stub)) throw new Error("the stub must be loopback");

const realFetch = globalThis.fetch;
globalThis.fetch = Object.assign(
  (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (LOOPBACK.test(url)) return realFetch(input, init);
    if (stub === undefined) throw new Error("a test tried to leave the machine");
    const { host, pathname, search } = new URL(url);
    return realFetch(`${stub}/${host}${pathname}${search}`, init);
  },
  { preconnect: realFetch.preconnect },
);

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
    env: { get: (key: string) => process.env[key] },
    serve: (fetch: (request: Request) => Response | Promise<Response>) =>
      Bun.serve({ hostname: "127.0.0.1", port, idleTimeout: 60, fetch }),
  },
});
await import(`../../supabase/functions/${name}/index.ts`);
console.log(`${name} ready`);
