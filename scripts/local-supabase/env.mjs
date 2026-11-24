/**
 * Local Supabase connection details, read from the running CLI stack.
 *
 * Safety rules enforced here (not just documented):
 *  - The API URL must be loopback (127.0.0.1 / localhost / ::1). Anything else throws,
 *    so a Staging or Production URL can never be used by these scripts or the tests.
 *  - Keys are read from `supabase status -o env` (or from env vars the caller already
 *    set from that output) and are never printed. Callers must not log them.
 *  - The service-role key exists only in this Node process. It is never passed to the
 *    browser; the E2E dev server receives the anon key only.
 *
 * Usage: `const env = await localSupabaseEnv()`.
 */
import { execFileSync } from "node:child_process";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** Throws unless `url` is an http(s) URL on a loopback host. */
export function assertLoopback(url) {
  let host;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`Local Supabase URL is not a URL: ${String(url).slice(0, 40)}`);
  }
  if (!LOOPBACK.has(host)) {
    throw new Error(
      `Refusing to run against non-loopback Supabase host "${host}". These scripts and tests are for the local stack only.`,
    );
  }
  return url;
}

function cliPath() {
  return process.env.SUPABASE_CLI || "supabase";
}

function fromStatus() {
  const out = execFileSync(cliPath(), ["status", "-o", "env"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  });
  const kv = {};
  for (const line of out.split("\n")) {
    const m = /^([A-Z_]+)="?(.*?)"?$/.exec(line.trim());
    if (m) kv[m[1]] = m[2];
  }
  return kv;
}

/**
 * Resolution order: LOCAL_SUPABASE_* env vars (CI sets these from `supabase status`),
 * otherwise `supabase status -o env` via the CLI.
 */
export function localSupabaseEnv() {
  let url = process.env.LOCAL_SUPABASE_URL;
  let anonKey = process.env.LOCAL_SUPABASE_ANON_KEY;
  let serviceKey = process.env.LOCAL_SUPABASE_SERVICE_ROLE_KEY;
  let jwtSecret = process.env.LOCAL_SUPABASE_JWT_SECRET;
  let dbUrl = process.env.LOCAL_SUPABASE_DB_URL;
  if (!url || !anonKey || !serviceKey) {
    const s = fromStatus();
    url ||= s.API_URL;
    anonKey ||= s.ANON_KEY;
    serviceKey ||= s.SERVICE_ROLE_KEY;
    jwtSecret ||= s.JWT_SECRET;
    dbUrl ||= s.DB_URL;
  }
  if (!url || !anonKey || !serviceKey) throw new Error("Local Supabase stack is not running.");
  assertLoopback(url);
  if (dbUrl) assertLoopback(dbUrl.replace(/^postgres(ql)?:/, "http:"));
  return { url, anonKey, serviceKey, jwtSecret, dbUrl };
}

/**
 * Deterministic local test users. LOCAL-ONLY credentials: they exist only in a stack
 * created by `supabase start` on this machine and are recreated by `seed.mjs`. They are
 * not, and must never become, credentials for Staging or Production.
 */
export const TEST_USERS = Object.freeze({
  a: Object.freeze({
    id: "aaaaaaaa-0000-4000-8000-00000000000a",
    email: "trader.a@fortaflow.example.test",
    password: "local-only-trader-a-1",
    name: "Trader Alpha",
    strategyId: "aaaaaaaa-5555-4000-8000-00000000000a",
    strategyName: "Alpha EURUSD breakout",
    entryLevel: "1.125",
  }),
  b: Object.freeze({
    id: "bbbbbbbb-0000-4000-8000-00000000000b",
    email: "trader.b@fortaflow.example.test",
    password: "local-only-trader-b-1",
    name: "Trader Bravo",
    strategyId: "bbbbbbbb-5555-4000-8000-00000000000b",
    strategyName: "Bravo BTC mean reversion",
    entryLevel: "100",
  }),
});
