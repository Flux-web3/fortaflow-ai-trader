/**
 * The HTTP doubles. Two of them, at two different layers, because there are two
 * different things worth testing and one double cannot do both honestly.
 *
 * `fakeTransport()` stands in for the injected `fetchJson`-style transport that
 * adapters receive. At that layer a response is already parsed and a failure is
 * already an `IntegrationError`, so this double scripts parsed bodies and thrown
 * errors. Use it to test an adapter: does it sign the request correctly, does it
 * page until `done`, does it map the payload into the normalised shape.
 *
 * `fakeFetch()` stands in for the global `fetch` that the *real* transport is
 * built over. At that layer a response is a status, a header bag and a string
 * that may not be JSON at all. Use it to test the transport and the retry
 * ladder: does a 429 with a `Retry-After` of 2 wait two seconds, does a truncated
 * body become a `dataIntegrity` error rather than a crash, does an aborted
 * request become `timeout`.
 *
 * WHY AN UNSCRIPTED REQUEST IS A LOUD FAILURE
 * Both doubles throw when they are asked for a response nobody queued, and the
 * message names the method, the URL and everything that *was* queued. The
 * alternative — returning an empty body — moves the failure ten lines into the
 * adapter, where it reads as a mapping bug. Half of the value of a fake is the
 * quality of its complaint.
 */

/* ------------------------------------------------------------------ */
/* The shapes                                                          */
/* ------------------------------------------------------------------ */

/**
 * An outgoing request as the transport layer describes it.
 *
 * Deliberately a superset of what any one adapter needs, and deliberately
 * structural: nothing here imports the architect's `core/http.ts`, so this file
 * compiles before that file exists and keeps compiling if it grows. `form` is
 * separate from `body` because several exchange signing schemes sign the
 * urlencoded form exactly as sent, and a double that re-encoded it could not
 * catch a signature computed over a differently ordered string.
 */
export interface HttpRequest {
  method?: string;
  url: string;
  query?: Record<string, string | number | boolean | undefined>;
  headers?: Record<string, string>;
  body?: unknown;
  form?: Record<string, string>;
  timeoutMs?: number;
}

export interface HttpResponse<T = unknown> {
  status: number;
  /** Lower-cased header names, because providers are inconsistent about case. */
  headers: Record<string, string>;
  body: T;
}

/* ------------------------------------------------------------------ */
/* Recording                                                           */
/* ------------------------------------------------------------------ */

/** A request the double received, with the accessors an assertion wants. */
export class RecordedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly form: Record<string, string> | undefined;
  readonly timeoutMs: number | undefined;
  readonly request: HttpRequest;

  constructor(request: HttpRequest) {
    this.request = request;
    this.method = (request.method ?? "GET").toUpperCase();
    this.url = request.url;
    this.headers = lowerKeys(request.headers ?? {});
    this.body = request.body;
    this.form = request.form;
    this.timeoutMs = request.timeoutMs;
  }

  /** A header value, matched without regard to case. Undefined when absent. */
  header(name: string): string | undefined {
    return this.headers[name.toLowerCase()];
  }

  /**
   * The full URL including the `query` object, so an assertion does not have to
   * know whether the adapter put a parameter in the string or in the bag.
   */
  fullUrl(): string {
    const entries = Object.entries(this.request.query ?? {}).filter(
      (entry): entry is [string, string | number | boolean] => entry[1] !== undefined,
    );
    if (!entries.length) return this.url;
    const separator = this.url.includes("?") ? "&" : "?";
    const search = entries.map(([key, value]) => `${key}=${String(value)}`).join("&");
    return `${this.url}${separator}${search}`;
  }

  /** A query parameter, looked up in the `query` bag first and then in the URL. */
  queryValue(name: string): string | undefined {
    const fromBag = (this.request.query ?? {})[name];
    if (fromBag !== undefined) return String(fromBag);
    const questionMark = this.url.indexOf("?");
    if (questionMark < 0) return undefined;
    const found = new URLSearchParams(this.url.slice(questionMark + 1)).get(name);
    return found === null ? undefined : found;
  }

  /** The path component of the URL, which is usually the interesting half. */
  path(): string {
    try {
      return new URL(this.url).pathname;
    } catch {
      return this.url;
    }
  }

  /** The JSON body, typed by the caller's assertion rather than guessed. */
  jsonBody<T = Record<string, unknown>>(): T {
    return this.body as T;
  }
}

const lowerKeys = (headers: Record<string, string>): Record<string, string> => {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) out[key.toLowerCase()] = value;
  return out;
};

/* ------------------------------------------------------------------ */
/* The adapter-level double                                            */
/* ------------------------------------------------------------------ */

/** What a scripted turn does: answer, or fail. */
type Outcome =
  { kind: "response"; response: HttpResponse<unknown> } | { kind: "throw"; error: unknown };

interface Route {
  match: RequestMatcher;
  outcome: Outcome;
  /**
   * How many requests this route answered.
   *
   * Read by `assertAllRoutesUsed`, which is the only reason to track it: a route that
   * never fired means the test is not exercising what it claims to. The usual cause is
   * shadowing — two `on()` calls whose matchers overlap, where the first always wins and
   * the second is silently inert. `requestsMatching()` cannot see that, because it counts
   * requests matching a matcher rather than requests this particular route answered.
   */
  used: number;
}

/**
 * How a route is selected. A string matches if the full URL contains it, which is
 * what a test almost always means; a RegExp is tested against `METHOD full-url`.
 */
export type RequestMatcher = string | RegExp | ((request: RecordedRequest) => boolean);

/**
 * Whether two matchers refer to the same route, for `routeUses`.
 *
 * A RegExp is compared by source and flags rather than by identity, because
 * `on(/order/, ...)` followed by `routeUses(/order/)` creates two distinct objects and a
 * test written that way should work. Functions are compared by identity, which is the
 * only thing available.
 */
const sameMatcher = (a: RequestMatcher, b: RequestMatcher): boolean => {
  if (a instanceof RegExp && b instanceof RegExp) {
    return a.source === b.source && a.flags === b.flags;
  }
  return a === b;
};

/** A matcher in a form that reads in an error message. */
const describeMatcher = (match: RequestMatcher): string => {
  if (typeof match === "string") return JSON.stringify(match);
  if (match instanceof RegExp) return String(match);
  return match.name ? `${match.name}()` : "a predicate function";
};

export interface FakeTransport {
  <T = unknown>(request: HttpRequest): Promise<HttpResponse<T>>;

  /** Queue a 200 carrying `body`. Consumed in call order. */
  reply(body: unknown, init?: { status?: number; headers?: Record<string, string> }): FakeTransport;
  /** Queue the same 200 `times` over, for a pagination loop that asks repeatedly. */
  replyTimes(times: number, body: unknown): FakeTransport;
  /** Queue a full response, headers and all. */
  replyWith(response: {
    status?: number;
    headers?: Record<string, string>;
    body?: unknown;
  }): FakeTransport;
  /** Queue a thrown failure — an `IntegrationError` the adapter is meant to surface. */
  replyError(error: unknown): FakeTransport;

  /**
   * Answer any matching request with this, as often as it is asked. Routes are
   * consulted before the queue, so a route can cover the noise (a server-time
   * call, an instrument list) while the queue scripts the interesting sequence.
   */
  on(
    match: RequestMatcher,
    response: { status?: number; headers?: Record<string, string>; body?: unknown },
  ): FakeTransport;
  /** Answer any matching request by throwing. */
  onError(match: RequestMatcher, error: unknown): FakeTransport;

  /** Every request received, oldest first. */
  readonly requests: RecordedRequest[];
  /** The most recent request, or undefined if none was made. */
  readonly lastRequest: RecordedRequest | undefined;
  /** How many requests were made. Shorthand for `requests.length`. */
  readonly callCount: number;
  /** The n-th request, throwing a useful message rather than yielding undefined. */
  requestAt(index: number): RecordedRequest;
  /** Requests whose full URL contains `needle`, for "did it ask for X at all". */
  requestsMatching(match: RequestMatcher): RecordedRequest[];
  /** Throw if anything is still queued — a pagination loop that stopped early. */
  assertDrained(): void;
  /**
   * How many requests the route registered with this matcher answered.
   *
   * Compares matchers by identity for a function and by source for a string or RegExp,
   * so pass the same value that was given to `on()`.
   */
  routeUses(match: RequestMatcher): number;
  /**
   * Throw if any registered route never answered anything.
   *
   * The route-side counterpart to `assertDrained`. An unused route is the quiet version
   * of a broken test: the call it was standing in for was never made, or a route
   * registered earlier with an overlapping matcher swallowed it. Either way the test is
   * asserting less than it looks like it is, and nothing else in the double notices.
   */
  assertAllRoutesUsed(): void;
  reset(): void;
}

export function fakeTransport(): FakeTransport {
  const queue: Outcome[] = [];
  const routes: Route[] = [];
  const requests: RecordedRequest[] = [];

  const call = async <T>(request: HttpRequest): Promise<HttpResponse<T>> => {
    const recorded = new RecordedRequest(request);
    requests.push(recorded);

    const route = routes.find((candidate) => matches(candidate.match, recorded));
    const outcome = route ? ((route.used += 1), route.outcome) : queue.shift();

    if (!outcome) {
      throw new Error(
        `fakeTransport received an unscripted request: ${recorded.method} ${recorded.fullUrl()}\n` +
          `Nothing is left in the queue and no route matches. ` +
          `${routes.length} route(s) registered; ${requests.length} request(s) so far.\n` +
          `Queue a response with transport.reply(...) or register transport.on(match, ...).`,
      );
    }
    if (outcome.kind === "throw") throw outcome.error;
    return outcome.response as HttpResponse<T>;
  };

  const api = call as FakeTransport;

  const normalise = (input: {
    status?: number;
    headers?: Record<string, string>;
    body?: unknown;
  }): HttpResponse<unknown> => ({
    status: input.status ?? 200,
    headers: lowerKeys(input.headers ?? {}),
    body: input.body,
  });

  Object.defineProperties(api, {
    requests: { get: () => requests },
    lastRequest: { get: () => requests[requests.length - 1] },
    callCount: { get: () => requests.length },
  });

  api.reply = (body, init = {}) => {
    const response: { status?: number; headers?: Record<string, string>; body?: unknown } = {
      body,
    };
    if (init.status !== undefined) response.status = init.status;
    if (init.headers !== undefined) response.headers = init.headers;
    queue.push({ kind: "response", response: normalise(response) });
    return api;
  };

  api.replyTimes = (times, body) => {
    for (let index = 0; index < times; index += 1) api.reply(body);
    return api;
  };

  api.replyWith = (response) => {
    queue.push({ kind: "response", response: normalise(response) });
    return api;
  };

  api.replyError = (error) => {
    queue.push({ kind: "throw", error });
    return api;
  };

  api.on = (match, response) => {
    routes.push({
      match,
      outcome: { kind: "response", response: normalise(response) },
      used: 0,
    });
    return api;
  };

  api.onError = (match, error) => {
    routes.push({ match, outcome: { kind: "throw", error }, used: 0 });
    return api;
  };

  api.requestAt = (index) => {
    const found = requests[index];
    if (!found) {
      throw new Error(
        `No request at index ${index}; only ${requests.length} were made. ` +
          `Requests: ${requests.map((entry) => `${entry.method} ${entry.fullUrl()}`).join(", ") || "none"}`,
      );
    }
    return found;
  };

  api.requestsMatching = (match) => requests.filter((entry) => matches(match, entry));

  api.assertDrained = () => {
    if (queue.length) {
      throw new Error(
        `${queue.length} scripted response(s) were never asked for. ` +
          `The code under test stopped before consuming them — usually a pagination ` +
          `loop that treated a full page as the last one.`,
      );
    }
  };

  api.routeUses = (match) =>
    routes
      .filter((route) => sameMatcher(route.match, match))
      .reduce((total, route) => total + route.used, 0);

  api.assertAllRoutesUsed = () => {
    const unused = routes.filter((route) => route.used === 0);
    if (unused.length) {
      throw new Error(
        `${unused.length} of ${routes.length} registered route(s) never answered a request: ` +
          `${unused.map((route) => describeMatcher(route.match)).join(", ")}.\n` +
          `Either the code under test never made that call — in which case the assertion ` +
          `the route was set up for is not being made — or an earlier route with an ` +
          `overlapping matcher shadowed it, because routes are consulted in registration ` +
          `order and the first match wins.`,
      );
    }
  };

  api.reset = () => {
    queue.length = 0;
    routes.length = 0;
    requests.length = 0;
  };

  return api;
}

function matches(match: RequestMatcher, request: RecordedRequest): boolean {
  if (typeof match === "function") return match(request);
  if (typeof match === "string") return request.fullUrl().includes(match);
  return match.test(`${request.method} ${request.fullUrl()}`);
}

/* ------------------------------------------------------------------ */
/* The fetch-level double                                             */
/* ------------------------------------------------------------------ */

type FetchOutcome =
  | { kind: "response"; status: number; headers: Record<string, string>; text: string }
  | { kind: "throw"; error: unknown };

/** A request as it reached the global-fetch boundary. */
export interface RecordedFetch {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: string | null;
}

export interface FakeFetch {
  (input: string | URL | Request, init?: RequestInit): Promise<Response>;

  /** A 200 whose body is `body` serialised as JSON. */
  reply(body: unknown, init?: { status?: number; headers?: Record<string, string> }): FakeFetch;
  /** A response whose body is exactly this text — the way to script *invalid* JSON. */
  replyText(text: string, init?: { status?: number; headers?: Record<string, string> }): FakeFetch;
  /**
   * A 200 with a zero-length body. Real providers do this on a successful DELETE
   * and, less helpfully, on some rate-limit rejections; `JSON.parse("")` throws,
   * so the transport has to have an answer for it.
   */
  replyEmpty(status?: number): FakeFetch;
  /**
   * A body that is valid JSON up to the point where it stops. This is what a
   * connection dropped mid-response actually looks like, and it must become a
   * `dataIntegrity` failure rather than an unhandled `SyntaxError`.
   */
  replyTruncated(body: unknown, keepFraction?: number): FakeFetch;
  /** A 429. `retryAfterSeconds` becomes a `Retry-After` header when given. */
  replyRateLimited(retryAfterSeconds?: number, body?: unknown): FakeFetch;
  /** A 5xx — the provider is down, and this is retryable. */
  replyServerError(status?: number, body?: unknown): FakeFetch;
  /** A refused connection or DNS failure: fetch rejects, it does not answer. */
  replyNetworkError(message?: string): FakeFetch;
  /**
   * An abort, which is what a `timeoutMs` that expired looks like from inside
   * fetch. Named `AbortError` because that is the name the platform uses and the
   * name the transport must recognise to classify the failure as `timeout`.
   */
  replyTimeout(): FakeFetch;

  readonly calls: RecordedFetch[];
  readonly lastCall: RecordedFetch | undefined;
  readonly callCount: number;
  assertDrained(): void;
  reset(): void;
}

export function fakeFetch(): FakeFetch {
  const queue: FetchOutcome[] = [];
  const calls: RecordedFetch[] = [];

  const call = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (
      init?.method ?? (input instanceof Request ? input.method : "GET")
    ).toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).forEach(
      (value, key) => {
        headers[key.toLowerCase()] = value;
      },
    );
    const body = typeof init?.body === "string" ? init.body : null;
    calls.push({ method, url, headers, body });

    const outcome = queue.shift();
    if (!outcome) {
      throw new Error(
        `fakeFetch received an unscripted request: ${method} ${url}\n` +
          `${calls.length} call(s) so far and nothing left in the queue.`,
      );
    }
    if (outcome.kind === "throw") throw outcome.error;
    return new Response(outcome.text, { status: outcome.status, headers: outcome.headers });
  };

  const api = call as FakeFetch;

  const push = (text: string, status = 200, headers: Record<string, string> = {}) => {
    queue.push({ kind: "response", status, headers, text });
    return api;
  };

  Object.defineProperties(api, {
    calls: { get: () => calls },
    lastCall: { get: () => calls[calls.length - 1] },
    callCount: { get: () => calls.length },
  });

  api.reply = (body, init = {}) =>
    push(JSON.stringify(body), init.status ?? 200, {
      "content-type": "application/json",
      ...(init.headers ?? {}),
    });

  api.replyText = (text, init = {}) => push(text, init.status ?? 200, init.headers ?? {});

  api.replyEmpty = (status = 200) => push("", status, { "content-type": "application/json" });

  api.replyTruncated = (body, keepFraction = 0.6) => {
    const full = JSON.stringify(body);
    const cut = Math.max(1, Math.floor(full.length * keepFraction));
    return push(full.slice(0, cut), 200, { "content-type": "application/json" });
  };

  api.replyRateLimited = (retryAfterSeconds, body = { code: -1003, msg: "Too many requests." }) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (retryAfterSeconds !== undefined) headers["retry-after"] = String(retryAfterSeconds);
    return push(JSON.stringify(body), 429, headers);
  };

  api.replyServerError = (status = 502, body = { message: "Bad gateway" }) =>
    push(JSON.stringify(body), status, { "content-type": "application/json" });

  api.replyNetworkError = (message = "Connection refused") => {
    queue.push({ kind: "throw", error: new TypeError(message) });
    return api;
  };

  api.replyTimeout = () => {
    const error = new Error("The operation was aborted.");
    error.name = "AbortError";
    queue.push({ kind: "throw", error });
    return api;
  };

  api.assertDrained = () => {
    if (queue.length) {
      throw new Error(`${queue.length} scripted fetch response(s) were never asked for.`);
    }
  };

  api.reset = () => {
    queue.length = 0;
    calls.length = 0;
  };

  return api;
}
