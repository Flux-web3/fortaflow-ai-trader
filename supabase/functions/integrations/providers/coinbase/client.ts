/**
 * The read-only HTTP layer over Advanced Trade.
 *
 * WHY A CLIENT AND NOT FETCH CALLS IN THE ADAPTER
 * Three things about Coinbase are unlike the HMAC exchanges, and each is a reason this
 * file exists.
 *
 * EVERY REQUEST NEEDS ITS OWN TOKEN. The JWT's `uri` claim names the method, host and
 * path, so a token minted for `/accounts` is rejected on `/portfolios`. There is no
 * per-connection header to compute once and reuse. Centralising it here means no call
 * site can forget, and — more importantly — no call site can accidentally reuse.
 *
 * THE KEY IMPORT IS ASYNC AND THE FACTORY IS NOT. `AdapterFactory` is synchronous by
 * contract, and `crypto.subtle.importKey` returns a promise. So the key is imported on
 * first use and cached on the instance. That also means a malformed private key surfaces
 * as an `auth` error from the first *call*, which is where `verify()` already handles it,
 * rather than from a constructor that cannot report it.
 *
 * A 401 IS NOT JSON. Every other failure here arrives as Coinbase's gRPC-gateway error
 * envelope, but an unauthenticated request answers with the bare string `Unauthorized` —
 * verified by calling `/key_permissions` without a credential. A translator that assumed
 * an object would throw a `TypeError` while handling the error, replacing the diagnosis
 * with a crash in the diagnostic path.
 *
 * WHAT THIS FILE MAY NOT DO
 * It issues GET requests. There is no method parameter on any public method, no request
 * body anywhere, and no path here reaches an endpoint that changes anything: no
 * `/orders` POST, no `/orders/batch_cancel`, no `/orders/edit`, no
 * `/portfolios/move_funds`, no `/intx/allocate`, no `/convert`. `PATHS` below is the
 * whole surface and it is all readable. The private key is never logged, never attached
 * to an error and never placed in a header bag that anything logs.
 */

import type { AdapterContext, HttpRequest, HttpResponse } from "../../core/adapter.ts";
import { requireCredential } from "../../core/adapter.ts";
import {
  IntegrationError,
  authError,
  fromHttpStatus,
  networkError,
  permissionError,
  rateLimited,
} from "../../core/errors.ts";
import type { CdpSigningKey } from "./jwt.ts";
import { importCdpKey, signCdpJwt } from "./jwt.ts";
import {
  BASE_URL,
  KEY_ID_CREDENTIAL,
  PRIVATE_KEY_CREDENTIAL,
  PROVIDER_ID,
} from "./descriptor.ts";
import type {
  GetAccountsResponse,
  GetPortfolioBreakdownResponse,
  GetPortfoliosResponse,
  KeyPermissionsResponse,
  ListFillsResponse,
  ListOrdersResponse,
  ListProductsResponse,
  ServerTimeResponse,
  CoinbaseErrorBody,
} from "./payloads.ts";

/**
 * Every path this adapter reads, named once.
 *
 * A frozen table rather than string literals at each call site, for the same reason
 * `repo/tables.ts` centralises table names: this list is auditable. A reviewer — or the
 * architecture test that greps this tree for mutating endpoints — can read the whole
 * network surface of the provider in one screen and see that nothing here writes.
 */
export const PATHS = {
  /** Public. No credential, which is what makes it usable for a clock check. */
  time: "/api/v3/brokerage/time",
  keyPermissions: "/api/v3/brokerage/key_permissions",
  portfolios: "/api/v3/brokerage/portfolios",
  /** `${portfolios}/${uuid}` — balances and positions for one portfolio. */
  accounts: "/api/v3/brokerage/accounts",
  orders: "/api/v3/brokerage/orders/historical/batch",
  fills: "/api/v3/brokerage/orders/historical/fills",
  /** Public market data. Instruments come from here. */
  products: "/api/v3/brokerage/market/products",
} as const;

/** Coinbase's documented maximum page size on the paginated read endpoints. */
export const MAX_PAGE_LIMIT = 250;

/** The default when a caller does not ask for a size. Coinbase's own default is 49. */
export const DEFAULT_PAGE_LIMIT = 100;

/**
 * How many pages one call walks before returning a cursor.
 *
 * A bound on one Edge Function invocation, not on how much history can be read — the
 * caller resumes from the cursor. Twenty pages of 250 is 5,000 fills, which is a large
 * backfill step and still well inside both the wall clock and the rate budget.
 */
export const MAX_PAGES_PER_CALL = 20;

/** The host, without a scheme, for the JWT's `uri` claim. */
const hostOf = (baseUrl: string): string => new URL(baseUrl).host;

/**
 * A GET-only Advanced Trade client bound to one context.
 *
 * Caches the imported signing key and nothing else, so it is cheap to construct per job
 * and safe to construct per test. Everything it needs arrives through `AdapterContext`.
 */
export class CoinbaseClient {
  readonly #baseUrl: string;
  readonly #host: string;
  #signing: Promise<CdpSigningKey> | undefined;

  constructor(private readonly context: AdapterContext) {
    this.#baseUrl = (context.baseUrl ?? BASE_URL).replace(/\/+$/, "");
    this.#host = hostOf(this.#baseUrl);
  }

  /** The resolved host, for a log line and for tests to assert on. */
  get baseUrl(): string {
    return this.#baseUrl;
  }

  /**
   * The imported private key, once.
   *
   * The promise is cached rather than the resolved key, so that two concurrent calls
   * import once instead of racing. A rejected import is cached too, which is correct: a
   * malformed key does not become well-formed on a retry, and re-importing it on every
   * request would turn one `auth` error into one per page of a backfill.
   */
  #signingKey(): Promise<CdpSigningKey> {
    if (!this.#signing) {
      const secret = requireCredential(this.context, PRIVATE_KEY_CREDENTIAL);
      this.#signing = importCdpKey(secret);
    }
    return this.#signing;
  }

  /**
   * One authenticated GET: priced, signed, paced and translated.
   *
   * The limiter is charged before the request goes out, because a rejected request has
   * still spent Coinbase's budget. Cost is a flat 1 — Coinbase counts requests rather
   * than pricing endpoints, so there is no per-endpoint weight to pass and inventing one
   * would be noise.
   *
   * `query` is handed to the transport rather than appended to `url`, which matters
   * because the `uri` claim must not include the query string. Keeping the two separate
   * makes it impossible for a caller to sign one and send another.
   */
  async #get<T>(path: string, query?: HttpRequest["query"]): Promise<HttpResponse<T>> {
    await this.context.limiter.acquire(1);

    const token = await signCdpJwt({
      keyId: requireCredential(this.context, KEY_ID_CREDENTIAL),
      signing: await this.#signingKey(),
      clock: this.context.clock,
      method: "GET",
      host: this.#host,
      path,
    });

    const request: HttpRequest = {
      method: "GET",
      url: `${this.#baseUrl}${path}`,
      // The bearer token and nothing else. It expires in two minutes and is scoped to
      // this one path, which is the property that makes it far less dangerous than the
      // key it was signed with — and the key itself never appears in a header.
      headers: { authorization: `Bearer ${token}`, accept: "application/json" },
      timeoutMs: 20_000,
    };
    if (query) request.query = query;

    return await this.#send<T>(request, path);
  }

  /** An unauthenticated GET, for the two endpoints that need no credential. */
  async #getPublic<T>(path: string, query?: HttpRequest["query"]): Promise<HttpResponse<T>> {
    await this.context.limiter.acquire(1);
    const request: HttpRequest = {
      method: "GET",
      url: `${this.#baseUrl}${path}`,
      headers: { accept: "application/json" },
      timeoutMs: 20_000,
    };
    if (query) request.query = query;
    return await this.#send<T>(request, path);
  }

  async #send<T>(request: HttpRequest, path: string): Promise<HttpResponse<T>> {
    let response: HttpResponse<T>;
    try {
      response = await this.context.transport<T>(request);
    } catch (cause) {
      // A transport failure is a DNS error, a reset socket or an abort — never a status.
      // Every one of them is worth retrying, which is what `network` means to the engine.
      if (cause instanceof IntegrationError) throw cause;
      throw networkError(undefined, { providerId: PROVIDER_ID, cause });
    }

    if (response.status >= 200 && response.status < 300) return response;
    throw this.#translate(response, path);
  }

  /**
   * A failed response as an `IntegrationError`, with the cases Coinbase gets wrong.
   *
   * A 401 CARRIES NO JSON. It is the bare word `Unauthorized`, so the body is read
   * defensively and the status alone decides. The wording sends the trader to the key
   * rather than to the clock, with one exception below.
   *
   * A 401 IS SOMETIMES THE CLOCK. The JWT is rejected if `nbf` is in Coinbase's future,
   * which happens when the edge host runs fast. That is indistinguishable from a bad key
   * in the response, so it cannot be diagnosed here — `verify()` measures the skew
   * against `/time` and warns, which is why that endpoint is called even though nothing
   * else needs it.
   *
   * A 403 IS A SCOPE, NOT A BAD KEY. Coinbase returns it when the key authenticated but
   * lacks the permission — a key created without View. `permissionError` marks it
   * non-retryable and names the capability, so the connection is flagged for the trader
   * instead of being retried until the attempt cap.
   */
  #translate(response: HttpResponse<unknown>, path: string): IntegrationError {
    const body: CoinbaseErrorBody =
      response.body !== null && typeof response.body === "object"
        ? (response.body as CoinbaseErrorBody)
        : {};
    const providerMessage = body.message ?? body.error_details ?? undefined;
    const providerCode = body.error ?? String(response.status);

    if (response.status === 401) {
      return authError(
        "Coinbase rejected this API key. Check the key ID and private key were copied " +
          "in full from the key file, and that the key has not been deleted in " +
          "Coinbase's developer portal.",
        { providerId: PROVIDER_ID, providerCode, retryable: false },
      );
    }

    if (response.status === 403) {
      return permissionError("balances", undefined, {
        providerId: PROVIDER_ID,
        providerCode,
        retryable: false,
      });
    }

    if (response.status === 429) {
      return rateLimited(this.#retryAfterMs(response), undefined, {
        providerId: PROVIDER_ID,
        providerCode,
      });
    }

    return fromHttpStatus(response.status, {
      providerId: PROVIDER_ID,
      providerCode,
      ...(providerMessage === undefined ? {} : { providerMessage }),
      // The path names which read failed. It carries a portfolio uuid at most and never
      // a credential, which is why it is safe to attach where the headers are not.
      cause: { path },
    });
  }

  /**
   * How long to wait after a 429.
   *
   * Coinbase publishes no `Retry-After` on Advanced Trade and no budget header, so the
   * header is read in case that changes and a fixed wait is the fallback. Two seconds,
   * because the limit being tripped is a per-second one: the shortest wait that could
   * plausibly clear it, rather than a minute of idle backfill.
   */
  #retryAfterMs(response: HttpResponse<unknown>): number {
    const header = response.headers["retry-after"];
    if (header) {
      const seconds = Number(header);
      if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 60_000);
    }
    return 2_000;
  }

  /* ---------------------------------------------------------------- */
  /* The reads                                                        */
  /* ---------------------------------------------------------------- */

  /**
   * Coinbase's clock. Unauthenticated, which is the point.
   *
   * Called without a credential so that it works before a key has been validated, which
   * is what makes the skew measurable *and* separates "your key is wrong" from "we cannot
   * reach Coinbase" during `verify()`.
   */
  async serverTime(): Promise<ServerTimeResponse> {
    const response = await this.#getPublic<ServerTimeResponse>(PATHS.time);
    return response.body ?? {};
  }

  async keyPermissions(): Promise<KeyPermissionsResponse> {
    const response = await this.#get<KeyPermissionsResponse>(PATHS.keyPermissions);
    return response.body ?? {};
  }

  async portfolios(): Promise<GetPortfoliosResponse> {
    const response = await this.#get<GetPortfoliosResponse>(PATHS.portfolios);
    return response.body ?? {};
  }

  /**
   * One portfolio's holdings and positions.
   *
   * The uuid is placed in the path, so it is encoded — a uuid needs no encoding, but the
   * value arrives from a provider response rather than a literal and a path built by
   * concatenation is a path that trusts its input.
   */
  async portfolioBreakdown(portfolioUuid: string): Promise<GetPortfolioBreakdownResponse> {
    const path = `${PATHS.portfolios}/${encodeURIComponent(portfolioUuid)}`;
    const response = await this.#get<GetPortfolioBreakdownResponse>(path);
    return response.body ?? {};
  }

  /**
   * The per-currency wallets, paged.
   *
   * The fallback for balances when the portfolio breakdown is unavailable, and the only
   * balance source for a key whose portfolio scope makes the breakdown a 403.
   */
  async accounts(cursor?: string, limit = MAX_PAGE_LIMIT): Promise<GetAccountsResponse> {
    const query: Record<string, string | number> = { limit: pageLimit(limit) };
    if (cursor) query["cursor"] = cursor;
    const response = await this.#get<GetAccountsResponse>(PATHS.accounts, query);
    return response.body ?? {};
  }

  /**
   * Order history over a window.
   *
   * `start_date`/`end_date` are the window parameters on this endpoint — not the
   * `start_sequence_timestamp` pair that fills uses. The two endpoints genuinely differ
   * and passing one's parameter names to the other is silently ignored rather than
   * rejected, which would return the whole history on every page and look like a
   * pagination bug.
   */
  async orders(options: OrderQuery): Promise<ListOrdersResponse> {
    const query: Record<string, string | number> = { limit: pageLimit(options.limit) };
    if (options.startDate) query["start_date"] = options.startDate;
    if (options.endDate) query["end_date"] = options.endDate;
    if (options.cursor) query["cursor"] = options.cursor;
    if (options.portfolioUuid) query["retail_portfolio_id"] = options.portfolioUuid;
    if (options.status) query["order_status"] = options.status;
    const response = await this.#get<ListOrdersResponse>(PATHS.orders, query);
    return response.body ?? {};
  }

  /** Fills over a window. `start_sequence_timestamp` is this endpoint's window parameter. */
  async fills(options: FillQuery): Promise<ListFillsResponse> {
    const query: Record<string, string | number> = { limit: pageLimit(options.limit) };
    if (options.startTime) query["start_sequence_timestamp"] = options.startTime;
    if (options.endTime) query["end_sequence_timestamp"] = options.endTime;
    if (options.cursor) query["cursor"] = options.cursor;
    if (options.portfolioUuid) query["retail_portfolio_id"] = options.portfolioUuid;
    const response = await this.#get<ListFillsResponse>(PATHS.fills, query);
    return response.body ?? {};
  }

  /**
   * The tradable products. Public, and read unauthenticated for that reason.
   *
   * Using the public route means the instrument list is available even for a connection
   * whose key is scoped in a way that would refuse the authenticated variant, and it
   * keeps a large, cacheable, non-sensitive read off the credential entirely.
   */
  async products(productType?: string): Promise<ListProductsResponse> {
    const query = productType ? { product_type: productType } : undefined;
    const response = await this.#getPublic<ListProductsResponse>(PATHS.products, query);
    return response.body ?? {};
  }
}

/** Clamped to Coinbase's documented maximum, and never zero or negative. */
const pageLimit = (limit: number | undefined): number =>
  Math.min(Math.max(1, Math.trunc(limit ?? DEFAULT_PAGE_LIMIT)), MAX_PAGE_LIMIT);

export interface OrderQuery {
  /** RFC 3339. Coinbase's `start_date`. */
  startDate?: string;
  endDate?: string;
  cursor?: string;
  limit?: number;
  /** Scopes the read to one portfolio, which is how one account's rows are isolated. */
  portfolioUuid?: string;
  /** `OPEN` for the working set. Absent for history. */
  status?: string;
}

export interface FillQuery {
  startTime?: string;
  endTime?: string;
  cursor?: string;
  limit?: number;
  portfolioUuid?: string;
}
