/**
 * An in-memory stand-in for the slice of Supabase the QA harness touches.
 *
 * SELF-TEST ONLY. NOTHING THIS MODULE ANSWERS IS EVIDENCE ABOUT STAGING.
 *
 * `two-tenant-browser-qa.mjs` and `tests/integration/storage-ownership.test.ts` are
 * written to run against the staging Supabase project, which the machine that wrote
 * them could not reach. This fake exists so the harness itself can be exercised end to
 * end without that project: its selectors, its route handling, its console and
 * hydration checks, its report and its cleanup. It proves the harness drives the app
 * correctly; it proves nothing about the database, because every rule below is this
 * file's own approximation of a policy, not the policy.
 *
 * What it approximates, so a reader knows where the edges are:
 *   - GoTrue: password sign-in, refresh, logout, /user, /settings, admin create and
 *     delete. Tokens are JWT-shaped but unsigned; the fake trusts the payload.
 *   - PostgREST: select with eq/neq/gt/gte/lt/lte/is/in filters, order, limit,
 *     one-level embeds for the relations the app selects, insert/update/delete,
 *     `Prefer: return=representation` and `count=exact`, single-object Accept. Row
 *     ownership mirrors the "own rows" policies (user_id, or id on profiles), and
 *     inserts check that a parent row has the same owner (migrations 0009 and 0016).
 *     Unknown filter operators are IGNORED, which is lenient, not safe.
 *   - Storage: the journal-images bucket with migration 0015's MIME list, 5 MiB
 *     limit and first-path-segment ownership rule; upload, upsert, update, download,
 *     signed URLs, list, move and remove, with the error shapes the Storage API uses.
 *   - Edge Functions: `integrations` lists one provider and refuses OAuth redemption;
 *     `market-data` answers 503, standing in for "no price data on this project".
 *
 * Exposed as a plain request handler so it can sit behind both Playwright's
 * `context.route` (the browser) and a `fetch` passed to supabase-js (Node).
 */

import { randomUUID } from "node:crypto";

const JOURNAL_BUCKET = {
  id: "journal-images",
  public: false,
  fileSizeLimit: 5 * 1024 * 1024,
  allowedMimeTypes: ["image/jpeg", "image/png", "image/gif", "image/webp"],
};

/** Embeds the app selects, keyed by the table being read. */
const RELATIONS = {
  strategies: {
    strategy_versions: { kind: "many", table: "strategy_versions", fk: "strategy_id" },
    backtests: { kind: "many", table: "backtests", fk: "strategy_id" },
  },
  backtests: {
    strategies: { kind: "one", table: "strategies", fk: "strategy_id" },
    backtest_trades: { kind: "many", table: "backtest_trades", fk: "backtest_id" },
  },
  journal_entries: {
    strategies: { kind: "one", table: "strategies", fk: "strategy_id" },
    journal_entry_images: { kind: "many", table: "journal_entry_images", fk: "entry_id" },
  },
  alerts: { strategies: { kind: "one", table: "strategies", fk: "strategy_id" } },
  stress_tests: { backtests: { kind: "one", table: "backtests", fk: "backtest_id" } },
};

/** Parents whose owner must match the child's (0009 composite FKs, 0016). */
const SAME_OWNER_PARENTS = {
  strategy_versions: [["strategy_id", "strategies"]],
  backtests: [["strategy_id", "strategies"]],
  backtest_trades: [["backtest_id", "backtests"]],
  journal_entries: [["strategy_id", "strategies"]],
  journal_entry_images: [["entry_id", "journal_entries"]],
  alerts: [["strategy_id", "strategies"]],
};

const UNIQUE = {
  strategy_versions: [["strategy_id", "version"]],
  journal_entry_images: [["storage_path"]],
};

const now = () => new Date().toISOString();

/** Column defaults for the tables the harness writes, from 0001 onwards. */
function defaults(table) {
  const stamp = now();
  switch (table) {
    case "profiles":
      return {
        name: "",
        initials: "",
        onboarded: false,
        markets: [],
        styles: [],
        risk_pct: null,
        starting_equity: null,
        active_account_id: null,
        auto_journal_provider_trades: false,
        created_at: stamp,
        updated_at: stamp,
      };
    case "strategies":
      return {
        description: "",
        market: "",
        instruments: [],
        sessions: [],
        status: "draft",
        tags: [],
        entry_conditions: [],
        exit_conditions: [],
        actions: [],
        risk: {},
        version: "v1.0",
        stats: {},
        created_at: stamp,
        updated_at: stamp,
      };
    case "strategy_versions":
      return {
        change_summary: "",
        win_rate_snapshot: null,
        net_return_snapshot: null,
        definition: null,
        definition_source: "snapshot",
        created_at: stamp,
      };
    case "backtests":
      return {
        strategy_version: "v1.0",
        strategy_version_id: null,
        initial_capital: 10000,
        risk_per_trade_pct: 1,
        status: "queued",
        run_at: stamp,
        metrics: {},
        equity_curve: [],
        r_distribution: [],
        session_breakdown: [],
        ai_summary: "",
        diagnostics: {},
        created_at: stamp,
      };
    case "alerts":
      return {
        strategy_id: null,
        strategy_name: "",
        status: "active",
        natural_language: "",
        conditions: [],
        channels: ["in-app"],
        created_at: stamp,
        last_checked_at: null,
        triggered_at: null,
      };
    case "journal_entries":
      return {
        strategy_id: null,
        strategy_name: "",
        position_size: 0,
        risk_pct: 0,
        r_multiple: 0,
        pnl: 0,
        adherence_score: 0,
        rules_followed: [],
        notes: "",
        market_conditions: "",
        ai_review: "",
        screenshot_path: null,
        source: "manual",
        provider_account_id: null,
        provider_position_external_id: null,
        created_at: stamp,
      };
    case "journal_entry_images":
      return { caption: "", position: 0, width: null, height: null, created_at: stamp };
    default:
      return { created_at: stamp };
  }
}

const b64url = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

/** A JWT-shaped token. Unsigned: the fake reads the payload and trusts it. */
export function fakeJwt(payload) {
  return `${b64url({ alg: "HS256", typ: "JWT" })}.${b64url(payload)}.self-test-unsigned`;
}

function decodeJwt(token) {
  const part = typeof token === "string" ? token.split(".")[1] : undefined;
  if (!part) return null;
  try {
    return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
  } catch {
    return null;
  }
}

const json = (status, body, headers = {}) => ({
  status,
  headers: { "content-type": "application/json", ...headers },
  body: body === undefined ? "" : JSON.stringify(body),
});

const storageError = (statusCode, error, message) =>
  json(400, { statusCode: String(statusCode), error, message });

const rlsDenied = () =>
  storageError(403, "Unauthorized", "new row violates row-level security policy");
const objectNotFound = () => storageError(404, "not_found", "Object not found");

/** Split a PostgREST select list at top-level commas. */
function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const char of text) {
    if (char === "(") depth += 1;
    if (char === ")") depth -= 1;
    if (char === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function parseEmbeds(select) {
  const embeds = [];
  for (const token of splitTopLevel(select ?? "*")) {
    const match = /^(?:\w+:)?(\w+)(?:!\w+)?\s*\(([\s\S]*)\)$/.exec(token);
    if (match) embeds.push({ name: match[1], select: match[2] });
  }
  return embeds;
}

function matches(row, column, expression) {
  const negate = expression.startsWith("not.");
  const body = negate ? expression.slice(4) : expression;
  const dot = body.indexOf(".");
  if (dot < 0) return true;
  const op = body.slice(0, dot);
  const raw = body.slice(dot + 1);
  const value = row[column];
  const text = value === null || value === undefined ? null : String(value);
  let result;
  switch (op) {
    case "eq":
      result = text === raw;
      break;
    case "neq":
      result = text !== raw;
      break;
    case "gt":
      result = text !== null && text > raw;
      break;
    case "gte":
      result = text !== null && text >= raw;
      break;
    case "lt":
      result = text !== null && text < raw;
      break;
    case "lte":
      result = text !== null && text <= raw;
      break;
    case "is":
      result =
        raw === "null" ? value === null || value === undefined : String(value) === String(raw);
      break;
    case "like":
    case "ilike": {
      const source = raw
        .split(/[%*]/)
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*");
      result = text !== null && new RegExp(`^${source}$`, op === "ilike" ? "is" : "s").test(text);
      break;
    }
    case "in": {
      const list = raw
        .replace(/^\(|\)$/g, "")
        .split(",")
        .map((item) => item.replace(/^"|"$/g, ""));
      result = text !== null && list.includes(text);
      break;
    }
    default:
      // Lenient on purpose; see the module header.
      return true;
  }
  return negate ? !result : result;
}

const RESERVED_PARAMS = new Set(["select", "order", "limit", "offset", "on_conflict", "columns"]);

export function createFakeSupabase({ url, serviceRoleKey, anonKey } = {}) {
  const origin = new URL(url ?? "http://127.0.0.1:54329").origin;
  const users = new Map();
  const sessions = new Map();
  const refreshTokens = new Map();
  const tables = new Map();
  const objects = new Map();
  const signedTokens = new Map();
  const log = [];

  const rows = (table) => {
    if (!tables.has(table)) tables.set(table, []);
    return tables.get(table);
  };

  function caller(headers) {
    const bearer = (headers["authorization"] ?? "").replace(/^Bearer\s+/i, "");
    const claims = decodeJwt(bearer || headers["apikey"]);
    if (!claims) return { role: "anon", sub: null };
    if (claims.role === "service_role") return { role: "service_role", sub: null };
    if (claims.role === "authenticated" && claims.sub && users.has(claims.sub)) {
      if (claims.session_id && !sessions.has(claims.session_id)) {
        return { role: "anon", sub: null, revoked: true };
      }
      return { role: "authenticated", sub: claims.sub };
    }
    return { role: "anon", sub: null };
  }

  function owns(who, table, row) {
    if (who.role === "service_role") return true;
    if (who.role !== "authenticated") return false;
    if (table === "profiles") return row.id === who.sub;
    if ("user_id" in row) return row.user_id === who.sub;
    return true;
  }

  function publicUser(user) {
    return {
      id: user.id,
      aud: "authenticated",
      role: "authenticated",
      email: user.email,
      email_confirmed_at: user.created_at,
      phone: "",
      app_metadata: { provider: "email", providers: ["email"] },
      user_metadata: {},
      identities: [],
      created_at: user.created_at,
      updated_at: user.created_at,
      is_anonymous: false,
    };
  }

  function issueSession(user) {
    const sessionId = randomUUID();
    const iat = Math.floor(Date.now() / 1000);
    const accessToken = fakeJwt({
      sub: user.id,
      role: "authenticated",
      aud: "authenticated",
      email: user.email,
      session_id: sessionId,
      iat,
      exp: iat + 3600,
    });
    const refreshToken = randomUUID().replaceAll("-", "");
    sessions.set(sessionId, user.id);
    refreshTokens.set(refreshToken, user.id);
    return {
      access_token: accessToken,
      token_type: "bearer",
      expires_in: 3600,
      expires_at: iat + 3600,
      refresh_token: refreshToken,
      user: publicUser(user),
    };
  }

  function deleteUser(id) {
    users.delete(id);
    for (const [sessionId, owner] of sessions) if (owner === id) sessions.delete(sessionId);
    for (const [name, list] of tables) {
      tables.set(
        name,
        list.filter((row) => row.user_id !== id && !(name === "profiles" && row.id === id)),
      );
    }
  }

  // ------------------------------------------------------------------ auth

  function handleAuth(req, who, body) {
    const route = req.url.pathname.replace(/^\/auth\/v1/, "");
    const grant = req.url.searchParams.get("grant_type");

    if (route === "/settings") {
      return json(200, { external: { email: true, google: false }, disable_signup: false });
    }
    if (route === "/token" && grant === "password") {
      const user = [...users.values()].find((candidate) => candidate.email === body?.email);
      if (!user || user.password !== body?.password) {
        return json(400, {
          code: 400,
          error_code: "invalid_credentials",
          msg: "Invalid login credentials",
        });
      }
      return json(200, issueSession(user));
    }
    if (route === "/token" && grant === "refresh_token") {
      const id = refreshTokens.get(body?.refresh_token);
      const user = id ? users.get(id) : undefined;
      if (!user) {
        return json(400, {
          code: 400,
          error_code: "refresh_token_not_found",
          msg: "Invalid Refresh Token",
        });
      }
      return json(200, issueSession(user));
    }
    if (route === "/user" && req.method === "GET") {
      if (who.role !== "authenticated") {
        return json(403, {
          code: 403,
          error_code: "session_not_found",
          msg: "Session from session_id claim in JWT does not exist",
        });
      }
      return json(200, publicUser(users.get(who.sub)));
    }
    if (route === "/logout") {
      const claims = decodeJwt((req.headers["authorization"] ?? "").replace(/^Bearer\s+/i, ""));
      if (claims?.sub) {
        for (const [sessionId, owner] of sessions) {
          if (owner === claims.sub) sessions.delete(sessionId);
        }
      }
      return { status: 204, headers: {}, body: "" };
    }
    if (route === "/signup" || route === "/otp" || route === "/resend") {
      return json(400, {
        code: 400,
        error_code: "signup_disabled",
        msg: "Self-test fake: sign-up is not simulated",
      });
    }
    if (route.startsWith("/admin/users")) {
      if (who.role !== "service_role") {
        return json(403, { code: 403, error_code: "not_admin", msg: "User not allowed" });
      }
      const id = route.split("/")[3];
      if (req.method === "POST" && !id) {
        if ([...users.values()].some((user) => user.email === body?.email)) {
          return json(422, { code: 422, error_code: "email_exists", msg: "Email already exists" });
        }
        const user = {
          id: randomUUID(),
          email: body?.email,
          password: body?.password,
          created_at: now(),
        };
        users.set(user.id, user);
        // What the on_auth_user_created trigger does.
        rows("profiles").push({ ...defaults("profiles"), id: user.id, email: user.email });
        return json(200, publicUser(user));
      }
      if (req.method === "DELETE" && id) {
        if (!users.has(id)) return json(404, { code: 404, error_code: "user_not_found" });
        deleteUser(id);
        return json(200, {});
      }
      if (req.method === "GET" && id) {
        const user = users.get(id);
        return user ? json(200, publicUser(user)) : json(404, { code: 404, msg: "User not found" });
      }
    }
    return json(404, { code: 404, msg: `Self-test fake has no auth route ${route}` });
  }

  // ------------------------------------------------------------- postgrest

  function embed(table, row, select, who) {
    const out = { ...row };
    for (const { name, select: inner } of parseEmbeds(select)) {
      const relation = RELATIONS[table]?.[name];
      if (!relation) {
        out[name] = null;
        continue;
      }
      const visible = rows(relation.table).filter((child) => owns(who, relation.table, child));
      if (relation.kind === "many") {
        out[name] = visible
          .filter((child) => child[relation.fk] === row.id)
          .map((child) => embed(relation.table, child, inner, who));
      } else {
        const parent = visible.find((candidate) => candidate.id === row[relation.fk]);
        out[name] = parent ? embed(relation.table, parent, inner, who) : null;
      }
    }
    return out;
  }

  function filtered(table, params, who) {
    let list = rows(table).filter((row) => owns(who, table, row));
    for (const [column, expression] of params) {
      if (RESERVED_PARAMS.has(column) || column === "or" || column === "and") continue;
      list = list.filter((row) => matches(row, column, expression));
    }
    return list;
  }

  function respondRows(req, list, total, status = 200) {
    const prefer = req.headers["prefer"] ?? "";
    const headers = {};
    if (prefer.includes("count=")) {
      headers["content-range"] = list.length ? `0-${list.length - 1}/${total}` : `*/${total}`;
    }
    if ((req.headers["accept"] ?? "").includes("vnd.pgrst.object")) {
      if (list.length !== 1) {
        return json(406, {
          code: "PGRST116",
          details: `The result contains ${list.length} rows`,
          hint: null,
          message: "JSON object requested, multiple (or no) rows returned",
        });
      }
      return json(status, list[0], headers);
    }
    if (req.method === "HEAD") return { status, headers, body: "" };
    return json(status, list, headers);
  }

  function checkWrite(table, row, who) {
    if (who.role !== "service_role") {
      const ownerOk = table === "profiles" ? row.id === who.sub : row.user_id === who.sub;
      if (who.role !== "authenticated" || !ownerOk) {
        return json(403, {
          code: "42501",
          details: null,
          hint: null,
          message: `new row violates row-level security policy for table "${table}"`,
        });
      }
    }
    for (const [column, parentTable] of SAME_OWNER_PARENTS[table] ?? []) {
      if (row[column] === null || row[column] === undefined) continue;
      const parent = rows(parentTable).find((candidate) => candidate.id === row[column]);
      if (!parent || parent.user_id !== row.user_id) {
        return json(409, {
          code: "23503",
          details: `Key (${column}, user_id) is not present in table "${parentTable}".`,
          hint: null,
          message: `insert or update on table "${table}" violates foreign key constraint`,
        });
      }
    }
    return null;
  }

  function checkUnique(table, row, ignore) {
    for (const columns of UNIQUE[table] ?? []) {
      const clash = rows(table).some(
        (other) => other !== ignore && columns.every((column) => other[column] === row[column]),
      );
      if (clash) {
        return json(409, {
          code: "23505",
          details: `Key (${columns.join(", ")}) already exists.`,
          hint: null,
          message: `duplicate key value violates unique constraint "${table}_${columns.join("_")}_key"`,
        });
      }
    }
    return null;
  }

  function saveStrategyVersion(req, who, args) {
    const strategy = rows("strategies").find(
      (row) => row.id === args?.p_strategy_id && owns(who, "strategies", row),
    );
    if (!strategy) {
      return json(400, { code: "P0002", message: "strategy not found", details: null, hint: null });
    }
    const [major, minor] = String(strategy.version).split(".");
    const version = `${major}.${Number.parseInt(minor || "0", 10) + 1}`;
    const forbidden = ["id", "user_id", "created_at", "updated_at", "version"];
    for (const [key, value] of Object.entries(args?.p_patch ?? {})) {
      if (!forbidden.includes(key)) strategy[key] = value;
    }
    strategy.version = version;
    strategy.updated_at = now();
    rows("strategy_versions").push({
      ...defaults("strategy_versions"),
      id: randomUUID(),
      strategy_id: strategy.id,
      user_id: strategy.user_id,
      version,
      change_summary: args?.p_change_summary ?? "",
      created_at: strategy.updated_at,
      definition: {
        entry_conditions: strategy.entry_conditions,
        exit_conditions: strategy.exit_conditions,
      },
    });
    return respondRows(req, [strategy], 1);
  }

  function handleRest(req, who, body) {
    const route = req.url.pathname.replace(/^\/rest\/v1\//, "");
    const params = [...req.url.searchParams.entries()];
    const select = req.url.searchParams.get("select") ?? "*";
    const prefer = req.headers["prefer"] ?? "";
    const wantsRows = prefer.includes("return=representation");

    if (route.startsWith("rpc/")) {
      const name = route.slice(4);
      if (name === "save_strategy_version") return saveStrategyVersion(req, who, body);
      return json(404, {
        code: "PGRST202",
        message: `Self-test fake has no function public.${name}`,
        details: null,
        hint: null,
      });
    }

    const table = route;
    // Migration 0018: no privileges for anon/authenticated on this table at all.
    if (table === "broker_credentials" && who.role !== "service_role") {
      return json(403, {
        code: "42501",
        details: null,
        hint: null,
        message: "permission denied for table broker_credentials",
      });
    }
    if (req.method === "GET" || req.method === "HEAD") {
      let list = filtered(table, params, who);
      const order = req.url.searchParams.get("order");
      if (order) {
        const [column, direction] = order.split(",")[0].split(".");
        list = [...list].sort((a, b) => {
          const left = String(a[column] ?? "");
          const right = String(b[column] ?? "");
          return direction === "desc" ? right.localeCompare(left) : left.localeCompare(right);
        });
      }
      const total = list.length;
      const offset = Number(req.url.searchParams.get("offset") ?? 0);
      const limit = req.url.searchParams.get("limit");
      list = list.slice(offset, limit === null ? undefined : offset + Number(limit));
      return respondRows(
        req,
        list.map((row) => embed(table, row, select, who)),
        total,
      );
    }

    if (req.method === "POST") {
      const incoming = Array.isArray(body) ? body : [body];
      const upsert = prefer.includes("resolution=merge-duplicates");
      const written = [];
      for (const values of incoming) {
        const existing =
          upsert && values.id ? rows(table).find((row) => row.id === values.id) : undefined;
        const row = existing
          ? { ...existing, ...values }
          : { ...defaults(table), id: randomUUID(), ...values };
        const denied = checkWrite(table, row, who) ?? checkUnique(table, row, existing);
        if (denied) return denied;
        if (existing) Object.assign(existing, row);
        else rows(table).push(row);
        written.push(existing ?? row);
      }
      if (!wantsRows) return { status: 201, headers: {}, body: "" };
      return respondRows(
        req,
        written.map((row) => embed(table, row, select, who)),
        written.length,
        201,
      );
    }

    if (req.method === "PATCH") {
      const targets = filtered(table, params, who);
      for (const row of targets) {
        const next = { ...row, ...body };
        const denied = checkWrite(table, next, who) ?? checkUnique(table, next, row);
        if (denied) return denied;
      }
      for (const row of targets) Object.assign(row, body);
      if (!wantsRows) {
        const headers = prefer.includes("count=") ? { "content-range": `*/${targets.length}` } : {};
        return { status: 204, headers, body: "" };
      }
      return respondRows(
        req,
        targets.map((row) => embed(table, row, select, who)),
        targets.length,
      );
    }

    if (req.method === "DELETE") {
      const targets = new Set(filtered(table, params, who));
      tables.set(
        table,
        rows(table).filter((row) => !targets.has(row)),
      );
      // Cascades the harness relies on.
      if (table === "strategies") {
        for (const child of ["strategy_versions", "backtests"]) {
          tables.set(
            child,
            rows(child).filter(
              (row) => ![...targets].some((parent) => parent.id === row.strategy_id),
            ),
          );
        }
      }
      if (table === "journal_entries") {
        tables.set(
          "journal_entry_images",
          rows("journal_entry_images").filter(
            (row) => ![...targets].some((parent) => parent.id === row.entry_id),
          ),
        );
      }
      if (!wantsRows) {
        const headers = prefer.includes("count=") ? { "content-range": `*/${targets.size}` } : {};
        return { status: 204, headers, body: "" };
      }
      return respondRows(req, [...targets], targets.size);
    }

    return json(405, { message: `Self-test fake: ${req.method} not handled` });
  }

  // --------------------------------------------------------------- storage

  const canTouch = (who, name) => {
    if (who.role === "service_role") return true;
    if (who.role !== "authenticated") return false;
    const segments = name.split("/");
    return segments.length >= 2 && segments[0] === who.sub;
  };

  async function readUpload(req) {
    const type = req.headers["content-type"] ?? "";
    if (type.startsWith("multipart/form-data")) {
      const form = await new Request("http://fake.local/upload", {
        method: "POST",
        headers: { "content-type": type },
        body: req.body ?? Buffer.alloc(0),
      }).formData();
      for (const [, value] of form.entries()) {
        if (typeof value !== "string") {
          return {
            bytes: Buffer.from(await value.arrayBuffer()),
            contentType: value.type || "application/octet-stream",
          };
        }
      }
      return { bytes: Buffer.alloc(0), contentType: "application/octet-stream" };
    }
    return { bytes: req.body ?? Buffer.alloc(0), contentType: type || "application/octet-stream" };
  }

  function metadataOf(object) {
    return {
      name: object.name,
      bucket_id: object.bucket,
      id: object.id,
      owner: object.owner,
      created_at: object.created_at,
      updated_at: object.updated_at,
      metadata: { size: object.bytes.length, mimetype: object.contentType },
    };
  }

  async function handleStorage(req, who, rawBody) {
    const route = req.url.pathname.replace(/^\/storage\/v1/, "");
    const segments = route.split("/").filter(Boolean).map(decodeURIComponent);
    const parse = () => {
      try {
        return JSON.parse(rawBody?.toString("utf8") || "{}");
      } catch {
        return {};
      }
    };

    // /object/move
    if (segments[0] === "object" && segments[1] === "move" && req.method === "POST") {
      const { bucketId, sourceKey, destinationKey, destinationBucket } = parse();
      const source = objects.get(`${bucketId}/${sourceKey}`);
      if (!source || !canTouch(who, sourceKey)) return objectNotFound();
      if (!canTouch(who, destinationKey)) return rlsDenied();
      const target = `${destinationBucket ?? bucketId}/${destinationKey}`;
      if (objects.has(target)) {
        return storageError(409, "Duplicate", "The resource already exists");
      }
      objects.delete(`${bucketId}/${sourceKey}`);
      objects.set(target, { ...source, name: destinationKey, updated_at: now() });
      return json(200, { message: "Successfully moved" });
    }

    // /object/list/{bucket}
    if (segments[0] === "object" && segments[1] === "list" && req.method === "POST") {
      const bucket = segments[2];
      const { prefix = "" } = parse();
      const folder = prefix.replace(/\/$/, "");
      const seen = new Map();
      for (const object of objects.values()) {
        if (object.bucket !== bucket || !canTouch(who, object.name)) continue;
        const rest = folder ? object.name.slice(folder.length + 1) : object.name;
        if (folder && !object.name.startsWith(`${folder}/`)) continue;
        const [head, ...tail] = rest.split("/");
        if (tail.length) seen.set(head, { name: head, id: null, metadata: null });
        else seen.set(head, { ...metadataOf(object), name: head });
      }
      return json(200, [...seen.values()]);
    }

    // /object/sign/{bucket}[/{path}]
    if (segments[0] === "object" && segments[1] === "sign") {
      const bucket = segments[2];
      if (req.method === "GET") {
        const name = segments.slice(3).join("/");
        const key = signedTokens.get(req.url.searchParams.get("token") ?? "");
        const object = key === `${bucket}/${name}` ? objects.get(key) : undefined;
        if (!object) return storageError(400, "InvalidJWT", "invalid signature");
        return {
          status: 200,
          headers: { "content-type": object.contentType },
          body: object.bytes,
        };
      }
      const sign = (name) => {
        const key = `${bucket}/${name}`;
        if (!objects.has(key) || !canTouch(who, name)) return null;
        const token = fakeJwt({ url: key, iat: Math.floor(Date.now() / 1000) });
        signedTokens.set(token, key);
        return `/object/sign/${bucket}/${name}?token=${token}`;
      };
      if (segments.length > 3) {
        const signed = sign(segments.slice(3).join("/"));
        return signed ? json(200, { signedURL: signed }) : objectNotFound();
      }
      const { paths = [] } = parse();
      return json(
        200,
        paths.map((name) => {
          const signed = sign(name);
          return signed
            ? { path: name, signedURL: signed, error: null }
            : {
                path: name,
                signedURL: null,
                error: "Either the object does not exist or you do not have access to it",
              };
        }),
      );
    }

    // /object/{bucket}  DELETE  (remove)
    if (segments[0] === "object" && segments.length === 2 && req.method === "DELETE") {
      const bucket = segments[1];
      const { prefixes = [] } = parse();
      const removed = [];
      for (const name of prefixes) {
        const key = `${bucket}/${name}`;
        const object = objects.get(key);
        if (object && canTouch(who, name)) {
          objects.delete(key);
          removed.push(metadataOf(object));
        }
      }
      return json(200, removed);
    }

    // /object[/authenticated]/{bucket}/{path}
    if (segments[0] === "object") {
      const offset = segments[1] === "authenticated" ? 2 : 1;
      const bucket = segments[offset];
      const name = segments.slice(offset + 1).join("/");
      const key = `${bucket}/${name}`;
      if (bucket !== JOURNAL_BUCKET.id) {
        return storageError(404, "Bucket not found", "Bucket not found");
      }

      if (req.method === "GET" || req.method === "HEAD") {
        const object = objects.get(key);
        if (!object || !canTouch(who, name)) return objectNotFound();
        return {
          status: 200,
          headers: { "content-type": object.contentType },
          body: req.method === "HEAD" ? "" : object.bytes,
        };
      }

      if (req.method === "POST" || req.method === "PUT") {
        const { bytes, contentType } = await readUpload({ ...req, body: rawBody });
        const mime = contentType.split(";")[0].trim();
        if (!JOURNAL_BUCKET.allowedMimeTypes.includes(mime)) {
          return storageError(415, "invalid_mime_type", `mime type ${mime} is not supported`);
        }
        if (bytes.length > JOURNAL_BUCKET.fileSizeLimit) {
          return storageError(
            413,
            "Payload too large",
            "The object exceeded the maximum allowed size",
          );
        }
        const existing = objects.get(key);
        const upsert = (req.headers["x-upsert"] ?? "false") === "true";
        if (req.method === "PUT") {
          if (!existing || !canTouch(who, name)) return objectNotFound();
        } else {
          if (!canTouch(who, name)) return rlsDenied();
          if (existing && !upsert) {
            return storageError(409, "Duplicate", "The resource already exists");
          }
        }
        const object = {
          id: existing?.id ?? randomUUID(),
          bucket,
          name,
          owner: who.sub,
          bytes,
          contentType: mime,
          created_at: existing?.created_at ?? now(),
          updated_at: now(),
        };
        objects.set(key, object);
        return json(200, { Id: object.id, Key: key });
      }
    }

    return json(404, { message: `Self-test fake has no storage route ${route}` });
  }

  // ------------------------------------------------------------- functions

  const provider = {
    id: "binance",
    name: "Binance",
    kind: "exchange",
    capabilities: ["balances", "trades"],
    authFields: [{ name: "apiKey", label: "API key", secret: false }],
    readOnly: true,
    historyHorizonDays: null,
    notes: "Self-test fixture",
    configured: true,
    authKind: "form",
    createKeyUrl: null,
  };

  function handleFunctions(req, who, body) {
    const name = req.url.pathname.replace(/^\/functions\/v1\//, "").split("/")[0];
    if (name === "integrations") {
      if (body?.action === "providers") return json(200, { providers: [provider] });
      if (who.role !== "authenticated") return json(401, { error: "Not signed in" });
      if (typeof body?.action === "string" && body.action.toLowerCase().includes("oauth")) {
        return json(400, {
          error: "Self-test fake: that OAuth state was not issued to this account.",
          kind: "auth",
          retryable: false,
        });
      }
      return json(200, { connections: [], jobs: [], accounts: [] });
    }
    if (name === "market-data") {
      return json(503, { error: "Self-test fake: no price data is served by the fake backend." });
    }
    return json(404, { error: `Self-test fake has no function ${name}` });
  }

  // ------------------------------------------------------------- dispatch

  /**
   * @param {{ method: string, url: string | URL, headers: Record<string, string>, body?: Buffer | null }} input
   * @returns {Promise<{ status: number, headers: Record<string, string>, body: string | Buffer }>}
   */
  async function handle(input) {
    const req = {
      method: input.method.toUpperCase(),
      url: new URL(input.url),
      headers: Object.fromEntries(
        Object.entries(input.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value]),
      ),
      body: input.body ?? null,
    };
    const cors = {
      "access-control-allow-origin": req.headers["origin"] ?? "*",
      "access-control-allow-headers": "*",
      "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS",
      "access-control-expose-headers": "content-range, x-total-count, content-type",
      "access-control-allow-credentials": "true",
    };
    if (req.method === "OPTIONS") return { status: 204, headers: cors, body: "" };

    const who = caller(req.headers);
    const isJson = (req.headers["content-type"] ?? "").includes("json");
    let body = null;
    if (isJson && req.body?.length) {
      try {
        body = JSON.parse(req.body.toString("utf8"));
      } catch {
        body = null;
      }
    }

    let response;
    const path = req.url.pathname;
    if (path.startsWith("/auth/v1/")) response = handleAuth(req, who, body);
    else if (path.startsWith("/rest/v1/")) response = handleRest(req, who, body);
    else if (path.startsWith("/storage/v1/")) response = await handleStorage(req, who, req.body);
    else if (path.startsWith("/functions/v1/")) response = handleFunctions(req, who, body);
    else response = json(404, { message: "Self-test fake: unknown route" });

    log.push({ method: req.method, path, status: response.status, role: who.role });
    return { ...response, headers: { ...cors, ...response.headers } };
  }

  /** A `fetch` for supabase-js in Node that answers from this fake. */
  async function fakeFetch(input, init) {
    const request = new Request(input, init);
    const hasBody = !["GET", "HEAD"].includes(request.method);
    const result = await handle({
      method: request.method,
      url: request.url,
      headers: Object.fromEntries(request.headers.entries()),
      body: hasBody ? Buffer.from(await request.arrayBuffer()) : null,
    });
    const nullBody = result.status === 204 || result.status === 304 || request.method === "HEAD";
    return new Response(nullBody ? null : result.body, {
      status: result.status,
      headers: result.headers,
    });
  }

  /** Answer every request to the fake's origin from inside a Playwright context. */
  async function installOn(context) {
    await context.route(
      (candidate) => candidate.origin === origin,
      async (route) => {
        const request = route.request();
        const result = await handle({
          method: request.method(),
          url: request.url(),
          headers: await request.allHeaders(),
          body: request.postDataBuffer(),
        });
        await route.fulfill({
          status: result.status,
          headers: result.headers,
          body: result.body,
        });
      },
    );
  }

  return {
    origin,
    handle,
    fetch: fakeFetch,
    installOn,
    log,
    /** Keys the fake accepts, for a self-test that has no real ones. */
    keys: {
      anon: anonKey ?? fakeJwt({ role: "anon", ref: "self-test", iss: "supabase" }),
      serviceRole:
        serviceRoleKey ?? fakeJwt({ role: "service_role", ref: "self-test", iss: "supabase" }),
    },
    /** Counts for the self-test's own leftover check. */
    inventory: () => ({
      users: users.size,
      objects: objects.size,
      rows: Object.fromEntries([...tables].map(([name, list]) => [name, list.length])),
    }),
  };
}
