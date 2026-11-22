/**
 * Exact-origin CORS for the browser-facing Edge Functions (R-76).
 *
 * `coach`, `chart-vision`, `market-data` and `broker` used to answer every origin with
 * `Access-Control-Allow-Origin: *`. JWT verification stayed on (CORS is not
 * authentication), but a wildcard lets any web page that holds or obtains a token read
 * the response. This replaces it with one contract, the same one `strategy-interpret`
 * uses (`corsFor`):
 *
 *   - Origin in ALLOWED_ORIGINS  -> that exact origin is echoed, never "*".
 *   - Origin not in the list, or the list is missing/empty -> 403, no allow-origin
 *     header, and the function does no work (fail closed for browsers).
 *   - No Origin header (server-to-server, curl, the queue) -> handled as before, with
 *     no CORS headers: CORS is a browser mechanism and does not apply.
 *   - `Vary: Origin` on every response, without discarding any Vary fields set by a
 *     handler, so caches distinguish the origin as well as the other request fields.
 *
 * ALLOWED_ORIGINS is a comma-separated list of exact origins (scheme://host[:port], no
 * path, no trailing slash). "*" and anything that is not an exact origin are ignored,
 * so a misconfiguration narrows access instead of widening it.
 *
 * `integrations` keeps its own INTEGRATIONS_ALLOWED_ORIGINS contract and `connector`
 * keeps sending no CORS headers at all (no browser caller); neither uses this file.
 *
 * Lives in `_shared/` (Supabase's convention: folders starting with "_" are not
 * deployed as functions; the CLI bundles this file into each function that imports it).
 */

export const ALLOWED_REQUEST_HEADERS = "authorization, x-client-info, apikey, content-type";

const EXACT_ORIGIN = /^https?:\\/\\/[A-Za-z0-9.-]+(:\\d{1,5})?$/;

/** The configured allowlist: exact origins only; "*" and malformed entries dropped. */
export function parseAllowedOrigins(raw: string | undefined | null): string[] {
  return (raw ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => EXACT_ORIGIN.test(o));
}

export interface CorsDecision {
  /** false only for a browser origin that is not allowlisted. */
  allowed: boolean;
  headers: Record<string, string>;
}

export function corsDecision(
  origin: string | null,
  allowlist: readonly string[],
  methods: string,
): CorsDecision {
  const base: Record<string, string> = { Vary: "Origin" };
  if (origin === null) return { allowed: true, headers: base };
  if (!allowlist.includes(origin)) return { allowed: false, headers: base };
  return {
    allowed: true,
    headers: {
      ...base,
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Headers": ALLOWED_REQUEST_HEADERS,
      "Access-Control-Allow-Methods": methods,
      "Access-Control-Max-Age": "86400",
    },
  };
}

export interface CorsOptions {
  /** e.g. "POST, OPTIONS". */
  methods: string;
  /** Read per request so a changed secret applies without a redeploy. */
  allowedOrigins: () => string | undefined;
}

/**
 * Wrap a handler: refuse a foreign browser origin before any work, answer preflights,
 * and put exactly the decided CORS headers on whatever the handler returns (any CORS
 * header the handler set itself is removed, so it cannot reintroduce a wildcard).
 */
export function withCors(
  handler: (request: Request) => Response | Promise<Response>,
  options: CorsOptions,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const decision = corsDecision(
      request.headers.get("origin"),
      parseAllowedOrigins(options.allowedOrigins()),
      options.methods,
    );
    if (!decision.allowed) {
      return new Response(
        JSON.stringify({ error: "This origin is not allowed to call this function." }),
        {
          status: 403,
          headers: { ...decision.headers, "Content-Type": "application/json" },
        },
      );
    }
    // A preflight never carries Authorization; it is answered here, before the handler.
    if (request.method === "OPTIONS")
      return new Response(null, { status: 204, headers: decision.headers });

    const response = await handler(request);
    const headers = new Headers(response.headers);
    for (const name of [...headers.keys()]) {
      if (name.toLowerCase().startsWith("access-control-")) headers.delete(name);
    }
    for (const [name, value] of Object.entries(decision.headers)) {
      if (name.toLowerCase() !== "vary") headers.set(name, value);
    }

    // Vary is a comma-separated cache-key list. Add Origin without throwing away
    // fields chosen by the handler, and do not duplicate it with different casing.
    const existingVary = headers.get("Vary");
    if (!existingVary) {
      headers.set("Vary", "Origin");
    } else if (
      existingVary.trim() !== "*" &&
      !existingVary.split(",").some((field) => field.trim().toLowerCase() === "origin")
    ) {
      headers.set("Vary", `${existingVary}, Origin`);
    }

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
}
