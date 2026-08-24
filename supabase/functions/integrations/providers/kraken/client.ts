/**
 * The only route to Kraken. One class, two methods: a public read and a private read.
 *
 * ── ON THE HTTP VERB ────────────────────────────────────────────────────────────
 * Private calls here are `POST` and that is not a mutation. Kraken publishes no
 * authenticated `GET`: every private endpoint in Kraken's own OpenAPI document is
 * declared `post:`, because the nonce and the filters travel in the signed body. The
 * full argument, and the list of state-changing endpoints this adapter deliberately
 * never implements — AddOrder, AmendOrder, CancelOrder, CancelAll, Withdraw,
 * WalletTransfer, Earn/Allocate — is at the top of `sign.ts`. `ENDPOINTS` below is the
 * complete set of paths this provider can reach; there is no code path that builds a
 * Kraken URL from anything else.
 *
 * ── ON THE CALL COUNTER ─────────────────────────────────────────────────────────
 * Kraken does not rate-limit by requests per window. It keeps a decaying counter per
 * API key: each call adds its cost, the counter drains continuously, and a call that
 * would push it past the tier maximum is refused with `EAPI:Rate limit exceeded`. The
 * documented tiers are Starter 15 max / -0.33 per second, Intermediate 20 / -0.5, Pro
 * 20 / -1. Costs are not uniform — "Ledger/trade history calls increase the counter by
 * 2. All other API calls increase this counter by 1."
 *
 * `sync/limiter.ts`'s `Budget` is already exactly that shape (`capacity`,
 * `refillPerSecond`, `charge: "weight"`), so the counter is expressed as a budget and
 * per-endpoint costs are charged through `limiter.acquire(cost)`. Nothing in this
 * provider sleeps: a `sleep()` between calls cannot know how much budget is left, and
 * two concurrent jobs sleeping the same interval both overrun.
 */

import type { AdapterContext, HttpResponse, Transport } from "../../core/adapter.ts";
import type { Budget } from "../../sync/limiter.ts";
import type { Capability } from "../../core/capabilities.ts";
import { dataIntegrityError, networkError, timeoutError } from "../../core/errors.ts";
import { errorFromResponse } from "../../core/http.ts";
import { fatalErrors, krakenError } from "./errors.ts";
import { type FormValue, KrakenNonce, signPrivateRequest } from "./sign.ts";

/** Kraken Spot. There is no sandbox: see `descriptor.ts` on `environment`. */
export const KRAKEN_BASE_URL = "https://api.kraken.com";

/**
 * Every path this provider reaches, and what each costs the counter.
 *
 * Read as data rather than spelled at call sites so that the read-only surface of this
 * provider is one object a reviewer can check against Kraken's endpoint list, and so
 * the cost sits beside the path it belongs to instead of at the call.
 *
 * `ClosedOrders` is priced at 2 deliberately, and that is a judgement rather than a
 * quotation. Kraken's rate-limit page names "ledger/trade history calls" as the
 * expensive ones and does not enumerate the rest, and closed-order history is history
 * by any reading. Over-pricing an endpoint only ever makes the sync slower;
 * under-pricing it is what returns `EAPI:Rate limit exceeded` mid-backfill.
 */
export const ENDPOINTS = {
  /** Public. Server clock, for `VerifyResult.serverTimeSkewMs`. */
  time: { path: "/0/public/Time", cost: 1, private: false },
  /** Public. Asset metadata: internal name, altname, precision. */
  assets: { path: "/0/public/Assets", cost: 1, private: false },
  /** Public. Pair metadata: base, quote, wsname, pair_decimals, ordermin, status. */
  assetPairs: { path: "/0/public/AssetPairs", cost: 1, private: false },
  /** Cash balances, net of pending withdrawals. Query Funds. */
  balance: { path: "/0/private/Balance", cost: 1, private: true },
  /** Balances with `hold_trade`, `credit`, `credit_used`. Query Funds. */
  balanceEx: { path: "/0/private/BalanceEx", cost: 1, private: true },
  /** Equity, margin used and free, in the account's own base currency. Query Funds. */
  tradeBalance: { path: "/0/private/TradeBalance", cost: 1, private: true },
  /** Currently working orders. Query Open Orders & Trades. */
  openOrders: { path: "/0/private/OpenOrders", cost: 1, private: true },
  /** Order history, paged by `ofs`. Query Closed Orders & Trades. */
  closedOrders: { path: "/0/private/ClosedOrders", cost: 2, private: true },
  /** Fills, paged by `ofs`. Query Closed Orders & Trades. */
  tradesHistory: { path: "/0/private/TradesHistory", cost: 2, private: true },
  /** The money ledger, paged by `ofs`. Query Ledger Entries. */
  ledgers: { path: "/0/private/Ledgers", cost: 2, private: true },
  /** Open margin positions. Query Open Orders & Trades. */
  openPositions: { path: "/0/private/OpenPositions", cost: 1, private: true },
} as const;

export type EndpointName = keyof typeof ENDPOINTS;

/**
 * The counter as a token bucket, pinned to the Starter tier.
 *
 * Starter is the slowest published tier and the tier we have to assume, because
 * nothing in the API reports which tier a key belongs to — there is no endpoint for it
 * and no header carrying it. A limiter configured for Pro against a Starter key
 * overruns constantly; one configured for Starter against a Pro key is merely polite.
 * `sync/limiter.ts` applies its own `headroom` on top.
 */
export const KRAKEN_BUDGETS: readonly Budget[] = [
  { name: "counter", capacity: 15, refillPerSecond: 0.33, charge: "weight" },
];

/** Kraken wraps everything. `error` is empty on success; `result` absent on failure. */
export interface KrakenEnvelope<T> {
  error?: string[];
  result?: T;
}

export interface KrakenCallOptions {
  /** Body parameters for a private read, or query parameters for a public one. */
  params?: Record<string, FormValue>;
  /** Overrides the endpoint's table cost. Rarely needed; paging does not change cost. */
  cost?: number;
  /** Attached to a `permission` error so the trader is told which scope is missing. */
  capability?: Capability;
}

/**
 * A Kraken Spot client bound to one connection's credentials.
 *
 * Constructed per adapter instance so the nonce's high-water mark is shared by every
 * call the adapter makes — a nonce source per call site would let two calls in the
 * same millisecond collide, which is the failure `KrakenNonce` exists to prevent.
 *
 * `account_id` IS DELIBERATELY NOT USED. Kraken's newer multi-wallet endpoints accept
 * an `account_id` *query* parameter on Balance and Ledgers, and the signature covers
 * only the path and the body — not the query string. Whether an unsigned query
 * parameter is honoured on a signed request is not something the authentication guide
 * states, and it cannot be tested without credentials. So this adapter reads the
 * authenticated key's default wallet and `descriptor.ts` declares named wallets and
 * institutional subaccounts unsupported. Reading the wrong wallet silently would be
 * worse than not offering the feature.
 */
export class KrakenClient {
  private readonly nonce: KrakenNonce;
  private readonly transport: Transport;
  private readonly baseUrl: string;

  constructor(
    private readonly context: AdapterContext,
    private readonly credentials: { apiKey: string; apiSecret: string; otp?: string },
  ) {
    this.nonce = new KrakenNonce(context.clock);
    this.transport = context.transport;
    this.baseUrl = (context.baseUrl ?? KRAKEN_BASE_URL).replace(/\/+$/, "");
  }

  /**
   * A public market-data read. `GET`, unsigned, still counted.
   *
   * Counted because the counter is per API key *and* per IP: a backfill that pulled
   * `AssetPairs` freely between pages would throttle the private calls it is paging.
   */
  async public<T>(name: EndpointName, options: KrakenCallOptions = {}): Promise<T> {
    const endpoint = ENDPOINTS[name];
    const cost = options.cost ?? endpoint.cost;
    await this.context.limiter.acquire(cost);
    const query: Record<string, string> = {};
    for (const [key, value] of Object.entries(options.params ?? {})) {
      if (value !== undefined) query[key] = String(value);
    }
    return this.unwrap<T>(
      await this.send<KrakenEnvelope<T>>({
        method: "GET",
        url: `${this.baseUrl}${endpoint.path}`,
        query,
      }),
      endpoint.path,
      options.capability,
    );
  }

  /**
   * An authenticated read. See the header of this file and of `sign.ts` for why the
   * verb below is what Kraken requires of a read and is not a state change.
   *
   * The signature is computed over the exact form that is handed to the transport, and
   * the form travels in `HttpRequest.form` rather than `body` so nothing downstream
   * re-serialises the signed bytes.
   */
  async private<T>(name: EndpointName, options: KrakenCallOptions = {}): Promise<T> {
    const endpoint = ENDPOINTS[name];
    const cost = options.cost ?? endpoint.cost;
    await this.context.limiter.acquire(cost);
    const signed = await signPrivateRequest(endpoint.path, options.params ?? {}, {
      apiKey: this.credentials.apiKey,
      apiSecret: this.credentials.apiSecret,
      nonce: this.nonce,
      ...(this.credentials.otp === undefined ? {} : { otp: this.credentials.otp }),
    });
    const response = await this.send<KrakenEnvelope<T>>({
      method: "POST",
      url: `${this.baseUrl}${endpoint.path}`,
      headers: signed.headers,
      form: signed.form,
    });
    return this.unwrap<T>(response, endpoint.path, options.capability);
  }

  /**
   * The transport call, with the two failures that are not HTTP statuses separated out.
   *
   * A rejected transport promise is a DNS failure, a dropped socket or an abort, none of
   * which has a status code. `retryingTransport` in `core/http.ts` retries the
   * retryable ones, so by the time one reaches here it has already failed several
   * times; classifying it as `network` rather than `unknown` is what lets the job
   * reschedule instead of being marked permanently broken.
   */
  private async send<T>(request: {
    method: string;
    url: string;
    query?: Record<string, string>;
    headers?: Record<string, string>;
    form?: Record<string, string>;
  }): Promise<HttpResponse<T>> {
    try {
      return await this.transport<T>(request);
    } catch (cause) {
      const aborted = cause instanceof Error && /abort|timeout/i.test(cause.name + cause.message);
      throw aborted
        ? timeoutError(15_000, undefined, { providerId: "kraken", cause })
        : networkError(undefined, { providerId: "kraken", cause });
    }
  }

  /**
   * Open the envelope. This is the method that stops a rejected key from looking like
   * an empty account — see the header of `errors.ts` for the evidence that Kraken
   * answers `HTTP 200 {"error":["EAPI:Invalid key"]}`.
   *
   * The order of the three checks matters. A non-2xx is examined *after* the error
   * array, because Kraken's own failures arrive as 200s and a 5xx from the edge in
   * front of the API carries no `error` array at all; testing the body first means the
   * specific diagnosis wins whenever there is one.
   *
   * A `W…` entry beside a populated `result` is logged and the result is kept. A
   * missing `result` with an empty `error` array cannot happen per the schema, and is
   * treated as a failure rather than as an empty page, because "we could not tell" must
   * not be recorded as "there was nothing".
   */
  private unwrap<T>(
    response: HttpResponse<KrakenEnvelope<T>>,
    path: string,
    capability?: Capability,
  ): T {
    const body = response.body;
    const errors = Array.isArray(body?.error) ? body.error : [];
    const fatal = fatalErrors(errors);

    if (fatal.length > 0) {
      const error = krakenError(fatal, {
        path,
        nowMs: this.context.clock.now(),
        ...(capability ? { capability } : {}),
      });
      if (error.kind === "rateLimit" && error.retryAfterMs !== undefined) {
        this.context.limiter.penalise(error.retryAfterMs);
      }
      throw error;
    }
    if (errors.length > 0) {
      this.context.log.warn("kraken returned a warning", { path, warnings: errors });
    }
    if (response.status < 200 || response.status >= 300) {
      throw errorFromResponse(response, this.context.clock.now(), { providerId: "kraken" });
    }
    if (body?.result === undefined) {
      throw dataIntegrityError(
        `Kraken answered ${path} with neither a result nor an error, so nothing was ` +
          `recorded rather than an empty page being recorded as the truth.`,
        { providerId: "kraken", ...(capability ? { capability } : {}) },
      );
    }
    return body.result;
  }
}




