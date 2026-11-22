/**
 * R-76: exact-origin CORS for the browser-facing Edge Functions.
 *
 * The decision logic (supabase/functions/_shared/cors.ts) is pure and runs here under
 * bun with the standard Request/Response. The wiring of each function is pinned by
 * reading its source, as the other architecture tests do. Hosted behaviour (gateway
 * JWT, the deployed secret) is verified by scripts/staging/deploy-staging-functions.sh.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  ALLOWED_REQUEST_HEADERS,
  corsDecision,
  parseAllowedOrigins,
  withCors,
} from "../../supabase/functions/_shared/cors.ts";

const ROOT = new URL("../../", import.meta.url).pathname;
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const PREVIEW = "https://fortaflow-ai-trader-git-feature-flux-build.vercel.app";
const LIST = `${PREVIEW}, http://127.0.0.1:5179`;
const FOREIGN = "https://evil.example";

/** A stand-in for a function body: echoes what reached it, with a status it chooses. */
const inner = (status = 200, extra: Record<string, string> = {}) =>
  withCors(
    async (req) =>
      new Response(JSON.stringify({ reached: true, auth: req.headers.get("authorization") }), {
        status,
        headers: { "Content-Type": "application/json", ...extra },
      }),
    { methods: "POST, OPTIONS", allowedOrigins: () => LIST },
  );
const call = (
  handler: (r: Request) => Promise<Response>,
  init: RequestInit & { origin?: string },
) => {
  const headers = new Headers(init.headers);
  if (init.origin) headers.set("origin", init.origin);
  return handler(new Request("https://x.supabase.co/functions/v1/f", { ...init, headers }));
};

describe("allowlist parsing", () => {
  test("keeps exact origins; drops *, paths, trailing slashes, blanks and junk", () => {
    expect(
      parseAllowedOrigins(
        ` ${PREVIEW} , *, https://a.example/, https://b.example/path, , ftp://c.example, http://127.0.0.1:5179`,
      ),
    ).toEqual([PREVIEW, "http://127.0.0.1:5179"]);
    expect(parseAllowedOrigins(undefined)).toEqual([]);
    expect(parseAllowedOrigins("*")).toEqual([]);
  });
});

describe("decision", () => {
  const list = parseAllowedOrigins(LIST);
  test("1 approved Preview origin gets exactly that origin, never *", () => {
    const d = corsDecision(PREVIEW, list, "POST, OPTIONS");
    expect(d.allowed).toBe(true);
    expect(d.headers["Access-Control-Allow-Origin"]).toBe(PREVIEW);
    expect(d.headers["Vary"]).toBe("Origin");
    expect(d.headers["Access-Control-Allow-Headers"]).toBe(ALLOWED_REQUEST_HEADERS);
    expect(ALLOWED_REQUEST_HEADERS).toContain("authorization");
  });
  test("2 a foreign origin is refused with no allow-origin header", () => {
    const d = corsDecision(FOREIGN, list, "POST, OPTIONS");
    expect(d.allowed).toBe(false);
    expect(d.headers["Access-Control-Allow-Origin"]).toBeUndefined();
  });
  test("3 a missing or wildcard-only allowlist admits no browser origin", () => {
    for (const raw of [undefined, "", "*", " , "]) {
      expect(corsDecision(PREVIEW, parseAllowedOrigins(raw), "POST, OPTIONS").allowed).toBe(false);
    }
  });
  test("7 no Origin header (server-to-server) is allowed, with no CORS headers but Vary", () => {
    expect(corsDecision(null, [], "POST, OPTIONS")).toEqual({
      allowed: true,
      headers: { Vary: "Origin" },
    });
  });
  test("an origin differing only by case, port or scheme is not the same origin", () => {
    for (const o of [PREVIEW.toUpperCase(), `${PREVIEW}:443`, PREVIEW.replace("https", "http")]) {
      expect(corsDecision(o, list, "POST").allowed).toBe(false);
    }
  });
});

describe("withCors around a handler", () => {
  test("4 preflight from the approved origin: 204 with exact headers, handler not run", async () => {
    let ran = false;
    const h = withCors(
      () => {
        ran = true;
        return new Response("x");
      },
      { methods: "POST, OPTIONS", allowedOrigins: () => LIST },
    );
    const res = await call(h, { method: "OPTIONS", origin: PREVIEW });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe(PREVIEW);
    expect(res.headers.get("access-control-allow-methods")).toBe("POST, OPTIONS");
    expect(ran).toBe(false);
  });
  test("4 preflight from a foreign origin: 403, no allow-origin, handler not run", async () => {
    let ran = false;
    const h = withCors(
      () => {
        ran = true;
        return new Response("x");
      },
      { methods: "POST, OPTIONS", allowedOrigins: () => LIST },
    );
    const res = await call(h, { method: "OPTIONS", origin: FOREIGN });
    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(ran).toBe(false);
  });
  test("5 an authenticated request from the approved origin reaches the handler with its Authorization", async () => {
    const res = await call(inner(), {
      method: "POST",
      origin: PREVIEW,
      headers: { authorization: "Bearer t" },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reached: true, auth: "Bearer t" });
    expect(res.headers.get("access-control-allow-origin")).toBe(PREVIEW);
    expect(res.headers.get("vary")).toBe("Origin");
  });
  test("6 the handler's own refusal (e.g. 401 for a missing session) passes through unchanged, with CORS", async () => {
    const res = await call(inner(401), { method: "POST", origin: PREVIEW });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe(PREVIEW);
  });
  test("2 a POST from a foreign origin is refused before the function does any work", async () => {
    const res = await call(inner(), {
      method: "POST",
      origin: FOREIGN,
      headers: { authorization: "Bearer t" },
    });
    expect(res.status).toBe(403);
    expect(await res.json()).toEqual({
      error: "This origin is not allowed to call this function.",
    });
  });
  test("7 a server-to-server POST (no Origin) is handled as before, with no CORS headers", async () => {
    const res = await call(inner(), { method: "POST", headers: { authorization: "Bearer t" } });
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
  test("a handler cannot reintroduce a wildcard: its own access-control headers are replaced", async () => {
    const res = await call(inner(200, { "Access-Control-Allow-Origin": "*" }), {
      method: "POST",
      origin: PREVIEW,
    });
    expect(res.headers.get("access-control-allow-origin")).toBe(PREVIEW);
    const none = await call(inner(200, { "Access-Control-Allow-Origin": "*" }), { method: "POST" });
    expect(none.headers.get("access-control-allow-origin")).toBeNull();
  });
  test("existing Vary fields are preserved and Origin is appended", async () => {
    const res = await call(inner(200, { Vary: "Accept-Encoding" }), {
      method: "POST",
      origin: PREVIEW,
    });
    expect(res.headers.get("vary")).toBe("Accept-Encoding, Origin");
  });
  test("Origin is not duplicated in Vary when the handler already set it", async () => {
    const res = await call(inner(200, { Vary: "Accept-Encoding, oRiGiN" }), {
      method: "POST",
      origin: PREVIEW,
    });
    expect(res.headers.get("vary")).toBe("Accept-Encoding, oRiGiN");
  });
  test("Vary: * remains intact", async () => {
    const res = await call(inner(200, { Vary: "*" }), {
      method: "POST",
      origin: PREVIEW,
    });
    expect(res.headers.get("vary")).toBe("*");
  });
  test("the allowlist is read per request (a changed secret applies without a redeploy)", async () => {
    let raw = "";
    const h = withCors(() => new Response("ok"), { methods: "POST", allowedOrigins: () => raw });
    expect((await call(h, { method: "POST", origin: PREVIEW })).status).toBe(403);
    raw = PREVIEW;
    expect((await call(h, { method: "POST", origin: PREVIEW })).status).toBe(200);
  });
});

describe("wiring of every deployed function", () => {
  for (const fn of ["coach", "chart-vision", "market-data", "broker"]) {
    test(`${fn} serves through withCors with ALLOWED_ORIGINS and keeps no CORS of its own`, () => {
      const index = read(`supabase/functions/${fn}/index.ts`);
      const shared = read(`supabase/functions/${fn}/shared.ts`);
      expect(index).toMatch(/import \\{ withCors \\} from "\\.\\.\\/_shared\\/cors\\.ts";/);
      expect(index).toMatch(/Deno\\.serve\\(\\s*withCors\\(/);
      expect(index).toMatch(/allowedOrigins: \\(\\) => Deno\\.env\\.get\\("ALLOWED_ORIGINS"\\)/);
      expect(index + shared).not.toMatch(/Access-Control-Allow-Origin/i);
    });
  }
  test("integrations keeps its own exact allowlist (INTEGRATIONS_ALLOWED_ORIGINS)", () => {
    const index = read("supabase/functions/integrations/index.ts");
    expect(index).toMatch(
      /if \\(origin === null \\|\\| !config\\.allowedOrigins\\.includes\\(origin\\)\\) return \\{\\};/,
    );
    expect(index).toMatch(/"access-control-allow-origin": origin/);
    expect(read("supabase/functions/integrations/config.ts")).toMatch(
      /env\\("INTEGRATIONS_ALLOWED_ORIGINS"\\)/,
    );
  });
  test("connector sends no CORS headers (device-token caller, no browser)", () => {
    const dir = join(ROOT, "supabase/functions/connector");
    const src = readdirSync(dir)
      .filter((f) => f.endsWith(".ts") && statSync(join(dir, f)).isFile())
      .map((f) => readFileSync(join(dir, f), "utf8").replace(/\\/\\*[\\s\\S]*?\\*\\/|\\/\\/.*$/gm, ""))
      .join("\\n");
    expect(src).not.toMatch(/access-control-allow/i);
  });
  test("no Edge Function source answers Access-Control-Allow-Origin: *", () => {
    const walk = (d: string): string[] =>
      readdirSync(d).flatMap((n) => {
        const p = join(d, n);
        return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
      });
    const offenders = walk(join(ROOT, "supabase/functions")).filter((p) =>
      /["']access-control-allow-origin["']\\s*:\\s*["']\\*["']/i.test(
        readFileSync(p, "utf8").replace(/\\/\\*[\\s\\S]*?\\*\\/|\\/\\/.*$/gm, ""),
      ),
    );
    expect(offenders).toEqual([]);
  });
  test("JWT verification: only connector disables it; CORS did not change that", () => {
    const toml = read("supabase/config.toml");
    const off = [...toml.matchAll(/\\[functions\\.([a-z-]+)\\][^[]*?verify_jwt\\s*=\\s*false/g)].map(
      (m) => m[1],
    );
    expect(off).toEqual(["connector"]);
  });
});
