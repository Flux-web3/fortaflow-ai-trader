// LOCAL ACCEPTANCE STACK — not Supabase, not Staging.
//
// /rest/v1/*       → real PostgREST 12.2.3 over local PG17 with migrations 0001–0022 applied.
//                    RLS, triggers, the confirm RPC and the backtest gate are the real ones.
// /auth/v1/*       → MOCK GoTrue: password sign-in for users already in auth.users, issuing
//                    HS256 JWTs PostgREST verifies with the same secret.
// /functions/v1/*  → MOCK Edge Functions: synthetic candles for market-data, and
//                    strategy-interpret / chart-vision answers that are labelled as mocks.
// /__mode          → test controls: failure injection and delays.
import http from "node:http";
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
// The REAL narrowing the deployed functions apply to model output (pure TS, loaded with
// --experimental-strip-types). The mock supplies "model tool output"; everything after
// that is the production code path.
const WT =
  process.env.FF_FUNCTIONS_DIR ?? new URL("../../../supabase/functions", import.meta.url).pathname;
const { asInterpretation } = await import(`${WT}/strategy-interpret/shared.ts`);
const { asDraft } = await import(`${WT}/chart-vision/shared.ts`);

export const SECRET = "local-acceptance-jwt-secret-not-a-real-secret-0123456789";
const PGRST = "http://127.0.0.1:54321";
const PORT = Number(process.env.STACK_PORT ?? 54390);
export const PASSWORD = "local-acceptance-pw";

const b64 = (b) => Buffer.from(b).toString("base64url");
export function sign(claims) {
  const head = b64(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const body = b64(JSON.stringify(claims));
  const sig = crypto.createHmac("sha256", SECRET).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}
function verify(token) {
  const [h, b, s] = (token ?? "").split(".");
  if (!s) return null;
  const want = crypto.createHmac("sha256", SECRET).update(`${h}.${b}`).digest("base64url");
  if (want !== s) return null;
  const claims = JSON.parse(Buffer.from(b, "base64url").toString());
  return claims.exp && claims.exp * 1000 < Date.now() ? null : claims;
}
const sql = (q) =>
  execFileSync(
    "psql",
    [
      "-h",
      process.env.PGHOST ?? "/tmp",
      "-p",
      process.env.PGPORT ?? "55418",
      "-U",
      process.env.PGUSER ?? "postgres",
      "-d",
      process.env.STACK_DB ?? "e2e",
      "-XtA",
      "-c",
      q,
    ],
    {
      encoding: "utf8",
    },
  ).trim();

function userById(id) {
  const row = sql(
    `select json_build_object('id',id,'email',email,'user_metadata',raw_user_meta_data,'created_at',created_at) from auth.users where id='${id.replace(/'/g, "")}'`,
  );
  return row ? JSON.parse(row) : null;
}
function userByEmail(email) {
  const row = sql(
    `select json_build_object('id',id,'email',email,'user_metadata',raw_user_meta_data,'created_at',created_at) from auth.users where lower(email)=lower('${String(email).replace(/'/g, "")}')`,
  );
  return row ? JSON.parse(row) : null;
}
const asUser = (u) => ({
  ...u,
  aud: "authenticated",
  role: "authenticated",
  app_metadata: { provider: "email", providers: ["email"] },
  email_confirmed_at: u.created_at,
  identities: [],
});
function session(u) {
  const now = Math.floor(Date.now() / 1000);
  return {
    access_token: sign({
      sub: u.id,
      email: u.email,
      role: "authenticated",
      aud: "authenticated",
      iat: now,
      exp: now + 3600,
    }),
    token_type: "bearer",
    expires_in: 3600,
    expires_at: now + 3600,
    refresh_token: `local-refresh.${u.id}`,
    user: asUser(u),
  };
}

// ---- synthetic candles (deterministic) ----
const TF_MS = { M1: 6e4, M5: 3e5, M15: 9e5, M30: 1.8e6, H1: 3.6e6, H4: 1.44e7, D1: 8.64e7 };
function candles({ instrument, timeframe, from, to }) {
  const step = TF_MS[timeframe] ?? 3.6e6;
  const start = Date.parse(from),
    end = Math.min(Date.parse(to), start + step * 6000);
  let seed = [...instrument].reduce((a, c) => a + c.charCodeAt(0), 0);
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const base = instrument.includes("BTC") ? 40000 : instrument.includes("JPY") ? 150 : 1.1;
  const out = [];
  let price = base;
  for (let t = start, i = 0; t < end; t += step, i++) {
    const drift = Math.sin(i / 40) * base * 0.002 + (rnd() - 0.5) * base * 0.003;
    const open = price,
      close = Math.max(base * 0.5, price + drift);
    const high = Math.max(open, close) + rnd() * base * 0.0015;
    const low = Math.min(open, close) - rnd() * base * 0.0015;
    out.push([t, open, high, low, close, Math.round(rnd() * 1000)]);
    price = close;
  }
  return {
    candles: out,
    provider: "yahoo",
    ticker: `LOCALMOCK:${instrument}`,
    sourceLabel: `LOCAL MOCK synthetic ${instrument}`,
    timeframe,
    from,
    to,
    clampedFrom: null,
    notice: "Synthetic prices from the local acceptance stack (mock).",
  };
}

// ---- modes (test controls) ----
const mode = {
  failProfilePatch: 0,
  delayProfileGetMs: 0,
  failPrefsGet: 0,
  delayPrefsGetMs: 0,
  interpret: "unconfigured",
  chart: "draft",
};
const log = [];

const json = (res, status, body, extra = {}) => {
  res.writeHead(status, {
    "content-type": "application/json",
    "x-local-mock": "true",
    ...cors,
    ...extra,
  });
  res.end(JSON.stringify(body));
};
const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-headers": "*",
  "access-control-allow-methods": "GET,POST,PATCH,PUT,DELETE,OPTIONS",
  "access-control-expose-headers": "content-range, x-local-mock",
};
const readBody = (req) =>
  new Promise((r) => {
    const c = [];
    req.on("data", (d) => c.push(d));
    req.on("end", () => r(Buffer.concat(c)));
  });

http
  .createServer(async (req, res) => {
    const url = new URL(req.url, "http://x");
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors);
      return res.end();
    }
    const body = await readBody(req);
    log.push(`${req.method} ${url.pathname}${url.search}`);

    if (url.pathname === "/__mode") {
      if (req.method === "POST") Object.assign(mode, JSON.parse(body.toString() || "{}"));
      return json(res, 200, { mode, log: log.slice(-200) });
    }

    // ---- MOCK auth ----
    if (url.pathname.startsWith("/auth/v1/")) {
      const path = url.pathname.slice(9);
      if (path === "settings")
        return json(res, 200, { external: { email: true, google: false }, disable_signup: false });
      if (path === "token") {
        const input = JSON.parse(body.toString() || "{}");
        if (url.searchParams.get("grant_type") === "password") {
          const u = userByEmail(input.email);
          if (!u || input.password !== PASSWORD)
            return json(res, 400, {
              error: "invalid_grant",
              error_description: "Invalid login credentials",
              code: "invalid_credentials",
              msg: "Invalid login credentials",
            });
          return json(res, 200, session(u));
        }
        if (url.searchParams.get("grant_type") === "refresh_token") {
          const id = String(input.refresh_token ?? "").split(".")[1];
          const u = id && userById(id);
          return u
            ? json(res, 200, session(u))
            : json(res, 400, { error: "invalid_grant", msg: "Invalid Refresh Token" });
        }
      }
      if (path === "user") {
        const claims = verify((req.headers.authorization ?? "").replace(/^Bearer /, ""));
        const u = claims?.sub && claims.role === "authenticated" && userById(claims.sub);
        return u
          ? json(res, 200, asUser(u))
          : json(res, 401, { code: 401, msg: "invalid JWT", error_code: "bad_jwt" });
      }
      if (path === "logout") {
        res.writeHead(204, cors);
        return res.end();
      }
      return json(res, 404, { msg: `local mock auth does not implement ${path}` });
    }

    // ---- MOCK functions ----
    if (url.pathname.startsWith("/functions/v1/")) {
      const fn = url.pathname.slice(14);
      const input = JSON.parse(body.toString() || "{}");
      if (fn === "market-data") return json(res, 200, candles(input));
      if (fn === "strategy-interpret") {
        if (mode.interpret === "unconfigured")
          return json(res, 200, {
            configured: false,
            reason: "local acceptance stack: no model is connected (mock)",
          });
        // MOCK model tool output, then the real asInterpretation. It includes one row in
        // the canonical vocabulary (RSI above 60 — a number the trader did not write) and
        // one that is not ("is above"), which the real narrowing must drop and report.
        const raw = {
          name: "",
          description: input.description,
          market: "Crypto",
          instruments: ["BTC/USD"],
          timeframe: "H1",
          entryConditions: [
            {
              category: "indicator",
              subject: "RSI(14)",
              operator: "above",
              value: "60",
              join: "IF",
            },
            {
              category: "indicator",
              subject: "Momentum",
              operator: "is above",
              value: "strong",
              join: "AND",
            },
          ],
          exitConditions: [],
          riskNotes: [],
          chartRead: { observed: [], undetermined: [], confidence: "medium" },
          questions: [
            {
              topic: "Entry",
              prompt: "LOCAL MOCK: what does 'strong' mean to you?",
              why: "mock model question",
            },
          ],
        };
        return json(res, 200, {
          configured: true,
          model: "LOCAL-MOCK-interpreter",
          ...asInterpretation(raw),
        });
      }
      if (fn === "chart-vision") {
        const result = asDraft({
          name: "Chart import (local mock)",
          description: "Read from a chart image by the LOCAL MOCK chart reader.",
          market: "Forex",
          instruments: ["EUR/USD"],
          entryConditions: [
            {
              category: "price",
              subject: "Price",
              operator: "crosses_above",
              value: "EMA(50)",
              join: "IF",
            },
          ],
          exitConditions: [],
          riskNotes: [],
          chartRead: {
            observed: ["LOCAL MOCK: price and one moving average"],
            undetermined: ["Timeframe label not legible"],
            confidence: "low",
          },
        });
        return json(res, 200, {
          configured: true,
          usable: result.draft.entryConditions.length > 0,
          draft: result.draft,
          reading: result.reading,
          dropped: result.dropped,
        });
      }
      return json(res, 404, { error: `local mock has no function ${fn}` });
    }

    // ---- real PostgREST ----
    if (url.pathname.startsWith("/rest/v1/")) {
      const target = PGRST + url.pathname.slice(8) + url.search;
      if (url.pathname.startsWith("/rest/v1/profiles")) {
        if (req.method === "PATCH" && mode.failProfilePatch > 0) {
          mode.failProfilePatch -= 1;
          return json(res, 503, {
            message: "injected failure from the local acceptance stack",
            code: "LOCALMOCK",
          });
        }
        if (req.method === "GET" && mode.delayProfileGetMs > 0)
          await new Promise((r) => setTimeout(r, mode.delayProfileGetMs));
        // Only the preferences read (it selects risk_pct), so sign-in's profile read is unaffected.
        const prefsRead = req.method === "GET" && /risk_pct/.test(decodeURIComponent(url.search));
        if (prefsRead && mode.failPrefsGet > 0) {
          mode.failPrefsGet -= 1;
          return json(res, 503, {
            message: "injected read failure from the local acceptance stack",
            code: "LOCALMOCK",
          });
        }
        if (prefsRead && mode.delayPrefsGetMs > 0)
          await new Promise((r) => setTimeout(r, mode.delayPrefsGetMs));
      }
      const headers = { ...req.headers };
      delete headers.host;
      delete headers["content-length"];
      const upstream = await fetch(target, {
        method: req.method,
        headers,
        body: ["GET", "HEAD"].includes(req.method) ? undefined : body,
      });
      const out = Buffer.from(await upstream.arrayBuffer());
      const h = { ...cors };
      upstream.headers.forEach((v, k) => {
        if (!["content-encoding", "transfer-encoding", "connection", "content-length"].includes(k))
          h[k] = v;
      });
      res.writeHead(upstream.status, h);
      return res.end(out);
    }
    json(res, 404, { msg: "not found in local stack" });
  })
  .listen(PORT, "127.0.0.1", () => console.log(`local acceptance stack on ${PORT}`));
