/**
 * The read-only HTTP layer over OKX V5.
 *
 * WHY THIS FILE EXISTS RATHER THAN FETCH CALLS IN THE ADAPTER
 * Four things about OKX are unlike the other exchanges here, and each one is a reason to
 * have exactly one place that gets them right.
 *
 * THE SIGNED BYTES AND THE SENT BYTES MUST BE THE SAME BYTES. OKX signs
 * `timestamp + METHOD + requestPath` where `requestPath` *includes the query string*. So
 * `sign.ts` builds the path and the query together and this file appends the result to the
 * host verbatim — `HttpRequest.query` is never populated, because handing a parameter bag
 * to the transport would let it re-encode or reorder what was already hashed. That is a
 * `50113 Invalid Sign` that reproduces only for certain parameter values.
 *
 * ERRORS ARRIVE AS HTTP 200. OKX's documented error table lists `200` beside a large part
 * of its code range, rate limiting included: `50011` is a 200 with a body. Nothing here may
 * look at `response.body.data` without going through `unwrap()` from `errors.ts` first, or a
 * throttle becomes a successful empty read that advances the cursor over a gap in the
 * trader's history.
 *
 * THERE IS A THIRD CREDENTIAL. `OK-ACCESS-PASSPHRASE` is a secret in its own right, chosen
 * by the trader when the key was created and not derivable from the key or the secret. It is
 * read through `requireCredential`, handed to `sign.ts`, and never logged, never attached to
 * an error, and never interpolated into a URL or a message anywhere in this file.
 *
 * DEMO TRADING IS THE SAME HOST. It is selected by the `x-simulated-trading` header, not by
 * a separate domain — there is no `testnet.okx.com`. `sandbox` is refused outright rather
 * than quietly treated as live, because sending a credential to an environment the trader
 * did not choose is not a default anything should have.
 *
 * WHAT THIS FILE MAY NOT DO
 * It issues GET requests. There is no method parameter on any public method, no request body
 * anywhere, and every path comes from `ENDPOINTS` in `endpoints.ts` — which contains no
 * mutating verb and must never contain one. No order placement, no amendment, no
 * cancellation, no transfer, no withdrawal. `/asset/withdrawal-history` is the *record* of
 * withdrawals already made and is a GET; the endpoint that moves money is a POST and is
 * absent.
 */

import type { AdapterContext, HttpRequest, HttpResponse } from "../../core/adapter.ts";
import { environmentOf, requireCredential } from "../../core/adapter.ts";
import type { Capability } from "../../core/capabilities.ts";
import { IntegrationError, badRequest, fromHttpStatus, networkError } from "../../core/errors.ts";
import type { OkxEndpoint } from "./endpoints.ts";
import { ENDPOINTS, MAX_PAGE_LIMIT, OKX_BASE_URL } from "./endpoints.ts";
import { OKX_PROVIDER_ID, RATE_LIMIT_BACKOFF_MS, mapOkxError, unwrap } from "./errors.ts";
import type { QueryValue } from "./sign.ts";
import { canonicalQuery, publicHeaders, signRequest } from "./sign.ts";
import {
  API_KEY_CREDENTIAL,
  API_SECRET_CREDENTIAL,
  PASSPHRASE_CREDENTIAL,
} from "./descriptor.ts";
import type { OkxAccountConfig } from "./payloads.ts";
import type { OkxInstType, OkxInstrumentRow } from "./symbols.ts";
import type { OkxBalanceRow } from "./map/balances.ts";
import type { OkxPositionRow } from "./map/positions.ts";
import type { OkxOrderRow } from "./map/orders.ts";
import type { OkxFillRow } from "./map/fills.ts";
import type { OkxBillRow } from "./map/ledger.ts";
import type { OkxDepositRow, OkxWithdrawalRow } from "./map/transfers.ts";

/** One request's worth of parameters, before `sign.ts` canonicalises them. */
export type Params = Record<string, QueryValue>;

/**
 * How many pages one adapter call walks before handing a cursor back.
 *
 * A bound on one Edge Function invocation rather than on how much history is readable — the
 * engine resumes from the cursor. Ten pages of 100 is a thousand rows per call, which sits
 * inside both the wall clock and a 10-per-2-seconds budget with room to spare.
 */
export const MAX_PAGES_PER_CALL = 10;

/** Every request's ceiling. OKX has no documented server-side timeout to match. */
const REQUEST_TIMEOUT_MS = 20_000;

/** Clamped to OKX's documented maximum, and never zero or negative. */
export const pageLimit = (limit: number | undefined): number =>
  Math.min(Math.max(1, Math.trunc(limit ?? MAX_PAGE_LIMIT)), MAX_PAGE_LIMIT);

/** Unix milliseconds as the decimal string OKX's window parameters take. */
export const epochMs = (iso: string | undefined): string | undefined => {
  if (!iso) return undefined;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? String(parsed) : undefined;
};

/**
 * A GET-only V5 client bound to one context.
 *
 * Holds the resolved host, whether this connection is demo, and the clock offset measured by
 * `verify()`. Nothing else — no cached credential, no session, no token. Cheap to construct
 * per job and per test.
 */
export class OkxClient {
  readonly #baseUrl: string;
  /** Added to our clock to reach OKX's. Set once by `verify()`; see `sign.ts`. */
  #timeOffsetMs = 0;

  constructor(private readonly context: AdapterContext) {
    this.#baseUrl = (context.baseUrl ?? OKX_BASE_URL).replace(/\/+$/, "");
  }

  /** The resolved host, for a log line and for tests to assert on. */
  get baseUrl(): string {
    return this.#baseUrl;
  }

  /**
   * Correct every later signature by a measured offset.
   *
   * OKX rejects a timestamp more than 30 seconds from its own clock, and an edge host's
   * clock is not ours to trust. `verify()` measures the offset once against the public time
   * endpoint and sets it here, so a host running fast is corrected on one line rather than
   * failing every sync with what reads as a signing bug.
   */
  useTimeOffset(offsetMs: number): void {
    this.#timeOffsetMs = Number.isFinite(offsetMs) ? offsetMs : 0;
  }

  /**
   * Whether this connection is OKX's demo environment.
   *
   * Throws for `sandbox`. OKX has exactly two environments and `Environment` has three
   * members because MetaTrader needs a third; treating the one OKX does not have as live
   * would send a credential somewhere the trader did not choose. Thrown from here rather
   * than from the constructor because `AdapterFactory` is synchronous and must not fail —
   * `validateModule()` builds an adapter at boot to inspect it.
   */
  get simulated(): boolean {
    const environment = environmentOf(this.context);
    if (environment === "sandbox") {
      throw badRequest(
        "OKX has no sandbox. It offers live trading and demo trading, and demo runs on the " +
          "same host behind a header — so a connection must be created as live or as demo.",
        { providerId: OKX_PROVIDER_ID, retryable: false },
      );
    }
    return environment === "demo";
  }

  /* ---------------------------------------------------------------- */
  /* The request path                                                 */
  /* ---------------------------------------------------------------- */

  /**
   * One signed read: priced, signed, sent, and unwrapped.
   *
   * The limiter is charged *before* the request goes out, because a rejected request has
   * still spent OKX's budget. The weight is the endpoint's own cost from `endpoints.ts`,
   * where each path is priced relative to the tightest one a backfill leans on — OKX meters
   * per endpoint rather than account-wide, and a single flat cost would either overspend on
   * `bills-archive` or crawl on `orders-pending`.
   *
   * Returns the unwrapped `data` array. Every V5 endpoint returns one, including the
   * single-object reads, so there is no branch here for shape.
   */
  async #signed<T>(
    endpoint: OkxEndpoint,
    params: Params,
    capability?: Capability,
  ): Promise<T[]> {
    const simulated = this.simulated;
    const signed = await signRequest("GET", endpoint.path, params, {
      apiKey: requireCredential(this.context, API_KEY_CREDENTIAL),
      apiSecret: requireCredential(this.context, API_SECRET_CREDENTIAL),
      // The third credential. Read here and handed straight to the signer; it appears in no
      // log line, no error and no URL anywhere in this file.
      passphrase: requireCredential(this.context, PASSPHRASE_CREDENTIAL),
      clock: this.context.clock,
      timeOffsetMs: this.#timeOffsetMs,
      simulated,
    });

    // `signed.requestPath` already carries the query string that was hashed. It is appended
    // verbatim and `HttpRequest.query` is left unset — see the note at the top of the file.
    return await this.#call<T>(
      endpoint,
      { method: "GET", url: `${this.#baseUrl}${signed.requestPath}`, headers: signed.headers },
      capability,
    );
  }

  /**
   * One unsigned read, for the two `/public/` endpoints.
   *
   * Spelled separately rather than defaulted from `#signed`, because signing a public
   * endpoint is not merely wasteful: the time endpoint is how skew is measured, and
   * measuring it with a request that could itself be rejected for skew is a diagnostic that
   * fails exactly when it is needed. The demo header is still carried, since a demo
   * connection's instrument list is the demo one.
   */
  async #public<T>(
    endpoint: OkxEndpoint,
    params: Params = {},
    capability?: Capability,
  ): Promise<T[]> {
    const simulated = this.simulated;
    const query = canonicalQuery(params);
    const path = query ? `${endpoint.path}?${query}` : endpoint.path;
    return await this.#call<T>(
      endpoint,
      { method: "GET", url: `${this.#baseUrl}${path}`, headers: publicHeaders(simulated) },
      capability,
    );
  }

  /**
   * Price it, send it, translate whatever comes back.
   *
   * The two failure surfaces are handled in one place because OKX blurs them. A transport
   * throw is a reset socket, a DNS failure or an abort — all retryable, none of them a
   * status. A non-2xx status is a gateway-level rejection and may still carry a V5
   * `code`/`msg`, so the body is inspected before falling back to the status. And a 2xx is
   * *not* success: `unwrap()` decides that, from `code === "0"` and nothing else.
   *
   * `penalise()` is called for any rate-limit error from either surface. OKX publishes no
   * `Retry-After` and no usage header, so the figure is `RATE_LIMIT_BACKOFF_MS` from
   * `errors.ts` — the width of OKX's own window, which is the shortest wait guaranteed to
   * clear a breach rather than immediately re-trip it.
   */
  async #call<T>(
    endpoint: OkxEndpoint,
    request: Omit<HttpRequest, "timeoutMs">,
    capability?: Capability,
  ): Promise<T[]> {
    await this.context.limiter.acquire(endpoint.cost);

    let response: HttpResponse<unknown>;
    try {
      response = await this.context.transport<unknown>({
        ...request,
        timeoutMs: REQUEST_TIMEOUT_MS,
      });
    } catch (cause) {
      if (cause instanceof IntegrationError) throw this.#penalise(cause);
      throw networkError(undefined, { providerId: OKX_PROVIDER_ID, cause });
    }

    try {
      if (response.status < 200 || response.status >= 300) {
        throw this.#fromStatus(response, capability);
      }
      return unwrap<T>(response.body, capability);
    } catch (error) {
      if (error instanceof IntegrationError) throw this.#penalise(error);
      throw error;
    }
  }

  /**
   * A non-2xx response as an `IntegrationError`.
   *
   * The body is checked for a V5 `code` first: OKX's gateway returns 401 and 429 with the
   * same envelope the handlers use, and its own code is far more specific than the status —
   * `50105` names the passphrase, where a 401 could be any of five things. `errors.ts` owns
   * that translation and this method owns only the decision to consult it.
   *
   * The path is attached as context. It carries no credential: the query string is not
   * included, and `endpoints.ts` paths are literals.
   */
  #fromStatus(response: HttpResponse<unknown>, capability?: Capability): IntegrationError {
    const body = response.body;
    if (body !== null && typeof body === "object") {
      const envelope = body as { code?: unknown; msg?: unknown };
      const code = typeof envelope.code === "string" ? envelope.code : "";
      const msg = typeof envelope.msg === "string" ? envelope.msg : "";
      if (code && code !== "0") return mapOkxError(code, msg, capability);
    }
    return fromHttpStatus(response.status, {
      providerId: OKX_PROVIDER_ID,
      ...(capability ? { capability } : {}),
    });
  }

  /** Tell the limiter to stop, when the error was a throttle. Returns the error unchanged. */
  #penalise(error: IntegrationError): IntegrationError {
    if (error.kind === "rateLimit") {
      this.context.limiter.penalise(error.retryAfterMs ?? RATE_LIMIT_BACKOFF_MS);
    }
    return error;
  }

  /* ---------------------------------------------------------------- */
  /* The reads                                                        */
  /* ---------------------------------------------------------------- */

  /**
   * OKX's clock, in milliseconds. Unsigned, which is the point.
   *
   * Public, so it works before a key has been validated — which is what separates "your key
   * is wrong" from "we cannot reach OKX" during `verify()`, and what makes the skew
   * measurable at all. The response is `[{ ts: "1597026383085" }]`.
   */
  async serverTime(): Promise<string | undefined> {
    const rows = await this.#public<{ ts?: string }>(ENDPOINTS.serverTime);
    return rows[0]?.ts;
  }

  /**
   * The public instrument list for one type.
   *
   * `instType` is a required parameter on this endpoint, which is why the caller loops rather
   * than making one call: there is no "everything" value. Read unsigned so that an
   * instrument cache is warmable without a credential.
   */
  async instruments(instType: OkxInstType): Promise<OkxInstrumentRow[]> {
    return await this.#public<OkxInstrumentRow>(
      ENDPOINTS.publicInstruments,
      { instType },
      "instruments",
    );
  }

  /**
   * `uid`, `acctLv`, `posMode` and the key's permissions.
   *
   * The cheapest signed read there is, and the first one `verify()` makes: it is the smallest
   * request that can reject a bad key, and its answer is also the account identity and the
   * permission set. Always one row.
   */
  async accountConfig(): Promise<OkxAccountConfig | undefined> {
    const rows = await this.#signed<OkxAccountConfig>(
      ENDPOINTS.accountConfig,
      {},
      "permissionIntrospection",
    );
    return rows[0];
  }

  /** Trading-account balances: one row, with a `details[]` per currency held. */
  async balance(): Promise<OkxBalanceRow | undefined> {
    const rows = await this.#signed<OkxBalanceRow>(ENDPOINTS.balance, {}, "balances");
    return rows[0];
  }

  /**
   * Open positions across every instrument type.
   *
   * `instType` is optional here, unlike on the history endpoints, so one unfiltered call
   * returns swaps, futures and margin together. OKX caps the response and does not paginate
   * it, which is correct for a set bounded by how many markets one account can hold at once.
   */
  async positions(): Promise<OkxPositionRow[]> {
    return await this.#signed<OkxPositionRow>(ENDPOINTS.positions, {}, "positions");
  }

  /**
   * Live unfilled orders, one page.
   *
   * `after` walks backwards through `ordId`. `instType` is optional, so the working set comes
   * back whole rather than type by type.
   */
  async openOrders(options: { after?: string; limit?: number } = {}): Promise<OkxOrderRow[]> {
    return await this.#signed<OkxOrderRow>(
      ENDPOINTS.openOrders,
      { limit: pageLimit(options.limit), after: options.after },
      "openOrders",
    );
  }

  /**
   * Order history, one page.
   *
   * `instType` is **required** by this endpoint — that is the reason the adapter's cursor
   * carries which type it is part-way through. `after` paginates on `ordId` and returns rows
   * *earlier* than the one given, so the walk runs backwards from the newest.
   */
  async ordersHistory(query: HistoryQuery): Promise<OkxOrderRow[]> {
    return await this.#signed<OkxOrderRow>(
      ENDPOINTS.ordersHistory,
      windowParams(query),
      "orders",
    );
  }

  /**
   * Fills, one page. `instType` is required here too, and `after` paginates on `billId`.
   *
   * The three-month horizon lives on this endpoint: it is the binding constraint on how far
   * back a first sync can reach. See `HISTORY_HORIZON_DAYS` in `endpoints.ts`.
   */
  async fills(query: HistoryQuery): Promise<OkxFillRow[]> {
    return await this.#signed<OkxFillRow>(ENDPOINTS.fillsHistory, windowParams(query), "executions");
  }

  /**
   * The trading-account ledger, one page. `after` paginates on `billId`.
   *
   * `instType` is optional here, so one walk covers every market. Funding payments are in
   * this response as `type` `8`; see `map/ledger.ts`.
   */
  async bills(query: LedgerQuery): Promise<OkxBillRow[]> {
    return await this.#signed<OkxBillRow>(
      ENDPOINTS.billsArchive,
      {
        limit: pageLimit(query.limit),
        begin: query.begin,
        end: query.end,
        after: query.after,
      },
      "transactions",
    );
  }

  /**
   * Funding-account deposits, one page.
   *
   * `after` and `before` are **timestamps** on this endpoint, not ids — the opposite of every
   * other paginated read here. Passing a `depId` where a millisecond timestamp is expected
   * returns the whole history on every page, which looks like a pagination bug and is not.
   */
  async deposits(query: AssetQuery): Promise<OkxDepositRow[]> {
    return await this.#signed<OkxDepositRow>(
      ENDPOINTS.depositHistory,
      { limit: pageLimit(query.limit), before: query.before, after: query.after },
      "deposits",
    );
  }

  /**
   * The record of withdrawals already made, one page. A GET; it moves nothing.
   *
   * Same timestamp-based `after`/`before` as deposits.
   */
  async withdrawals(query: AssetQuery): Promise<OkxWithdrawalRow[]> {
    return await this.#signed<OkxWithdrawalRow>(
      ENDPOINTS.withdrawalHistory,
      { limit: pageLimit(query.limit), before: query.before, after: query.after },
      "withdrawals",
    );
  }
}

/**
 * The `instType`-scoped window shared by the two history endpoints.
 *
 * `begin`/`end` filter on time and `after` paginates on an id, and both are sent together:
 * the window bounds the range and the cursor walks it. Undefined values are dropped by
 * `canonicalQuery` in `sign.ts`, which is also what guarantees the signed string and the sent
 * string are the same one.
 */
const windowParams = (query: HistoryQuery): Params => ({
  instType: query.instType,
  limit: pageLimit(query.limit),
  begin: query.begin,
  end: query.end,
  after: query.after,
});

export interface HistoryQuery {
  /** Required by OKX on both history endpoints. */
  instType: OkxInstType;
  /** Unix ms as a string. Inclusive lower bound on the row's own timestamp. */
  begin?: string;
  end?: string;
  /** The id to read *earlier* than: `ordId` for orders, `billId` for fills. */
  after?: string;
  limit?: number;
}

export interface LedgerQuery {
  begin?: string;
  end?: string;
  /** A `billId`. */
  after?: string;
  limit?: number;
}

export interface AssetQuery {
  /** A **timestamp** in Unix ms, not an id. See `deposits()`. */
  after?: string;
  before?: string;
  limit?: number;
}



