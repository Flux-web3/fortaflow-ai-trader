/**
 * The Edge Function entry point: HTTP in, HTTP out, and nothing else.
 *
 * Four responsibilities, and deliberately no fifth. It decides which action a request
 * is asking for, establishes who is asking, turns a thrown `IntegrationError` into a
 * status code and a sentence, and answers a preflight. It does not know what Binance
 * is, does not sign anything, does not map a fill, and does not decide when to retry a
 * job. Every one of those lives below the adapter seam where it can be tested without
 * an HTTP request.
 *
 * It is one of the three files allowed to touch `Deno` and `@supabase/supabase-js`,
 * and it uses that permission to do exactly one thing: assemble the ports and hand
 * them down. Everything it constructs — the transport, the repo, the keyring, the
 * clock — is passed as an argument from here on.
 */

import { createClient } from "npm:@supabase/supabase-js@2.112.3";

import type { Repo } from "./repo/port.ts";
import { supabaseRepo } from "./repo/db.ts";
import { fetchTransport, isConfigured, readConfig, type IntegrationsConfig } from "./config.ts";
import { retryingTransport } from "./core/http.ts";
import type { Transport } from "./core/adapter.ts";
import {
  badRequest,
  IntegrationError,
  isIntegrationError,
  redact,
  redactDeep,
} from "./core/errors.ts";
import { providers } from "./providers/index.ts";
import type { LimiterLike, LoggerLike } from "./sync/ports.ts";
import { systemClock } from "./sync/ports.ts";
import {
  connectAction,
  connectionsAction,
  connectorPairAction,
  connectorRevokeAction,
  disconnectAction,
  verifyAction,
} from "./actions/connections.ts";
import { oauthCallbackAction, oauthUrlAction } from "./actions/oauth.ts";
import {
  managedConnectAction,
  managedRevokeAction,
  type ManagedContext,
  type ManagedGatewayPort,
} from "./actions/managed.ts";
import {
  classifySchedulerCredential,
  reconcileAction,
  RUN_JOBS_SECRET_HEADER,
  runJobsAction,
  syncAction,
  syncStatusAction,
} from "./actions/sync.ts";

/* ------------------------------------------------------------------ */
/* CORS                                                                */
/* ------------------------------------------------------------------ */

/**
 * The headers a browser needs, for an origin we recognise.
 *
 * Never `*`. This function reads a trader's credentials and their entire trading
 * history, and it authenticates with a bearer token the browser holds — so a wildcard
 * origin combined with a token any page can replay is the difference between a
 * same-origin app and one that any site can read from. An unrecognised origin gets no
 * CORS headers at all, which the browser turns into a refusal, rather than a 403 that
 * confirms the endpoint exists.
 *
 * An empty allow-list means "no browser origin configured", which is the correct
 * default for a deployment whose only caller is the queue.
 */
function corsHeaders(origin: string | null, config: IntegrationsConfig): Record<string, string> {
  if (origin === null || !config.allowedOrigins.includes(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-headers": "authorization, x-client-info, apikey, content-type",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-max-age": "86400",
    vary: "origin",
  };
}

/** A JSON response with the CORS headers already on it. */
function json(body: unknown, status: number, cors: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "content-type": "application/json; charset=utf-8" },
  });
}

/* ------------------------------------------------------------------ */
/* Identity                                                            */
/* ------------------------------------------------------------------ */

export interface Caller {
  userId: string;
  /** The caller's own JWT, so a request-scoped client can carry their RLS. */
  token: string;
}

/**
 * Who is asking, verified.
 *
 * WHY THIS VERIFIES RATHER THAN DECODING
 * The tempting shortcut is to base64-decode the JWT payload and read `sub`, on the
 * grounds that the platform already verified the signature when `verify_jwt` is on.
 * That is true until someone deploys with `--no-verify-jwt` to debug something, at
 * which point the shortcut is an authentication bypass: any string with a `sub` in it
 * becomes any trader. `auth.getUser` costs one in-region round trip and does not have
 * that failure mode, and the id it returns is what `ScopedRepo` binds every query to.
 */
async function identify(request: Request, config: IntegrationsConfig): Promise<Caller> {
  const header = request.headers.get("authorization") ?? "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (token === "") {
    throw new IntegrationError("auth", "You need to be signed in to do this.", {
      retryable: false,
    });
  }

  // `Authorization`, capitalised, and the capital is the whole point.
  //
  // supabase-js seeds its own client with `Authorization: Bearer <anon key>` and then
  // merges `global.headers` over the top. JS object keys are case-sensitive, so a
  // lowercase `authorization` here did not replace that seed — both survived, and
  // `Headers` combines same-name entries into one comma-joined value. GoTrue then saw
  // `authorization: Bearer <jwt>, Bearer <jwt>`, which fails its Bearer-token parse
  // before any token is examined:
  //
  //   Bearer <garbage>                   -> 403 bad_jwt        (header read, token rejected)
  //   Bearer <garbage>, Bearer <garbage> -> 401 no_authorization
  //
  // A valid, unexpired JWT therefore failed exactly like a forged one, and every caller
  // was told their sign-in had expired while they were plainly signed in. `broker` never
  // had the bug because it passes no `global.headers` at all.
  const client = createClient(config.supabaseUrl, config.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });

  const { data, error } = await client.auth.getUser(token);
  if (error || !data.user) {
    throw new IntegrationError("auth", "That sign-in has expired. Sign in again.", {
      retryable: false,
    });
  }
  return { userId: data.user.id, token };
}

/* ------------------------------------------------------------------ */
/* The unattended scheduler's identity                                 */
/* ------------------------------------------------------------------ */

/**
 * The actions an unattended scheduler may invoke.
 *
 * A set rather than a flag on each route, so that the answer to "what can run without a
 * signed-in trader?" is one line a reviewer reads, and so that adding a route to `ROUTES`
 * cannot accidentally grant it. Every other action resolves a trader's own connections,
 * credentials or accounts and has nothing to do on nobody's behalf.
 */
const UNATTENDED_ACTIONS = new Set(["run-jobs"]);

/**
 * The identity of a verified scheduler.
 *
 * It owns no trader and the empty id is deliberate. The only handler that accepts this
 * credential reads `unattended` and never `caller.userId` — see `runJobsAction`, which
 * re-scopes per job row — and if some future handler did reach for it, the empty string
 * resolves to no rows rather than to somebody else's. Failing closed beats a placeholder
 * uuid that looks like a real trader in a log line.
 */
const UNATTENDED_CALLER: Caller = { userId: "", token: "" };

/**
 * The scheduler's shared secret, or `null` when this deployment has none.
 *
 * Read here because `index.ts` is one of the three files permitted to touch the runtime
 * global — see `tests/architecture/testability.test.ts` — and read at the point of use
 * rather than into `IntegrationsConfig`, so that it never travels on an object handed to
 * adapters, providers or a response builder. The value is returned into one `const` in
 * `identifyCaller`, compared, and dropped.
 *
 * Deliberately not `requireEnv`-shaped: absent is a valid state, meaning "no scheduler
 * configured". `classifySchedulerCredential` turns absent into a rejection rather than into
 * an open door, and the operator is told by name in the log line at the call site.
 */
const runJobsSecret = (): string | null => Deno.env.get("RUN_JOBS_SECRET") ?? null;

/**
 * Who is asking: a signed-in trader, or the scheduler.
 *
 * WHY THE SECRET IS CHECKED BEFORE `identify()` AND NOT INSIDE IT
 * `identify()` demands a user JWT and 401s anything else, which is precisely why an
 * unattended caller could not previously exist at all: a scheduled invocation has no end
 * user, so it got 401 and the browser poll became the only thing advancing the queue. The
 * scheduler credential therefore has to be able to answer the identity question outright,
 * not merely add to an answer `identify()` has already refused to give.
 *
 * THE FOUR CASES, ALL OF THEM DECIDED HERE
 * A verified secret on an action that accepts it is the scheduler. A verified secret on any
 * other action is refused, so the credential cannot be reused as a general-purpose
 * service-role bypass. A rejected secret is refused outright and never falls through to the
 * user path — that fallback is the vulnerability this shape exists to make unrepresentable.
 * No secret at all goes to `identify()`, which is what keeps the browser poll working
 * unchanged, and which rejects a request carrying no credential either.
 */
async function identifyCaller(
  request: Request,
  config: IntegrationsConfig,
  action: string,
  log: LoggerLike,
): Promise<{ caller: Caller; unattended: boolean }> {
  const secret = runJobsSecret();
  const verdict = await classifySchedulerCredential(
    request.headers.get(RUN_JOBS_SECRET_HEADER),
    secret,
  );

  if (verdict === "absent") {
    return { caller: await identify(request, config), unattended: false };
  }

  if (verdict === "rejected") {
    // Names the variable, never a value — the same trade-off `requireEnv` makes in
    // `broker/shared.ts`. Logged rather than returned so that an unconfigured deployment is
    // diagnosable while the reply stays identical to the one a wrong secret gets, which is
    // what stops the response being an oracle for whether the secret is set.
    if (secret === null) {
      log.error("a request presented a scheduler credential but RUN_JOBS_SECRET is unset", {
        action,
      });
    }
    throw new IntegrationError("auth", "That credential was rejected.", { retryable: false });
  }

  if (!UNATTENDED_ACTIONS.has(action)) {
    throw new IntegrationError(
      "auth",
      `"${action}" needs a signed-in user. The scheduler credential is only accepted by: ` +
        `${[...UNATTENDED_ACTIONS].sort().join(", ")}.`,
      { retryable: false },
    );
  }

  return { caller: UNATTENDED_CALLER, unattended: true };
}

/* ------------------------------------------------------------------ */
/* Error shaping                                                       */
/* ------------------------------------------------------------------ */

/**
 * Which status an `ErrorKind` is worth to a browser.
 *
 * `permission` is 403 and `auth` is 401 because the app does different things with
 * them: one asks the trader to sign in again, the other tells them their exchange key
 * lacks a read permission. `rateLimit` is 429 with the wait, so the client can show
 * "picking up again shortly" instead of an error. Everything transient is 503, which
 * is the honest answer to "the provider is down" and the one a retrying client already
 * understands.
 */
const STATUS: Record<string, number> = {
  auth: 401,
  permission: 403,
  notSupported: 400,
  badRequest: 400,
  dataIntegrity: 422,
  rateLimit: 429,
  timeout: 504,
  network: 503,
  providerDown: 503,
  unknown: 500,
};

/**
 * A thrown value as the response the trader's browser gets.
 *
 * Two properties matter. The message is the one the error was constructed with, which
 * `core/errors.ts` wrote as a sentence for a person rather than a code for a log — and
 * it is redacted on the way out regardless, because an adapter that put a provider's
 * echo of a request into a message must not be the reason a key appears in a browser's
 * network tab. And an error that is *not* an `IntegrationError` is never shown: an
 * unexpected `TypeError` is our bug, its message describes our internals, and the
 * trader gets a sentence saying so while the detail goes to the log.
 */
function errorResponse(
  error: unknown,
  cors: Record<string, string>,
  log: (message: string, fields?: unknown) => void,
): Response {
  if (isIntegrationError(error)) {
    const status = STATUS[error.kind] ?? 500;
    log("integration error", {
      kind: error.kind,
      status,
      providerId: error.providerId,
      providerCode: error.providerCode,
      retryable: error.retryable,
    });
    return json(
      {
        error: {
          kind: error.kind,
          message: redact(error.message),
          retryable: error.retryable,
          ...(error.retryAfterMs === undefined ? {} : { retryAfterMs: error.retryAfterMs }),
        },
      },
      status,
      error.retryAfterMs === undefined
        ? cors
        : { ...cors, "retry-after": String(Math.ceil(error.retryAfterMs / 1000)) },
    );
  }

  log("unhandled error in integrations function", {
    detail: redact(error instanceof Error ? error.message : String(error)),
    stack: error instanceof Error ? error.stack : undefined,
  });
  return json(
    {
      error: {
        kind: "unknown",
        message: "Something went wrong at our end. Nothing was changed, and this has been logged.",
        retryable: true,
      },
    },
    500,
    cors,
  );
}

/* ------------------------------------------------------------------ */
/* Routing                                                            */
/* ------------------------------------------------------------------ */

/**
 * What a handler is given: the caller, the config, the ports, and the parsed body.
 *
 * A handler receives `transport` as a factory rather than as a value because the
 * limiter is per provider — one budget per exchange, not one per function — and the
 * handler is the first place that knows which provider a request is about.
 */
export interface RouteContext {
  request: Request;
  caller: Caller;
  config: IntegrationsConfig;
  repo: Repo;
  body: Record<string, unknown>;
  log: LoggerLike;
  /**
   * True when this request authenticated as the unattended scheduler rather than as a
   * signed-in trader. Only the actions in `UNATTENDED_ACTIONS` can ever see it set, and
   * `run-jobs` is the only handler that reads it — see `RunJobsContext`.
   */
  unattended?: boolean;
  /** A transport with this deployment's timeout, retry policy and the given limiter. */
  transportFor(options: { providerId: string; limiter?: LimiterLike }): Transport;
}

export type Handler = (context: RouteContext) => Promise<unknown>;

/**
 * The actions this function answers, by name.
 *
 * A flat table rather than a `switch`, so that the sync engine registers `sync` and
 * `worker` by adding an entry here and does not have to touch CORS, identity or error
 * shaping to do it. A handler returns a value and throws an `IntegrationError`; it
 * never builds a `Response`, which is what keeps the error contract in one place.
 */
/**
 * FFB-134: the managed-gateway actions talk to migration 0025's `security definer`
 * functions with the CALLER'S OWN JWT, so `auth.uid()` (never the request body) decides
 * whose connection is created or revoked. No service-role client is involved.
 */
function managedContext(ctx: RouteContext): ManagedContext {
  const db = createClient(ctx.config.supabaseUrl, ctx.config.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${ctx.caller.token}` } },
  });
  const call = async <T>(fn: string, args: Record<string, unknown>): Promise<T> => {
    const { data, error } = await db.rpc(fn, args);
    if (error) {
      throw new IntegrationError(
        error.message.includes("limit reached") ? "badRequest" : "unknown",
        error.message.includes("limit reached")
          ? "You have reached the free plan's limit of managed MetaTrader connections."
          : "The managed connection could not be saved.",
        { retryable: false },
      );
    }
    return data as T;
  };
  const port: ManagedGatewayPort = {
    create: (i) =>
      call<string>("mt_gateway_create", {
        p_server: i.server,
        p_login: i.login,
        p_consent_version: i.consentVersion,
        p_label: i.label,
      }),
    storeCredential: (id, s) =>
      call<void>("mt_gateway_store_credential", {
        p_connection_id: id,
        p_ciphertext: s.ciphertext,
        p_iv: s.iv,
        p_key_version: s.keyVersion,
      }),
    revoke: (id) => call<boolean>("mt_gateway_revoke", { p_connection_id: id }),
    remove: (id) => call<boolean>("mt_gateway_delete", { p_connection_id: id }),
  };
  return { caller: ctx.caller, body: ctx.body, config: ctx.config, log: ctx.log, port };
}

export const ROUTES: Record<string, Handler> = {
  /**
   * Everything the connect screen needs to render itself, for every provider.
   *
   * The `authFields` in here are what generates the form, which is the frontend's half
   * of the no-provider-conditionals rule: a seventh provider gets a working form
   * without a component being touched.
   */
  providers: () => Promise.resolve({ providers: providers.publicDescriptors(isConfigured) }),

  /**
   * Hand over a credential: check it against the provider, then store it sealed.
   *
   * The check runs before the first write and the whole thing rolls back if any of the
   * three writes fails, so the state this cannot leave behind is a connection that reads
   * as connected with no working credential behind it.
   */
  connect: connectAction,

  /**
   * Every connection this trader has, with accounts, balances and open positions.
   *
   * Reaches no provider and decrypts nothing — it renders what is already stored, in five
   * queries however many connections there are.
   */
  connections: connectionsAction,

  /**
   * Check a credential and report what it can see.
   *
   * Answers for a stored connection given `{connectionId}`, and for a credential that has
   * not been stored yet given `{provider, credentials}`. The second form is what the
   * connect wizard uses to tell a trader they mistyped a secret before a row exists, and
   * to refuse a key carrying withdrawal rights before it has ever been written down.
   */
  verify: verifyAction,

  /**
   * Remove a connection. `purge` decides whether the history goes with it.
   *
   * Without `purge`, the credential is deleted and the trades stay — revoking a key and
   * erasing a journal are not the same request, so the safe reading is the default and the
   * destructive one has to be asked for.
   */
  disconnect: disconnectAction,

  /**
   * Mint a one-time pairing code so the trader can attach a Windows connector.
   *
   * The response body is the only place the plaintext code exists — the table stores its
   * SHA-256 and nothing else, and there is no action that reads a code back. Minting again
   * expires the previous unclaimed code, so what is on screen is the only code that works.
   */
  "connector-pair": connectorPairAction,

  /**
   * Retire one paired machine without disconnecting the account.
   *
   * Sets `revoked_at`, which is what `connector/auth.ts` refuses on, so the device's token
   * stops authenticating on its next request. Idempotent: a trader clicking twice on a
   * machine they have already removed gets the state they asked for, not an error.
   */
  "connector-revoke": connectorRevokeAction,

  /**
   * FFB-134: connect a MetaTrader 5 account to the FortaFlow-managed gateway with the
   * INVESTOR password. Seals it to the gateway's public key (this function cannot open it)
   * and queues validation. Nothing is installed or run on the customer's machine.
   */
  "managed-connect": (ctx) => managedConnectAction(managedContext(ctx)),

  /**
   * FFB-134: revoke a managed connection (credential deleted, jobs cancelled, worker
   * stopped), or with `purge` also delete its synced broker history. Idempotent.
   */
  "managed-revoke": (ctx) => managedRevokeAction(managedContext(ctx)),

  /**
   * Queue a sync for a connection, or for one account under it.
   *
   * Returns as soon as the rows are written and does not wait for the import. A first
   * backfill reads years of history across several paginated endpoints and would outlive
   * any request timeout; the trader watches `sync-status` instead, which is why the
   * frozen response is a job id rather than a result.
   */
  sync: syncAction,

  /**
   * The state of a trader's sync jobs.
   *
   * Polled every few seconds while a spinner is up, so it is deliberately the cheapest
   * action here: one indexed read, no provider call, no credential.
   */
  "sync-status": syncStatusAction,

  /**
   * Drain the queue: claim what is runnable, run it until the budget is spent, report
   * what is left.
   *
   * The only action that reaches across traders, and it does so through a lease rather
   * than a read-then-update, so two callers cannot take the same job. Every read of a
   * trader's data inside it is re-scoped to the `user_id` on the job row — see
   * `contextForUser` in `actions/sync.ts`, which is where that boundary is enforced.
   */
  "run-jobs": runJobsAction,

  /**
   * Compare what we stored against what the provider reports today.
   *
   * Separate from `sync` because it answers a different question. A sync that succeeded
   * still leaves the possibility that a page was silently short or a fill arrived after
   * the cursor moved past it, and no amount of green job rows detects that — only asking
   * the provider again and counting does.
   */
  reconcile: reconcileAction,

  /**
   * The two redirect actions, which currently refuse.
   *
   * Registered rather than omitted on purpose. Without an entry here the router answers
   * `"oauth-url" is not something this function does`, which reads as a broken
   * deployment; the handlers say instead that this provider is connected with an API key
   * and the form is the way in. See `actions/oauth.ts` for what building the real flow
   * requires — no registered provider declares `oauth2`, so none of it is guessed.
   */
  "oauth-url": oauthUrlAction,
  "oauth-callback": oauthCallbackAction,
};

/* ------------------------------------------------------------------ */
/* Wiring                                                              */
/* ------------------------------------------------------------------ */

/*
 * The body validators used to live here as private functions. They moved to
 * `actions/validate.ts` when the handlers moved out of this file, because two copies of
 * "what counts as a valid connectionId" is how the message a trader reads starts
 * depending on which action they happened to call.
 */

/**
 * Every environment variable name some registered provider declares as its own.
 *
 * The bridge between the registry and `readConfig`, which deliberately does not import
 * the registry — see `readServerSecrets` in `config.ts` for why. Deduplicated because
 * two providers may legitimately share a server secret, and `readConfig` would
 * otherwise read the same variable twice.
 */
function declaredServerSecrets(): string[] {
  const names = new Set<string>();
  for (const descriptor of providers.descriptors()) {
    for (const name of descriptor.auth.serverSecrets) names.add(name);
  }
  return [...names];
}

/**
 * A JSON body, or an empty object for a GET. Malformed JSON is a `badRequest`.
 */
async function readBody(request: Request): Promise<Record<string, unknown>> {
  if (request.method === "GET" || request.method === "HEAD") return {};
  const text = await request.text();
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw badRequest("The request body was not valid JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw badRequest("The request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Which action a request is asking for.
 *
 * Read from the last path segment, falling back to an `action` field in the body, so
 * that both `POST /integrations/verify` and `POST /integrations` with
 * `{"action":"verify"}` work. The second form is what `supabase.functions.invoke()`
 * produces without extra configuration, and requiring the first would mean every call
 * site in the app spelling out a URL.
 */
function readAction(request: Request, body: Record<string, unknown>): string {
  const segments = new URL(request.url).pathname.split("/").filter((part) => part !== "");
  const last = segments.at(-1);
  if (last !== undefined && last !== "integrations" && ROUTES[last] !== undefined) return last;
  const fromBody = body["action"];
  if (typeof fromBody === "string" && fromBody.trim() !== "") return fromBody.trim();
  return last ?? "";
}

/* ------------------------------------------------------------------ */
/* Logging                                                             */
/* ------------------------------------------------------------------ */

/**
 * A structured logger over `console`, with every field redacted on the way out.
 *
 * `redactDeep` runs here rather than at each call site because a rule that depends on
 * six adapters remembering it is a rule that holds until the first time somebody logs
 * a response body to debug a mapping. Redacting centrally means the worst case is an
 * over-redacted log line instead of a key in a log aggregator that retains for a year.
 */
function requestLogger(fields: Record<string, unknown>): LoggerLike {
  const emit = (level: string, message: string, extra?: unknown): void => {
    const line = JSON.stringify({
      level,
      message,
      ...fields,
      ...(extra === undefined ? {} : { fields: redactDeep(extra) }),
    });
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  };
  return {
    debug: (message, extra) => emit("debug", message, extra),
    info: (message, extra) => emit("info", message, extra),
    warn: (message, extra) => emit("warn", message, extra),
    error: (message, extra) => emit("error", message, extra),
  };
}

/* ------------------------------------------------------------------ */
/* The handler                                                         */
/* ------------------------------------------------------------------ */

/**
 * One request, start to finish.
 *
 * Exported separately from `Deno.serve` so that the routing, the identity check and the
 * error shaping can be exercised by a test that constructs a `Request` — the only part
 * of this file that is worth testing, and the part that would otherwise be reachable
 * only by deploying.
 */
export async function handleRequest(request: Request): Promise<Response> {
  let cors: Record<string, string> = {};
  const log = requestLogger({ requestId: crypto.randomUUID() });

  try {
    const config = readConfig(declaredServerSecrets());
    cors = corsHeaders(request.headers.get("origin"), config);

    // Answered before authentication, because a preflight never carries the
    // Authorization header: rejecting it as unauthenticated fails every browser call.
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

    const body = await readBody(request);
    const action = readAction(request, body);
    const handler = ROUTES[action];
    if (handler === undefined) {
      throw badRequest(
        `"${action}" is not something this function does. It answers: ${Object.keys(ROUTES).sort().join(", ")}.`,
      );
    }

    const { caller, unattended } = await identifyCaller(request, config, action, log);
    const repo = supabaseRepo(
      createClient(config.supabaseUrl, config.serviceRoleKey, {
        auth: { persistSession: false, autoRefreshToken: false },
      }),
    );

    const result = await handler({
      request,
      caller,
      config,
      repo,
      body,
      log,
      unattended,
      transportFor: ({ providerId, limiter }) =>
        retryingTransport(fetchTransport(), {
          clock: systemClock,
          limiter,
          log,
          providerId,
          timeoutMs: config.timeoutMs,
          maxAttempts: config.maxAttempts,
        }),
    });

    return json(result, 200, cors);
  } catch (error) {
    return errorResponse(error, cors, (message, fields) => log.error(message, fields));
  }
}

Deno.serve(handleRequest);
