/**
 * The read-only HTTP layer over MetaApi, and nothing else.
 *
 * WHY THERE IS A CLIENT HERE AT ALL AND NOT JUST FETCH CALLS
 * Three things about MetaApi are unlike every exchange in this codebase, and each of them
 * is a reason this file exists rather than being inlined into the adapter.
 *
 * TWO HOSTS, ONE OF THEM REGIONAL. Provisioning — the account registry — lives on a
 * single global host. Reading an account lives on a *per-region* host, because MetaApi
 * runs the trader's terminal in a specific datacentre next to their broker and the RPC
 * has to reach that datacentre. Ask the wrong region for an account and you get a 404
 * that reads exactly like a deleted account.
 *
 * COST IS NOT REQUEST COUNT. MetaApi meters CPU credits, and the two history endpoints
 * cost `75 + rows * 0.65` — a full 1,000-row page is 725 credits against a flat read's
 * 50. A limiter told "one request" about a page of history under-counts it fourteenfold,
 * so every call here prices itself before it acquires.
 *
 * 404 IS OFTEN "NOT YET". MetaApi's own documentation words the 404 on every client
 * endpoint as "MetaTrader account not found *or not provisioned yet*". A freshly created
 * account answers 404 for as long as it takes to boot a terminal and synchronise history.
 * Treating that as a permanent failure means a trader's first sync fails on connect and
 * succeeds if they press the button again, which is the worst kind of bug to report.
 *
 * WHAT THIS FILE MAY NOT DO
 * It issues GET requests. There is no method parameter on any public function, no request
 * body anywhere, and the only header it sets beyond `Accept` is `auth-token`.
 * `tests/architecture/testability.test.ts` greps this tree for a mutating verb beside a
 * trading path and fails the build if it finds one; MetaApi's trade endpoint is named in
 * its forbidden list. The token itself is never logged: `redactDeep` guards the error
 * path and no log line in this file takes a header object.
 */

import type { AdapterContext, HttpRequest, HttpResponse } from "../../core/adapter.ts";
import {
  IntegrationError,
  authError,
  fromHttpStatus,
  networkError,
  rateLimited,
} from "../../core/errors.ts";
import { expectArray } from "../../core/http.ts";
import type {
  MetaApiAccountInformation,
  MetaApiDeal,
  MetaApiErrorBody,
  MetaApiOrder,
  MetaApiPosition,
  MetaApiProvisionedAccount,
  MetaApiServerTime,
  MetaApiSymbolSpecification,
} from "./payloads.ts";

const PROVIDER_ID = "metatrader";

/**
 * The two hosts, spelled as MetaApi spells them.
 *
 * The provisioning host's doubled `agiliumtrade.agiliumtrade.ai` is not a typo — it is
 * the hostname MetaApi publishes and the one already in production in
 * `supabase/functions/broker/metaapi.ts`. It has been copied wrong here once already.
 */
export const PROVISIONING_HOST =
  "https://mt-provisioning-api-v1.agiliumtrade.agiliumtrade.ai";

/** New York and London are the two regions MetaApi documents as publicly available. */
export const DEFAULT_REGION = "new-york";

export const clientHost = (region: string): string =>
  `https://mt-client-api-v1.${region}.agiliumtrade.ai`;

/**
 * The documented credit cost of every call this adapter makes.
 *
 * Copied from MetaApi's rate-limiting page rather than estimated, because the numbers are
 * not proportional to anything guessable: enumerating symbols costs ten times a flat read,
 * and a page of history costs fourteen times one. Named as data so the doc and the limiter
 * quote the same figures.
 */
export const CREDITS = {
  /** accountInformation, positions, orders, one symbol specification, server-time. */
  flat: 50,
  /** The whole symbol list, in one response. */
  symbols: 500,
  /** A history time-range page: this, plus `perRow` for every row it returns. */
  historyBase: 75,
  historyPerRow: 0.65,
} as const;

/**
 * What a history page will cost, priced before it is fetched.
 *
 * Charged on the requested `limit` rather than on the rows that come back, which
 * over-charges a short final page. That is the correct direction to be wrong in: the
 * limiter has to reserve before the response exists, and a limiter that under-reserves
 * produces the 429 it was installed to prevent.
 */
export const historyCredits = (limit: number): number =>
  Math.ceil(CREDITS.historyBase + Math.max(0, limit) * CREDITS.historyPerRow);

/** MetaApi's documented maximum for `limit` on both history endpoints. */
export const PAGE_LIMIT = 1000;

/**
 * The number of pages one call will walk before it stops and hands back a cursor.
 *
 * Not a limit on how much history can be read — the caller resumes from the cursor — but
 * a bound on how long a single Edge Function invocation runs. Thirty full pages is 30,000
 * rows and 21,750 credits, which is already more than an hour's budget for one deployed
 * account, so the wall clock is not what this is protecting against. It is protecting the
 * invocation timeout: a backfill that cannot finish should return progress, not be killed
 * holding it.
 */
export const MAX_PAGES_PER_CALL = 30;

/**
 * The credential key the server-held MetaApi token arrives under.
 *
 * Exported so the Edge Function that reads `METAAPI_TOKEN` from the environment and the
 * adapter that consumes it name the same key, rather than agreeing by coincidence. The
 * environment read itself happens in the function entrypoint: nothing in this tree may
 * touch `Deno.env`, which is what makes every one of these modules testable with a fake
 * transport and no runtime.
 */
export const TOKEN_CREDENTIAL = "metaapiToken";

/** Where the region comes from when `context.baseUrl` does not carry a full host. */
export const REGION_CREDENTIAL = "region";

/**
 * A GET-only MetaApi client bound to one context.
 *
 * Holds no connection and caches nothing across requests, so it is safe to construct per
 * job and cheap to construct per test. Everything it needs — transport, limiter, clock,
 * logger, credentials — arrives through `AdapterContext` and none of it is global.
 */
export class MetaApiClient {
  private readonly token: string;
  private readonly host: string;
  private readonly provisioningHost: string;

  constructor(private readonly context: AdapterContext) {
    this.token = readToken(context);
    this.host = resolveHost(context);
    this.provisioningHost = PROVISIONING_HOST;
  }

  /** The resolved regional host, for the log line and for tests to assert on. */
  get clientBaseUrl(): string {
    return this.host;
  }

  /* ---------------------------------------------------------------- */
  /* The one request path                                             */
  /* ---------------------------------------------------------------- */

  /**
   * One GET, priced, paced, and translated into an `IntegrationError` when it fails.
   *
   * `cost` is charged to the limiter *before* the request goes out, because MetaApi's
   * budget is spent by the call and not by its result — a 429 costs credits too.
   */
  private async get<T>(
    baseUrl: string,
    path: string,
    cost: number,
    query?: HttpRequest["query"],
  ): Promise<HttpResponse<T>> {
    await this.context.limiter.acquire(cost);

    const request: HttpRequest = {
      method: "GET",
      url: `${baseUrl}${path}`,
      // The token, and nothing else that identifies the trader. MetaApi accepts it as a
      // header only; there is no query-parameter form, which is the one good thing about
      // an unscoped token — it cannot end up in an access log by accident.
      headers: { "auth-token": this.token, accept: "application/json" },
      timeoutMs: 30_000,
    };
    if (query) request.query = query;

    let response: HttpResponse<T>;
    try {
      response = await this.context.transport<T>(request);
    } catch (cause) {
      // A transport-level failure is not an HTTP status. It is a DNS failure, a socket
      // reset or an abort, and every one of them is worth retrying — which is what
      // `network` means to the engine.
      if (cause instanceof IntegrationError) throw cause;
      throw networkError(undefined, { providerId: PROVIDER_ID, cause });
    }

    if (response.status >= 200 && response.status < 300) return response;
    throw this.translate(response, path);
  }

  /**
   * A failed MetaApi response as an `IntegrationError`, with the two special cases.
   *
   * A 401 IS OUR PROBLEM, NOT THE TRADER'S. Every other provider's 401 means the trader
   * pasted a bad key. MetaApi's means FortaFlow's own subscription token was rejected —
   * expired, revoked, or never configured — because that token is the only thing in the
   * `auth-token` header. The default `authError` wording tells the trader to reconnect
   * their account, which would have them re-typing a broker password to fix a server
   * misconfiguration they cannot see. So the wording is replaced and the error is marked
   * non-retryable: no amount of waiting fixes a revoked token.
   *
   * A 404 USUALLY MEANS "NOT YET". MetaApi documents the 404 on every client endpoint as
   * "MetaTrader account not found or not provisioned yet", and provisioning a new account
   * means booting a terminal and synchronising its history — seconds to minutes. The same
   * status also covers an account that was genuinely deleted, and nothing in the body
   * distinguishes them: both arrive as `NotFoundError`. Retryable is the right guess,
   * because the transient case is overwhelmingly the common one and the permanent case
   * ends when the engine's attempt cap is reached. Getting this backwards would fail a
   * trader's very first sync and succeed on the second press of the button.
   */
  private translate(response: HttpResponse<unknown>, path: string): IntegrationError {
    const body = (response.body ?? {}) as MetaApiErrorBody;
    const providerMessage = typeof body.message === "string" ? body.message : undefined;
    const providerCode = body.stringCode ?? body.error ?? String(response.status);

    if (response.status === 401 || response.status === 403) {
      return authError(
        "FortaFlow's connection to MetaApi was rejected. This is a server-side " +
          "configuration problem rather than anything wrong with your account, and it " +
          "has been reported.",
        { providerId: PROVIDER_ID, providerCode, retryable: false },
      );
    }

    if (response.status === 429) {
      return rateLimited(this.retryAfterMs(response, body), undefined, {
        providerId: PROVIDER_ID,
        providerCode,
      });
    }

    if (response.status === 404) {
      return new IntegrationError(
        "providerDown",
        "MetaApi has not finished preparing this MetaTrader account yet. Connecting an " +
          "account starts a terminal and downloads its history, which takes a little " +
          "time; the sync will pick up on its own.",
        { providerId: PROVIDER_ID, providerCode, retryable: true },
      );
    }

    return fromHttpStatus(response.status, {
      providerId: PROVIDER_ID,
      providerCode,
      providerMessage,
      // Named so a log line says which read failed. The path carries an account id and
      // no credential, which is why it is safe to attach and the headers are not.
      cause: { path },
    });
  }

  /**
   * How long to wait after a 429, from whichever of the three signals is present.
   *
   * `recommendedRetryTime` is the trap in MetaApi's 429 body: it is an absolute ISO
   * datetime, not a seconds offset. Reading it as a duration yields a wait of about
   * 1.7 trillion milliseconds, which is fifty-four years and looks in a log exactly like
   * a stuck job. So it is differenced against the injected clock — the injected one, not
   * `Date.now()`, because a test that cannot control this arithmetic cannot test it.
   *
   * Bounded to six hours because that is MetaApi's longest documented budget window: a
   * recommendation beyond it is a clock disagreement rather than a real wait, and an
   * unbounded provider-supplied sleep is a way for a provider to wedge our scheduler.
   */
  private retryAfterMs(response: HttpResponse<unknown>, body: MetaApiErrorBody): number {
    const header = response.headers["retry-after"];
    if (header) {
      const seconds = Number(header);
      if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, SIX_HOURS_MS);
    }

    const recommended = body.metadata?.recommendedRetryTime;
    if (typeof recommended === "string") {
      const at = Date.parse(recommended);
      if (Number.isFinite(at)) {
        return Math.min(Math.max(at - this.context.clock.now(), 0), SIX_HOURS_MS);
      }
    }

    // No signal at all. One second is the shortest documented window, so it is the
    // shortest wait that could possibly help.
    return 1_000;
  }

  /* ---------------------------------------------------------------- */
  /* Reads — the client API, on the regional host                     */
  /* ---------------------------------------------------------------- */

  /**
   * Balance, equity, margin, leverage, currency, broker name, `investorMode`, `platform`.
   *
   * The most useful 50 credits in the API and the first call any sync should make: it is
   * how the account's deposit currency is learned, and every money figure on every deal
   * is denominated in that currency without saying so.
   *
   * The path is `account-information` with a hyphen. MetaApi's rate-limit page spells the
   * same endpoint `accountInformation`; the endpoint reference and the code already in
   * production both use the hyphen, and the camel-case spelling 404s.
   */
  accountInformation(accountId: string): Promise<MetaApiAccountInformation> {
    return this.read<MetaApiAccountInformation>(accountId, "/account-information");
  }

  /** Open positions. Answers on MT4 too, sometimes as an empty array — see map/positions.ts. */
  positions(accountId: string): Promise<MetaApiPosition[]> {
    return this.readList<MetaApiPosition>(accountId, "/positions");
  }

  /** Currently working orders, which on MT4 are also the open positions. */
  openOrders(accountId: string): Promise<MetaApiOrder[]> {
    return this.readList<MetaApiOrder>(accountId, "/orders");
  }

  /** MetaTrader's clock for this account, which is the broker's clock. */
  serverTime(accountId: string): Promise<MetaApiServerTime> {
    return this.read<MetaApiServerTime>(accountId, "/server-time");
  }

  /**
   * Every symbol the account can trade, as bare names.
   *
   * 500 credits — ten times a flat read, and the most expensive call in the adapter. A
   * broker listing two thousand symbols still answers in one response, so this is not
   * priced per row; it is priced high because MetaApi has to ask the terminal. Call it
   * once per account per sync at most, and prefer `symbolSpecification` for the handful
   * of symbols a history page actually mentioned.
   */
  symbolNames(accountId: string): Promise<string[]> {
    return this.readList<string>(accountId, "/symbols", CREDITS.symbols);
  }

  /**
   * One symbol's specification: contract size, digits, volume step, calc mode.
   *
   * `encodeURIComponent` is not decoration here. Broker symbol names contain characters
   * that change the meaning of a URL — `#` starts a fragment, so an unencoded `#AAPL`
   * would send MetaApi the account's symbol list path and silently return the wrong
   * thing — and suffixed names like `EURUSD.pro` and `XAUUSD_i` are the norm rather than
   * the exception.
   */
  symbolSpecification(
    accountId: string,
    symbol: string,
  ): Promise<MetaApiSymbolSpecification> {
    return this.read<MetaApiSymbolSpecification>(
      accountId,
      `/symbols/${encodeURIComponent(symbol)}/specification`,
    );
  }

  /**
   * One page of history deals over a time range.
   *
   * `from` is inclusive and `to` is exclusive, which is MetaApi's own definition and the
   * property that makes a resumable backfill possible without double-counting the
   * boundary row. The times go into the *path*, not the query string, so a caller cannot
   * accidentally omit them.
   */
  historyDeals(
    accountId: string,
    from: string,
    to: string,
    offset = 0,
    limit = PAGE_LIMIT,
  ): Promise<MetaApiDeal[]> {
    return this.readRange<MetaApiDeal>(accountId, "history-deals", from, to, offset, limit);
  }

  /** The same, for orders that have finished. */
  historyOrders(
    accountId: string,
    from: string,
    to: string,
    offset = 0,
    limit = PAGE_LIMIT,
  ): Promise<MetaApiOrder[]> {
    return this.readRange<MetaApiOrder>(accountId, "history-orders", from, to, offset, limit);
  }

  /* ---------------------------------------------------------------- */
  /* Reads — provisioning, on the global host                         */
  /* ---------------------------------------------------------------- */

  /**
   * Every MetaTrader account under FortaFlow's MetaApi subscription.
   *
   * On a *different host* from every other read in this file, and not a regional one:
   * provisioning is the registry that says which region an account lives in, so it cannot
   * itself be regional. This is also the only endpoint that reports `state` and
   * `connectionStatus`, which is what makes it possible to tell a deployed account (which
   * MetaApi bills for) from an undeployed one (which it does not) — the distinction the
   * whole cost model in `docs/integrations/metatrader.md` turns on.
   *
   * The response is the whole subscription, not one trader's accounts. Filtering to the
   * caller's account ids is the adapter's job and it is not optional: returning this list
   * unfiltered to a trader would disclose every other trader's broker and login.
   */
  async provisionedAccounts(): Promise<MetaApiProvisionedAccount[]> {
    const response = await this.get<unknown>(
      this.provisioningHost,
      "/users/current/accounts",
      CREDITS.flat,
    );
    return asList<MetaApiProvisionedAccount>(response.body, "provisioned accounts");
  }

  /** One account's provisioning record, including its region and deployment state. */
  async provisionedAccount(accountId: string): Promise<MetaApiProvisionedAccount> {
    const path = `/users/current/accounts/${encodeURIComponent(accountId)}`;
    const response = await this.get<MetaApiProvisionedAccount>(
      this.provisioningHost,
      path,
      CREDITS.flat,
    );
    return response.body;
  }

  /* ---------------------------------------------------------------- */
  /* Shared read shapes                                               */
  /* ---------------------------------------------------------------- */

  private async read<T>(accountId: string, suffix: string, cost: number = CREDITS.flat): Promise<T> {
    const response = await this.get<T>(this.host, accountPath(accountId) + suffix, cost);
    return response.body;
  }

  /**
   * A read whose body must be an array, checked rather than assumed.
   *
   * MetaApi answers these endpoints with a JSON array, and when something upstream goes
   * wrong — a proxy error page, an HTML challenge, a 200 with an error object — the body
   * is not one. Without this check the failure surfaces inside a mapper as
   * "positions.map is not a function", which names the wrong file and the wrong bug.
   * `dataIntegrity` names the provider and is not retried, because a shape that wrong is
   * not going to be right in thirty seconds.
   */
  private async readList<T>(
    accountId: string,
    suffix: string,
    cost: number = CREDITS.flat,
  ): Promise<T[]> {
    const response = await this.get<unknown>(this.host, accountPath(accountId) + suffix, cost);
    return asList<T>(response.body, suffix);
  }

  /**
   * A history page, priced on the page size and paged with offset and limit.
   *
   * `offset` is the reason `PaginationStyle` is `"offset"` for this provider, and offset
   * pagination has a known hazard: a row inserted inside the window between two pages
   * shifts every later row by one, so a page boundary can skip a deal. MetaTrader history
   * is append-only in time and the adapter reads windows that have already closed, which
   * makes the hazard theoretical rather than real — but it is the reason
   * `sync/reconcile.ts` counts rows rather than trusting the walk.
   */
  private async readRange<T>(
    accountId: string,
    collection: string,
    from: string,
    to: string,
    offset: number,
    limit: number,
  ): Promise<T[]> {
    const bounded = Math.min(Math.max(1, Math.trunc(limit)), PAGE_LIMIT);
    const suffix = `/${collection}/time/${from}/${to}`;
    const response = await this.get<unknown>(
      this.host,
      accountPath(accountId) + suffix,
      historyCredits(bounded),
      { offset: Math.max(0, Math.trunc(offset)), limit: bounded },
    );
    return asList<T>(response.body, suffix);
  }
}

/* ------------------------------------------------------------------ */
/* Module helpers                                                      */
/* ------------------------------------------------------------------ */

const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

/** Every client-API path shares this prefix. Encoded because it is trader-supplied data. */
const accountPath = (accountId: string): string =>
  `/users/current/accounts/${encodeURIComponent(accountId)}`;

/**
 * The MetaApi token, or an error that blames the right party.
 *
 * `requireCredential` is deliberately not used. Its message — "reconnect the account and
 * enter it again" — is right for a trader's own API key and wrong for this: the token is
 * FortaFlow's, held in the Edge Function's environment, and a trader reconnecting their
 * account cannot supply it. Telling them to try again would send them round a loop that
 * cannot terminate.
 *
 * The token arrives through `context.credentials` rather than being read from the
 * environment here, which is what keeps this module free of `Deno` and testable with a
 * literal. Whoever constructs the context is the only thing that touches `Deno.env`.
 */
function readToken(context: AdapterContext): string {
  const token = context.credentials[TOKEN_CREDENTIAL];
  if (typeof token !== "string" || token.trim() === "") {
    throw authError(
      "MetaTrader connections are not available right now: FortaFlow's MetaApi " +
        "credential is not configured on the server. Nothing is wrong with your account.",
      { providerId: PROVIDER_ID, retryable: false },
    );
  }
  return token.trim();
}

/**
 * The regional client host for this context.
 *
 * `context.baseUrl` wins when it is a full URL, which is what lets a test point the client
 * at a fake and what lets an operator pin a custom region without a code change. A bare
 * region name in `baseUrl` is also accepted, because "new-york" is the more natural thing
 * to configure and rejecting it would be pedantry. Otherwise the region credential, then
 * MetaApi's default.
 *
 * Getting this wrong is not a visible misconfiguration: an account deployed in London and
 * read from the New York host answers 404, which this client reports as "not provisioned
 * yet" and retries forever. `provisionedAccount().region` is the authoritative answer and
 * the adapter passes it here rather than guessing.
 */
function resolveHost(context: AdapterContext): string {
  const configured = context.baseUrl?.trim();
  if (configured) {
    if (/^https?:\/\//i.test(configured)) return configured.replace(/\/+$/, "");
    return clientHost(configured);
  }
  const region = context.credentials[REGION_CREDENTIAL]?.trim();
  return clientHost(region || DEFAULT_REGION);
}

/**
 * A body as an array, or a `dataIntegrity` error naming the endpoint that misbehaved.
 *
 * Delegates to `core/http.ts`, which owns the wording for every provider, and adds only the
 * generic cast. The check matters here more than at most providers: MetaApi answers these
 * endpoints with a bare JSON array, and when something upstream goes wrong — a proxy error
 * page, a 200 carrying an error object — the failure would otherwise surface inside a mapper
 * as "positions.map is not a function", which names the wrong file and the wrong bug.
 */
const asList = <T>(body: unknown, endpoint: string): T[] =>
  expectArray(body, `MetaApi's ${endpoint} response`) as T[];
