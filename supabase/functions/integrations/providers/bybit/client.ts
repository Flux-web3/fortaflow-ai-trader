/**
 * The one place a Bybit V5 request is made: signing, the envelope, and `retCode` →
 * `IntegrationError`.
 *
 * WHY THE ENVELOPE NEEDS ITS OWN UNWRAPPING
 * V5 answers HTTP 200 with a business failure inside the body. `{"retCode":10004,
 * "retMsg":"error sign!"}` arrives as a success as far as the transport is concerned,
 * so a caller that only checked `response.status` would hand a `result` of `undefined`
 * to a mapper and persist an empty page as a completed sync. Every read goes through
 * `request()` below, which is what makes that impossible rather than unlikely.
 *
 * ALL THREE HOSTS WERE PROBED, NOT ASSUMED
 * `GET /v5/market/time` returns `retCode 0` on `api.bybit.com`, `api-testnet.bybit.com`
 * and `api-demo.bybit.com`, which is how the `Environment` mapping below is known to
 * be three real hosts rather than two real ones and a plausible-looking third. Bybit
 * also publishes jurisdiction-specific hosts (`api.bybit.nl`, `api.bybit.tr`,
 * `api.bybit.eu`) and rejects requests from US and Mainland China IPs with a 403;
 * `AdapterContext.baseUrl` is the override for a trader in one of those regions, which
 * is why it is honoured ahead of this table.
 */

import type { AdapterContext } from "../../core/adapter.ts";
import { requireCredential } from "../../core/adapter.ts";
import type { Capability } from "../../core/capabilities.ts";
import type { Environment } from "../../core/types.ts";
import type { IntegrationError } from "../../core/errors.ts";
import {
  authError,
  badRequest,
  dataIntegrityError,
  permissionError,
  providerDown,
  rateLimited,
  unknownError,
} from "../../core/errors.ts";
import { errorFromResponse } from "../../core/http.ts";
import type { QueryValue } from "./sign.ts";
import { signGet } from "./sign.ts";

export const PROVIDER_ID = "bybit";

/** Probed, not assumed — see the file header. */
export const HOSTS: Record<Environment, string | null> = {
  live: "https://api.bybit.com",
  sandbox: "https://api-testnet.bybit.com",
  demo: "https://api-demo.bybit.com",
};

/**
 * The V5 response envelope. Every endpoint returns exactly this.
 *
 * `result` is typed by the caller. `retExtInfo` is preserved but never read: it is
 * documented as endpoint-specific extra detail and it belongs in the `raw` column with
 * the rest of the evidence rather than in a branch here.
 */
export interface BybitEnvelope<T> {
  retCode?: number;
  retMsg?: string;
  result?: T;
  retExtInfo?: unknown;
  /** Bybit's own clock in epoch milliseconds, on every response. */
  time?: number;
}

/** The `result` shape shared by every paginated V5 list endpoint. */
export interface BybitList<T> {
  category?: string;
  list?: T[];
  /**
   * The opaque continuation token. Bybit returns `""` — not an absent field — on the
   * final page of most endpoints, and on `instruments-info?category=spot` it omits the
   * field entirely because that endpoint is not paginated at all.
   */
  nextPageCursor?: string;
}

/**
 * `retCode` → the shared error taxonomy.
 *
 * Codes and messages are transcribed from `https://bybit-exchange.github.io/docs/v5/error`.
 * The mapping is what decides whether the sync engine retries, so each line below is a
 * claim about transience:
 *
 *   auth        a credential the trader has to fix. Retrying is pure waste and leaves
 *               the connection looking healthy while it fails forever.
 *   permission  the key is valid but was not granted this read. Also not retryable,
 *               and worth a different sentence because the remedy is different.
 *   rateLimit   we asked too fast. Retryable, and the limiter is penalised.
 *   providerDown Bybit's own fault. Retryable.
 *   badRequest  our fault. Not retryable, because the identical request will fail
 *               identically — this is the one that must surface as a bug and not as a
 *               connection that quietly stops producing rows.
 *
 * `10002` is mapped to `auth` rather than to something retryable on purpose. It means
 * our timestamp fell outside Bybit's window, which on an edge host means clock drift,
 * and the fix is the offset `verify()` measures — not another attempt with the same bad
 * clock.
 */
export function errorFromRetCode(
  retCode: number,
  retMsg: string,
  capability: Capability | undefined,
  retryAfterMs: number,
): IntegrationError {
  const options = { providerCode: String(retCode), providerId: PROVIDER_ID };
  switch (retCode) {
    case 10003: // "Invalid API key" — also raised when the key and the host disagree.
      return authError(
        "Bybit rejected this API key. Check it was copied in full, and that it was " +
          "created on the same Bybit environment this connection points at — a mainnet " +
          "key does not work on testnet or demo.",
        options,
      );
    case 10004: // "Error sign, please check your signature generation algorithm."
      return authError(
        "Bybit rejected the request signature. This usually means the API secret is " +
          "wrong or truncated.",
        options,
      );
    case 10002: // "The request time exceeds the time window range."
      return authError(
        "Bybit rejected the request because our clock disagrees with theirs. " +
          "Reconnecting re-measures the difference and usually fixes it.",
        options,
      );
    case 10007: // "User authentication failed."
      return authError(undefined, options);
    case -2015: // "(Spot) Your api key has expired"
    case 33004: // "(Derivatives) Your api key has expired"
      return authError(
        "This Bybit API key has expired. Bybit expires keys that go unused, so a new " +
          "read-only key is needed.",
        options,
      );
    case 10010: // "Unmatched IP" — the key is bound to an allow-list we are not on.
      return authError(
        "This Bybit key is restricted to specific IP addresses, and FortaFlow's " +
          "servers are not among them. Remove the IP restriction or add ours.",
        options,
      );
    case 10005: // "Permission denied, please check your API key permissions."
      // `permissionError` requires a capability. When the caller did not name one the
      // key is failing a read we cannot attribute, and `auth` is the honest kind: it is
      // still the trader's key to fix, and it is still not retryable.
      return capability
        ? permissionError(capability, undefined, options)
        : authError(
            "This Bybit key is missing a read permission the sync needs. Recreate it " +
              "with read access to the products you trade.",
            options,
          );
    case 10006: // "Too many visits. Exceeded the API Rate Limit." (per UID)
    case 10018: // "Exceeded the IP Rate Limit."
      return rateLimited(retryAfterMs, undefined, options);
    case 10016: // "Server error."
    case 10000: // "Server Timeout"
    case 10019: // trade service restarting; in-flight requests are unaffected
      return providerDown(undefined, options);
    case 10001: // "Request parameter error"
    case 10017: // "Route not found."
      return badRequest(`Bybit answered ${retCode}: ${retMsg}`, options);
    default:
      return unknownError(`Bybit answered ${retCode}: ${retMsg}`, options);
  }
}

/**
 * The rate-limit reset instant Bybit reports, as a wait in milliseconds.
 *
 * Bybit does not send `Retry-After`. It sends `X-Bapi-Limit-Reset-Timestamp`, an
 * absolute epoch-millisecond instant, and the docs note that outside a breach it simply
 * "reflects the current time" — so a non-positive difference means "no wait was asked
 * for" rather than "wait zero". The transport lower-cases header names, which is why
 * this reads the lower-case spelling.
 */
export function resetWaitMs(headers: Record<string, string>, now: number): number {
  const reset = Number(headers["x-bapi-limit-reset-timestamp"] ?? "");
  if (!Number.isFinite(reset)) return 0;
  const wait = reset - now;
  return wait > 0 ? wait : 0;
}

export interface BybitRequest {
  /** A V5 path beginning with a slash: `/v5/execution/list`. */
  path: string;
  query?: Record<string, QueryValue>;
  /** True for `/v5/market/*`, which take no key and must not be signed. */
  publicEndpoint?: boolean;
  /**
   * What this call costs against the declared budget.
   *
   * Bybit meters per endpoint per UID: 50/s on executions, orders, positions and
   * wallet balance, and 25/s on the transaction log. The descriptor declares the lower
   * of those as the whole provider's budget, so a transaction-log call costs 1 and the
   * 50/s endpoints could afford 2 — but they are charged 1 as well, because being
   * conservative costs a backfill fractions of a second and being wrong costs the
   * trader an IP ban measured in ten-minute increments.
   */
  cost?: number;
  /** Named so a `10005` can be reported as a permission failure for the right thing. */
  capability?: Capability;
}

/**
 * A read against a V5 endpoint, returning the unwrapped `result`.
 *
 * Read-only by construction: the method is hard-coded to GET and there is no parameter
 * that can change it. That is not decoration — it is the property `providers/` is
 * audited for, and it means no call site in this provider is even able to mutate the
 * trader's account.
 */
export class BybitClient {
  #timeOffsetMs = 0;

  constructor(private readonly context: AdapterContext) {}

  /** The correction from our clock to Bybit's, once `verify()` has measured it. */
  get timeOffsetMs(): number {
    return this.#timeOffsetMs;
  }

  set timeOffsetMs(value: number) {
    this.#timeOffsetMs = Number.isFinite(value) ? value : 0;
  }

  /**
   * The host this connection talks to.
   *
   * `baseUrl` wins over the environment table because a trader in a jurisdiction with
   * its own Bybit host has no other way to be served, and because pointing the adapter
   * at a recorded fixture server is the same mechanism.
   */
  get baseUrl(): string {
    const override = this.context.baseUrl;
    if (override) return override.replace(/\/+$/, "");
    const environment = this.context.environment ?? "live";
    const host = HOSTS[environment];
    if (!host) {
      // Unreachable while `Environment` has three members and all three are mapped.
      // Kept so that adding a fourth is a runtime failure naming the environment rather
      // than a request to `undefined/v5/...`.
      throw badRequest(`No Bybit host is known for the ${environment} environment.`, {
        providerId: PROVIDER_ID,
      });
    }
    return host;
  }

  async request<T>(spec: BybitRequest): Promise<T> {
    const { transport, clock, limiter, log } = this.context;
    await limiter.acquire(spec.cost ?? 1);

    const params = spec.query ?? {};
    let url = `${this.baseUrl}${spec.path}`;
    let headers: Record<string, string> = {};

    if (spec.publicEndpoint) {
      // `/v5/market/*` takes no key. Signing it would still work, but sending a
      // credential where none is needed widens the blast radius of a logging mistake
      // for nothing.
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) query.append(key, String(value));
      }
      const queryString = query.toString();
      if (queryString) url += `?${queryString}`;
    } else {
      const signed = await signGet(params, {
        apiKey: requireCredential(this.context, "apiKey"),
        apiSecret: requireCredential(this.context, "apiSecret"),
        clock,
        timeOffsetMs: this.#timeOffsetMs,
      });
      // The signed string travels inside `url`, never as `HttpRequest.query`: Bybit
      // hashes these exact bytes, so nothing downstream may re-encode them.
      if (signed.queryString) url += `?${signed.queryString}`;
      headers = signed.headers;
    }

    const response = await transport<BybitEnvelope<T>>({ method: "GET", url, headers });
    const now = clock.now();

    // A 403 is Bybit's answer both to an IP rate-limit breach and to a request from a
    // restricted region, and a 401 to missing auth headers. Those never carry a
    // `retCode`, so the HTTP layer has to be checked before the envelope.
    if (response.status < 200 || response.status >= 300) {
      throw errorFromResponse(response, now, { providerId: PROVIDER_ID });
    }

    const envelope = response.body;
    if (!envelope || typeof envelope !== "object") {
      throw dataIntegrityError(`Bybit's answer to ${spec.path} was not a JSON object.`, {
        providerId: PROVIDER_ID,
      });
    }

    const retCode = envelope.retCode;
    if (retCode !== 0) {
      const wait = resetWaitMs(response.headers, now);
      // Tell the limiter before throwing. The engine's retry ladder is a different
      // object and would otherwise re-issue against a budget it still believes is full.
      if (retCode === 10006 || retCode === 10018) limiter.penalise(wait);
      // Path and code only. `retMsg` is Bybit's own wording and carries no credential,
      // but the query string does carry the API key, so the URL is never logged.
      log.warn("bybit request rejected", {
        path: spec.path,
        retCode,
        jobId: this.context.jobId,
      });
      throw errorFromRetCode(retCode ?? -1, envelope.retMsg ?? "", spec.capability, wait);
    }

    const result = envelope.result;
    if (result === undefined || result === null) {
      // `retCode 0` with no `result` is not a shape Bybit documents. Failing here rather
      // than returning an empty page is the difference between a visible error and a
      // sync that records "0 rows, complete" over a window that had trades in it.
      throw dataIntegrityError(`Bybit answered ${spec.path} with no result payload.`, {
        providerId: PROVIDER_ID,
      });
    }
    return result;
  }
}
