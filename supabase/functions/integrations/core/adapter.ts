/**
 * The contract every provider implements, and the bundle of ports it is handed.
 *
 * This is the seam the whole integration layer is built around. Above it, the sync
 * engine, the Edge Function entry point and the UI know only capabilities and
 * normalised types; below it, six providers disagree about pagination, signing,
 * symbol notation and what a "trade" is. Nothing above this file may contain a
 * provider identifier in a conditional, and nothing below it may reach for the
 * runtime, the database or the network on its own.
 *
 * WHY EVERY PORT IS AN ARGUMENT
 * `AdapterContext` exists so that an adapter is a pure function of its inputs. A
 * test constructs one from `tests/support/index.ts`'s `testContext()`, scripts the
 * transport, and asserts on what was signed — no network, no clock, no database, no
 * environment. The alternative, a module-level client built from `Deno.env`, is
 * untestable in bun (which has no `Deno` global at all) and is what
 * `tests/architecture/testability.test.ts` fails the build over.
 *
 * WHY THE TRANSPORT PORT LIVES HERE AND NOT IN `core/http.ts`
 * `core/http.ts` is an implementation — timeout, request-level retry, limiter
 * integration — and it decorates a `Transport` to produce another `Transport`. If
 * the type lived there, every adapter would import the retry machinery just to name
 * its own dependency, and this file could not be the first one the team lands.
 * `core/http.ts` re-exports these three names, so an adapter may import them from
 * either place.
 *
 * These three shapes are pinned to `tests/support/transport.ts`, which was written
 * before this file and which other agents' tests already import. They are
 * structurally identical on purpose: a `FakeTransport` is assignable to `Transport`
 * without a cast. If a member is added here it must be added there in the same
 * change, or production and the tests compile against two different contracts.
 */

import type { Capability, ProviderDescriptor } from "./capabilities.ts";
import { authError } from "./errors.ts";
import type { ClockLike, LimiterLike, LoggerLike } from "../sync/ports.ts";
import type { ScopedRepo } from "../repo/port.ts";
import type {
  AccountSegment,
  AccountSnapshot,
  Balance,
  Environment,
  KeyPermissions,
  Execution,
  Instrument,
  Order,
  Page,
  Position,
  ProviderAccount,
  ReconciliationReport,
  SyncWindow,
  Transaction,
  VerifyResult,
} from "./types.ts";

/* ------------------------------------------------------------------ */
/* The transport port                                                  */
/* ------------------------------------------------------------------ */

/**
 * An outgoing request, as an adapter describes it.
 *
 * `query` is a bag rather than a pre-built string so that the transport can encode
 * it once, consistently, and so a test can assert on a parameter without parsing a
 * URL. `form` is separate from `body` because several exchange signing schemes sign
 * the urlencoded form byte for byte as sent: an adapter that builds the string
 * itself and a transport that re-encodes it would produce a signature over one
 * ordering and a request in another, and the provider would answer "signature
 * invalid" with no indication of which of the two was wrong.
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

/**
 * A response, already parsed.
 *
 * Header names are lower-cased by the transport, because providers are inconsistent
 * about case and `Retry-After` versus `retry-after` decided by which exchange
 * answered is not a distinction any adapter should have to encode.
 */
export interface HttpResponse<T = unknown> {
  status: number;
  headers: Record<string, string>;
  body: T;
}

/**
 * The only way anything under `integrations/` reaches the network.
 *
 * A bare callable rather than an object with a `request` method, so that the test
 * double can be both the function an adapter calls and the recorder a test asserts
 * against, and so `core/http.ts` can wrap one in another without an adapter noticing.
 */
export interface Transport {
  <T = unknown>(request: HttpRequest): Promise<HttpResponse<T>>;
}

/* ------------------------------------------------------------------ */
/* Credentials                                                         */
/* ------------------------------------------------------------------ */

/**
 * A decrypted credential set, keyed by the field names the provider's
 * `ProviderDescriptor.authFields` declared.
 *
 * A flat record of strings rather than a per-provider type because the connect
 * form, the encryption layer and the database all handle it generically: the UI
 * renders whatever `authFields` says, `core/crypto.ts` seals the whole object, and
 * only the adapter that declared the fields knows that `apiKey` and `apiSecret` mean
 * something to Binance while `token` and `accountId` mean something to MetaApi.
 * Read it with `requireCredential()` below rather than indexing it, so that a
 * missing field is an `IntegrationError` a trader can act on instead of `undefined`
 * silently signing an empty string.
 *
 * These strings are the most sensitive values in the system. They must never be
 * logged: `tests/support/observability.ts` exports `assertNoSecretsLogged()`, and
 * adapter tests use it.
 */
export type Credentials = Record<string, string>;

/* ------------------------------------------------------------------ */
/* The context                                                         */
/* ------------------------------------------------------------------ */

/**
 * Everything an adapter is allowed to depend on.
 *
 * One object rather than six parameters so that adding a port later is not a change
 * to every method signature in six providers, and so a test can write
 * `createAdapter({ ...testContext(), credentials })` and be done.
 *
 * The first five members are exactly the five `tests/support/index.ts`'s
 * `TestContext` supplies, in the same names, so that spread works. Everything after
 * them is optional, which is the property that makes an adapter test cheap: an
 * adapter that needs the database or the environment for its core read path has a
 * design problem, and the type says so.
 */
export interface AdapterContext {
  /** The only route to the network. See `Transport` above. */
  transport: Transport;
  /** Time and waiting. Never `Date.now()` directly — signatures are timestamped. */
  clock: ClockLike;
  /**
   * The provider's rate budget. An adapter calls `acquire(weight)` before each
   * request when it knows the endpoint's published weight; `core/http.ts` calls it
   * for the default case, so most adapters never touch this directly.
   */
  limiter: LimiterLike;
  /** Structured logging. Nothing here may carry a credential. */
  log: LoggerLike;
  /** Decrypted secrets for this connection, named by the descriptor's `authFields`. */
  credentials: Credentials;

  /**
   * Which of the provider's environments this connection points at.
   *
   * Defaults to `live` when absent. It is on the context rather than passed to each
   * call because it selects the base URL, and a connection does not straddle two.
   */
  environment?: Environment;
  /**
   * Overrides the provider's default base URL.
   *
   * Present for the providers that genuinely need it — a MetaApi region, a
   * self-hosted bridge, an exchange's testnet host — and, incidentally, for pointing
   * an adapter at a recorded fixture server. An adapter that ignores it will still
   * work against production, which is the safe direction for a default.
   */
  baseUrl?: string;
  /**
   * Row access already scoped to the owning trader.
   *
   * Optional, and deliberately so: reads and mappings must not need it. It exists
   * for the few adapters that must persist something of their own mid-sync — an
   * instrument cache, a per-symbol progress marker for a provider whose fills are
   * only queryable symbol by symbol — and for `sync/`, which passes its own.
   */
  repo?: ScopedRepo;
  /**
   * Cancellation, propagated to every request the adapter makes.
   *
   * An Edge Function has a wall-clock budget; when it is nearly spent the engine
   * aborts rather than being killed mid-write. `core/http.ts` forwards this to the
   * underlying request, so an adapter that uses the shared transport gets it for
   * free.
   */
  signal?: AbortSignal;
  /**
   * Correlation id for one sync run, stamped on every log line the adapter emits.
   */
  jobId?: string;
}

/* ------------------------------------------------------------------ */
/* Which account a call is about                                       */
/* ------------------------------------------------------------------ */

/**
 * The account a read applies to.
 *
 * `ProviderAccount` is assignable to this, so the sync engine passes the account it
 * already has and a test passes `{ externalId: "spot" }`. Only `externalId` is
 * required; the rest are the fields some providers need in the request itself and
 * that would otherwise have to be re-derived — MetaTrader's `login` and `server`,
 * an exchange's segment when spot and futures are different hosts, the account
 * currency when the provider will not say what a balance is denominated in.
 *
 * Deliberately not the connection: an adapter is constructed per connection and
 * called per account, because one credential set commonly sees several accounts and
 * re-signing a new client for each would multiply the request count for nothing.
 */
export interface AccountRef {
  externalId: string;
  segment?: AccountSegment;
  login?: string | null;
  server?: string | null;
  currency?: string | null;
  environment?: Environment;
}

/* ------------------------------------------------------------------ */
/* The adapter                                                         */
/* ------------------------------------------------------------------ */

/**
 * One provider, as the rest of FortaFlow sees it.
 *
 * Two required methods and a set of optional ones. The optional ones are optional
 * because the providers genuinely differ — MetaTrader has no deposits endpoint worth
 * the name, Coinbase's funding payments do not exist, Kraken's positions are only
 * meaningful on margin — and pretending otherwise would force five adapters to throw
 * "not supported" from a method the engine was told existed.
 *
 * WHICH OPTIONAL METHODS ARE ACTUALLY OPTIONAL
 * Each entity capability in `ProviderDescriptor.capabilities` obliges the
 * corresponding method here; `CAPABILITY_METHOD` below is that mapping, and
 * `providers/index.ts` checks it at registration time. So `positions` in the
 * descriptor without `fetchPositions` on the adapter fails when the function boots,
 * not three quarters of the way through a trader's first backfill. The engine never
 * probes for a method: it asks the descriptor.
 *
 * WHAT IS NOT HERE, AND WILL NOT BE
 * Nothing that writes to the trader's account. No order placement, no amendment, no
 * cancellation, no withdrawal, no transfer between wallets. FortaFlow reads history
 * and computes; it never acts. This is a product guarantee, it is what lets a trader
 * connect a key with trading rights disabled, and it is enforced by
 * `tests/architecture/testability.test.ts` rather than by this paragraph.
 */
export interface ProviderAdapter {
  /**
   * The provider's own claim about itself: id, capabilities, auth fields, rate
   * limits, pagination style, limitations.
   *
   * On the instance as well as on the module so that anything holding an adapter can
   * ask what it supports without a second lookup through the registry.
   */
  readonly descriptor: ProviderDescriptor;

  /**
   * Check a credential and discover what it can see, without persisting anything.
   *
   * The first thing that happens to a new connection, and the only place a bad
   * credential should ever surface. Returns the accounts the key exposes, the
   * permissions it holds, and the clock skew — the last because most exchanges reject
   * a signature whose timestamp drifts by more than a few seconds, and diagnosing
   * that as "signature invalid" sends whoever is debugging it to the signing code
   * instead of to the clock.
   *
   * Must throw an `IntegrationError` of kind `auth` on a rejected credential, never
   * return `ok: false` for it: the caller distinguishes "we could not reach the
   * provider" from "the provider says no" by the error kind.
   */
  verify(): Promise<VerifyResult>;

  /**
   * The accounts this credential can read, for a refresh after the first connect.
   *
   * Separate from `verify()` because a trader who opens a sub-account a month later
   * expects it to appear without re-entering a key, and because `verify()` may do
   * more work — a permission introspection, a server-time round trip — than a
   * routine account refresh should.
   */
  listAccounts(): Promise<ProviderAccount[]>;

  /**
   * The provider's clock, in milliseconds since the epoch.
   *
   * Required by the `serverTime` capability. Used to compute the skew on
   * `VerifyResult`, and by the adapters whose signing needs a provider-relative
   * timestamp rather than ours.
   */
  serverTime?(): Promise<number>;

  /**
   * What the credential is permitted to do, according to the provider.
   *
   * Required by the `permissionIntrospection` capability. Worth surfacing because a
   * key with withdrawal rights is a risk the trader took unnecessarily — FortaFlow
   * never needs it — and telling them so is more useful than silently tolerating it.
   */
  fetchPermissions?(): Promise<KeyPermissions>;

  /**
   * The tradeable symbols on this account, with the precision and contract details
   * needed to interpret a fill.
   *
   * A plain array rather than a `Page` because every provider in scope answers this
   * in one response, and a pagination loop around a call that never paginates is a
   * loop that will be wrong the first time it is exercised. Required by the
   * `instruments` capability.
   */
  fetchInstruments?(account: AccountRef): Promise<Instrument[]>;

  /**
   * Current balances per asset. Required by the `balances` capability.
   */
  fetchBalances?(account: AccountRef): Promise<Balance[]>;

  /**
   * Equity, margin and leverage as one figure set, where the provider reports the
   * account as a whole rather than asset by asset.
   *
   * Not tied to a capability: it is meaningful for a margin broker and meaningless
   * for a spot exchange, and no capability distinguishes those two cases usefully.
   */
  fetchAccountSnapshot?(account: AccountRef): Promise<AccountSnapshot>;

  /**
   * Open positions. Required by the `positions` capability.
   */
  fetchPositions?(account: AccountRef): Promise<Position[]>;

  /**
   * Currently working orders. Required by the `openOrders` capability.
   *
   * Distinct from `fetchOrders`, which reads history over a window: several providers
   * serve the working set from a different endpoint with different limits, and on
   * some of them the historical endpoint omits anything not yet terminal.
   */
  fetchOpenOrders?(account: AccountRef): Promise<Order[]>;

  /**
   * Order history over a window. Required by the `orders` capability.
   *
   * The adapter owns pagination: it reads `window.cursor`, asks the provider in
   * whatever dialect the provider speaks, and returns the next cursor with `done`
   * set when there is no more. The engine loops without knowing which of the five
   * pagination styles it is looking at, which is what lets one loop serve six
   * providers. Set `done` from the condition that actually means the end for this
   * provider — an empty batch, a short batch, an absent cursor — because several
   * return a cursor on the final page too, and treating "cursor present" as "more to
   * come" turns a finished backfill into a loop that runs until the function is
   * killed.
   */
  fetchOrders?(account: AccountRef, window: SyncWindow): Promise<Page<Order>>;

  /**
   * Fills over a window. Required by the `executions` capability.
   *
   * The most important method in this file: an execution is what FortaFlow's
   * analytics are computed from, and it is the one entity where a duplicate or a
   * missed row is visible to the trader as a wrong number rather than as an empty
   * card.
   */
  fetchExecutions?(account: AccountRef, window: SyncWindow): Promise<Page<Execution>>;

  /**
   * Everything that moved money and was not a fill: funding, fees, deposits,
   * withdrawals, internal moves, interest, rebates.
   *
   * One method for the whole `Transaction` union, and the capability that obliges it
   * is any of `transactions`, `deposits`, `withdrawals` or `fundingPayments` — those
   * are kinds within the union, not separate endpoints, and an adapter that can read
   * only some of them declares only those. Read-only throughout: this reports what
   * the provider says already happened.
   */
  fetchTransactions?(account: AccountRef, window: SyncWindow): Promise<Page<Transaction>>;

  /**
   * Compare what we stored against what the provider reports now.
   *
   * Not tied to a capability, because what can be cross-checked differs per provider
   * and a report with fewer checks is still a useful report. Never repairs anything:
   * it produces findings, and the engine decides what to re-sync.
   */
  reconcile?(account: AccountRef, window: SyncWindow): Promise<ReconciliationReport>;

  /**
   * Release anything the adapter holds open — a bridge session, a pooled token.
   *
   * Called by the engine when a job finishes, including when it failed. Must be safe
   * to call twice and must not throw: a cleanup that throws replaces the real error
   * with its own.
   */
  close?(): void | Promise<void>;
}

/* ------------------------------------------------------------------ */
/* Construction                                                        */
/* ------------------------------------------------------------------ */

/**
 * How a provider is instantiated: from a context, and from nothing else.
 *
 * Synchronous on purpose. A factory that awaited something would be a factory that
 * could fail before any capability check had run, and "which provider was that" is a
 * question the caller should not have to answer from a rejected promise. Anything an
 * adapter needs from the network — a server time, a bridge session, an instrument
 * list — is fetched lazily inside the method that needs it.
 */
export interface AdapterFactory {
  (context: AdapterContext): ProviderAdapter;
}

/**
 * A provider as `providers/index.ts` holds it: the claim, and the way to build the
 * thing that must honour it.
 *
 * The descriptor is reachable without constructing an adapter because the connect
 * form needs `authFields` before any credential exists, and building an adapter with
 * empty credentials just to read its descriptor would invite an adapter to validate
 * them in its constructor.
 */
export interface ProviderModule {
  readonly descriptor: ProviderDescriptor;
  readonly create: AdapterFactory;
}

/* ------------------------------------------------------------------ */
/* Capability to method                                                */
/* ------------------------------------------------------------------ */

/** Any member name on `ProviderAdapter`. */
export type AdapterMethod = Extract<keyof ProviderAdapter, string>;

/**
 * Which method a declared capability obliges.
 *
 * This table is the whole of the registry's validation: a descriptor is a claim, and
 * this is how the claim is checked against the object that made it. Capabilities
 * absent from the table oblige nothing — the six asset classes describe what kind of
 * market the provider reaches rather than what it can produce, `historicalBackfill`
 * and `incrementalSync` are properties of the same read methods, and `realtime` is
 * not implemented by anything in scope.
 *
 * Four capabilities map to one method: `transactions` and the three kinds within it.
 * They are kinds of the `Transaction` union and not separate endpoints, so an adapter
 * that reads only deposits declares only `deposits` and filters — which the engine
 * relies on when it decides whether a "no funding rows" result is a gap or a
 * provider that never had any.
 */
export const CAPABILITY_METHOD = {
  orders: "fetchOrders",
  openOrders: "fetchOpenOrders",
  executions: "fetchExecutions",
  positions: "fetchPositions",
  balances: "fetchBalances",
  transactions: "fetchTransactions",
  deposits: "fetchTransactions",
  withdrawals: "fetchTransactions",
  fundingPayments: "fetchTransactions",
  instruments: "fetchInstruments",
  serverTime: "serverTime",
  permissionIntrospection: "fetchPermissions",
} as const satisfies Partial<Record<Capability, AdapterMethod>>;

/** The method a capability obliges, or undefined when it obliges none. */
export const methodFor = (capability: Capability): AdapterMethod | undefined =>
  (CAPABILITY_METHOD as Partial<Record<Capability, AdapterMethod>>)[capability];

/**
 * Whether this adapter can actually serve a capability: declared *and* implemented.
 *
 * The engine normally trusts the descriptor, because `providers/index.ts` proved the
 * two agree at boot. This exists for the paths that hold an adapter built by
 * something other than the registry — a test, a one-off script — where the proof has
 * not run.
 */
export function canServe(adapter: ProviderAdapter, capability: Capability): boolean {
  if (!adapter.descriptor.capabilities.includes(capability)) return false;
  const method = methodFor(capability);
  if (!method) return true;
  return typeof (adapter as unknown as Record<string, unknown>)[method] === "function";
}

/* ------------------------------------------------------------------ */
/* Reading credentials                                                 */
/* ------------------------------------------------------------------ */

/**
 * A required credential field, or an `auth` error naming what is missing.
 *
 * Indexing `credentials` directly yields `string | undefined` under
 * `noUncheckedIndexedAccess`, and the tempting fix — `credentials.apiSecret ?? ""` —
 * signs the request with an empty secret. The provider then answers "signature
 * invalid", which sends whoever is debugging it to the signing code when the actual
 * fault is a field the connect form never collected. Failing here instead names the
 * field, and does it as an `auth` error so the connection is marked as needing the
 * trader's attention rather than retried forever.
 *
 * Trims, because a key pasted from a provider's dashboard commonly arrives with a
 * trailing newline, and treats whitespace-only as absent for the same reason.
 */
export function requireCredential(context: AdapterContext, field: string): string {
  const value = context.credentials[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw authError(
      `This connection is missing its ${field}. Reconnect the account and enter it again.`,
      { retryable: false },
    );
  }
  return value.trim();
}

/** An optional credential field, trimmed, or undefined when absent or blank. */
export function optionalCredential(context: AdapterContext, field: string): string | undefined {
  const value = context.credentials[field];
  if (typeof value !== "string" || value.trim() === "") return undefined;
  return value.trim();
}

/**
 * The environment a context points at, defaulting to `live`.
 *
 * A function rather than `context.environment ?? "live"` at each call site because
 * every adapter selects its base URL from this, and one of them defaulting the other
 * way would send a trader's real credential to a testnet — or, far worse, a testnet
 * credential nowhere while reporting success.
 */
export const environmentOf = (context: AdapterContext): Environment =>
  context.environment ?? "live";
