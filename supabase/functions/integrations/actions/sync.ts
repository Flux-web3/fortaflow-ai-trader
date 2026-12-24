/**
 * The four actions that move history: queue a sync, watch it, run the queue, audit the
 * result.
 *
 * WHY THIS FILE IS THIN AND SAYS SO
 * The queue is in `sync/jobs.ts`, the paging loop is in `sync/engine.ts`, the audit is in
 * `sync/reconcile.ts`, and the composition root that hands any of them a live provider is
 * in `runtime.ts`. None of those may be reimplemented here even slightly. What is left is
 * the part none of them can do: turn an untrusted JSON body into their inputs, and turn
 * their outputs into the exact shape `src/lib/services/integrationService.ts` was frozen
 * against. Every function below is one of those two translations and nothing else, which
 * is why the comments are longer than the code.
 *
 * THE ONE PIECE OF REAL LOGIC, AND WHY IT LIVES HERE
 * `sync` resolves a capability scope per account before it enqueues. It has to: the engine
 * treats `request.scope` as the closed set of capabilities it may fetch — `asked.has(...)`
 * in `sync/engine.ts` — so a job row with a null scope reaches the engine as `[]` and syncs
 * nothing but the account balance, reporting success. That failure is invisible: the job
 * goes green, the connection says synced, and no trade was ever imported. Resolving the
 * scope at enqueue time is what stops it, and it can only be done here because it needs
 * the provider descriptor and the account row together.
 *
 * WHAT THESE HANDLERS DELIBERATELY DO NOT DO
 * They never read `provider_connections` directly — `loadConnection` in `runtime.ts` is the
 * tenancy boundary and it is the only route. They never touch a credential: `sync` inserts
 * a queue row and does not decrypt anything, because a queue insert has no business holding
 * a decrypted key and the worker will read it later anyway. They never clear a cursor:
 * `mode: "initial"` already means "reach back to the horizon again" in `planWindow`, so a
 * backfill is requested by naming a mode rather than by deleting the record of what has
 * already been written.
 */

import type { Capability } from "../core/capabilities.ts";
import { authError, badRequest, isIntegrationError } from "../core/errors.ts";
import type { ReconciliationCheck, SyncWindow } from "../core/types.ts";
import { providers } from "../providers/index.ts";
import type { Row } from "../repo/port.ts";
import type { RuntimeContext } from "../runtime.ts";
import {
  accountRefOf,
  defaultScope,
  engineFor,
  limiterFor,
  loadAccount,
  loadAccounts,
  loadLiveConnection,
  openAdapter,
} from "../runtime.ts";
import { RESYNC_OVERLAP_DAYS, planWindow, type SyncMode } from "../sync/cursor.ts";
import type { PublicSyncJob, RunSync, SyncRequest } from "../sync/jobs.ts";
import { DEFAULT_MAX_JOBS, enqueueSync, listJobs, runJobs } from "../sync/jobs.ts";
import { systemClock } from "../sync/ports.ts";
import { reconcileAccount, summarise } from "../sync/reconcile.ts";
import { optionalCount, optionalString, optionalStrings, requireString } from "./validate.ts";

/**
 * What these handlers need, declared structurally rather than imported from `index.ts`.
 *
 * `RouteContext` satisfies this by shape, so nothing imports the router and there is no
 * cycle — the same technique `runtime.ts` uses for `RuntimeContext` and `sync/jobs.ts`
 * uses for `RunSync`. `body` is added because `RuntimeContext` describes what it takes to
 * reach a provider and a handler additionally has a request to read.
 *
 * `request` is deliberately absent even though the router has one. The only thing worth
 * taking from it is `signal`, and wiring a browser's abort into `run-jobs` would mean a
 * trader navigating away mid-tick cancels a queue drain that also serves other traders.
 * The tick is bounded by `config.budgetMs` instead, which is a decision this deployment
 * made rather than one a client makes for it.
 */
export interface ActionContext extends RuntimeContext {
  body: Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/* Wire types                                                          */
/* ------------------------------------------------------------------ */

/**
 * The three response shapes, mirroring the frozen wire types in
 * `src/lib/types/index.ts` and `src/lib/services/integrationService.ts`.
 *
 * Redeclared rather than imported for the reason `PublicSyncJob` is redeclared in
 * `sync/jobs.ts`: `src/**` compiles under a tsconfig this Edge Function cannot pull in.
 * The duplication is the price of the boundary, and it is checked by the fact that both
 * sides are read by whoever changes either.
 */
export interface SyncEnqueued {
  jobId: string;
  /** Loose `string` on the wire, and a `JobStatus` in practice. */
  status: string;
  queued: true;
}

/** One thing the audit compared, as the browser reads it. */
export interface PublicReconciliationFinding {
  area: string;
  severity: "info" | "warning" | "problem";
  detail: string;
  expected: number | null;
  actual: number | null;
  asset?: string;
}

/**
 * The audit as the browser reads it — the wire projection of the engine's own report.
 *
 * `core/types.ts` has a `ReconciliationReport` too and it is a different type on purpose.
 * The engine's carries `accountExternalId` (the provider's handle on the account) and a
 * `SyncWindow` whose `cursor` is an opaque adapter-owned token, and neither belongs in a
 * browser: one is a provider-side identifier and the other is a provider payload. So this
 * shape names our own `accountId`, states the period as two instants, and stops there.
 */
export interface PublicReconciliationReport {
  connectionId: string;
  accountId: string | null;
  checkedAt: string;
  window: { from: string; to: string };
  ok: boolean;
  summary: string;
  findings: PublicReconciliationFinding[];
}

/* ------------------------------------------------------------------ */
/* Reading the request                                                 */
/* ------------------------------------------------------------------ */

const SYNC_MODES: readonly string[] = ["initial", "incremental", "reconcile"];

/**
 * The requested mode, defaulting to `incremental`.
 *
 * Refused rather than coerced when unknown, because the mode decides which period the
 * engine reads: a typo silently falling back to `incremental` would turn a trader's
 * deliberate "backfill it all again" into "read the last three days" and report success.
 * The default is `incremental` because it is the safe one — it re-reads a short overlap and
 * cannot cost two years of provider calls by accident.
 */
function readMode(body: Record<string, unknown>): SyncMode {
  const value = optionalString(body, "mode");
  if (value === undefined) return "incremental";
  if (SYNC_MODES.includes(value)) return value as SyncMode;
  throw badRequest(`"${value}" is not a sync mode. Use initial, incremental or reconcile.`);
}

/**
 * One account by id, proven to hang off the named connection.
 *
 * `loadAccount` already proves the account is the caller's. It does not prove it belongs to
 * *this* connection, and a trader with two connections to the same exchange has ids that
 * are both theirs — so without this check a request pairing account A with connection B
 * would enqueue a job that reads A's history using B's credential. `runtime.ts` names that
 * exact hazard in `loadAccount`'s comment: it either fails confusingly or, worse, succeeds.
 */
async function accountOfConnection(
  ctx: ActionContext,
  connectionId: string,
  accountId: string,
): Promise<Row> {
  const { account } = await loadAccount(ctx, accountId);
  if (String(account["connection_id"] ?? "") !== connectionId) {
    throw badRequest("That account is not part of that connection.");
  }
  return account;
}

/**
 * Which capabilities a job may fetch: what this account can do, narrowed to what was asked.
 *
 * `defaultScope` has already intersected the descriptor's capabilities with the account's
 * and dropped everything a sync cannot fetch, so the requested list only ever narrows. It
 * narrows by membership rather than by validation, which is what `optionalStrings` in
 * `validate.ts` says it is for: an unrecognised capability name simply matches nothing,
 * and no name in this file is ever compared against a provider.
 */
function resolveScope(
  descriptor: { capabilities: readonly Capability[] },
  account: Row,
  asked: readonly string[] | undefined,
): Capability[] {
  const available = defaultScope(descriptor as Parameters<typeof defaultScope>[0], account);
  if (asked === undefined) return available;
  const wanted = new Set(asked);
  return available.filter((capability) => wanted.has(capability));
}

/* ------------------------------------------------------------------ */
/* sync                                                               */
/* ------------------------------------------------------------------ */

/**
 * Queue a sync and return immediately.
 *
 * WHY IT DOES NOT RUN THE SYNC
 * An initial backfill is up to two years of executions across every capability, per
 * account. That does not finish inside an HTTP request on any platform, and an endpoint
 * that tried would be killed having done most of the work and reported none of it. So the
 * contract is `{ jobId, status, queued: true }` and the browser polls `sync-status`.
 *
 * WHAT `jobId` MEANS WHEN THERE ARE SEVERAL ACCOUNTS
 * One job per account, and the id returned is the first — the oldest account, because
 * `loadAccounts` orders by creation for a stable render. It has to be per account: the
 * scope is resolved from the account's own capabilities, and one row cannot carry three
 * different scopes. So the returned id is a representative, not the whole truth, and the
 * UI is built for that — `useSyncJobs` polls `sync-status` by `connectionId` precisely
 * because one credential grant can produce a job per account.
 *
 * WHY NOTHING IS DECRYPTED HERE
 * Enqueuing is three column writes. Opening an adapter to check the credential first would
 * import the keyring, decrypt a key and make a provider call on a path whose whole purpose
 * is to return in milliseconds — and a revoked key would still have to be discovered by the
 * worker, so the check would buy nothing it does not already do. The descriptor comes from
 * the registry by provider id, which needs no secret.
 */
export const syncAction = async (ctx: ActionContext): Promise<SyncEnqueued> => {
  const connectionId = requireString(ctx.body, "connectionId");
  const requestedAccountId = optionalString(ctx.body, "accountId");
  const mode = readMode(ctx.body);
  const asked = optionalStrings(ctx.body, "scope");

  const connection = await loadLiveConnection(ctx, connectionId);
  const descriptor = providers.descriptor(String(connection["provider_id"] ?? ""));

  // An absent `accountId` means every account under the connection — the connection page
  // sends exactly that, and the connect wizard sends one request per account instead.
  const accounts =
    requestedAccountId === undefined
      ? await loadAccounts(ctx, connectionId)
      : [await accountOfConnection(ctx, connectionId, requestedAccountId)];

  if (accounts.length === 0) {
    throw badRequest("That connection has no accounts yet. Reconnect it to add one.");
  }

  const planned = accounts.map((account) => ({
    account,
    scope: resolveScope(descriptor, account, asked),
  }));

  // Only when the trader narrowed the scope themselves. An empty resolved scope with no
  // request behind it is legitimate — an account whose provider serves only a balance still
  // has a balance worth refreshing — but an empty one after an explicit ask means every
  // name in it was wrong, and queueing six jobs that will each import nothing while
  // reporting success is the worst available answer.
  if (asked !== undefined && planned.every((entry) => entry.scope.length === 0)) {
    throw badRequest("None of the requested data types are available on these accounts.");
  }

  let primary: SyncEnqueued | undefined;
  for (const entry of planned) {
    const queued = await enqueueSync({
      repo: ctx.repo,
      userId: ctx.caller.userId,
      connectionId,
      accountId: String(entry.account["id"] ?? ""),
      mode,
      scope: entry.scope,
      clock: systemClock,
    });
    primary ??= queued;
  }

  ctx.log.info("queued a sync", { connectionId, mode, jobs: planned.length });

  if (primary === undefined) {
    // Unreachable: `planned` mirrors `accounts`, which was proven non-empty above. Written
    // as a throw rather than a non-null assertion because an assertion would still compile
    // if that proof were ever removed, and this will not.
    throw badRequest("That connection has no accounts yet. Reconnect it to add one.");
  }
  return primary;
};

/* ------------------------------------------------------------------ */
/* sync-status                                                        */
/* ------------------------------------------------------------------ */

/**
 * The jobs for a connection, or one job by id.
 *
 * WHY THERE IS NO `loadConnection` CALL
 * `listJobs` reads through `repo.scoped(userId)` and additionally filters `user_id`, so a
 * `connectionId` belonging to someone else returns an empty list rather than anything at
 * all. Validating the connection first would add a round trip to the request the UI repeats
 * every 2.5 seconds while a spinner is up, and would replace "no jobs" with "that connection
 * does not exist" — which is a worse answer for a poll that races a deletion.
 *
 * Both filters are optional and may both be absent, which asks for every job the caller
 * owns. That is the trader's own data, so there is nothing to refuse.
 */
export const syncStatusAction = async (ctx: ActionContext): Promise<{ jobs: PublicSyncJob[] }> => {
  const connectionId = optionalString(ctx.body, "connectionId");
  const jobId = optionalString(ctx.body, "jobId");

  const jobs = await listJobs({
    repo: ctx.repo,
    userId: ctx.caller.userId,
    ...(connectionId === undefined ? {} : { connectionId }),
    ...(jobId === undefined ? {} : { jobId }),
  });

  return { jobs };
};

/* ------------------------------------------------------------------ */
/* run-jobs: the two credentials                                       */
/* ------------------------------------------------------------------ */

/**
 * The header an unattended scheduler puts `RUN_JOBS_SECRET` in.
 *
 * WHY NOT `Authorization`, WHICH IS WHERE A SHARED SECRET BELONGS
 * Two reasons, and the second is the one that decides it.
 *
 * This function is deployed with `verify_jwt` at its default of on — `supabase/config.toml`
 * turns it off for `connector` and for nothing else — so the platform gateway validates
 * `Authorization` as a JWT signed by this project *before* any of this code runs. A shared
 * secret there is a 401 from the gateway, and the only way to change that is to disable
 * JWT verification for every action this function answers. That is a far larger hole than
 * the one being closed.
 *
 * The deciding reason is that a secret sharing a header with the user credential cannot be
 * told apart from it. `Authorization: Bearer <blob>` that fails the constant-time compare
 * is either a wrong secret — which must be rejected outright — or a perfectly good user
 * JWT, which must fall through to `identify()`. Every rule for distinguishing them is a
 * guess about the shape of a credential, and the failure mode of guessing wrong is that a
 * wrong secret gets downgraded to user scope instead of being refused. A separate header
 * makes the caller declare which credential they are presenting, so "invalid secret" and
 * "not a secret at all" are different states rather than an inference.
 *
 * A third property falls out of it for free: this name is absent from
 * `access-control-allow-headers` in `index.ts`, so a browser cannot send it cross-origin at
 * all. The preflight refuses it before the request is made.
 */
export const RUN_JOBS_SECRET_HEADER = "x-run-jobs-secret";

/**
 * What a request offered as the scheduler credential.
 *
 * Three states rather than a boolean, because collapsing them is the bug. "Offered nothing"
 * has to reach the user-JWT path and "offered something wrong" must not, and a function
 * returning `false` for both invites a caller to treat the wrong secret as an anonymous
 * request and hand it whatever an anonymous request gets.
 */
export type SchedulerCredential = "absent" | "verified" | "rejected";

/** The SHA-256 digest of a string, as bytes. */
const digestOf = async (value: string): Promise<Uint8Array> =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));

/**
 * Whether two byte strings are equal, in time that does not depend on where they differ.
 *
 * `a === b` on a secret returns as soon as it finds a mismatched character, so the time it
 * takes is a measurement of how many leading characters were right. That is enough to
 * recover a secret one character at a time over enough requests, which is why a plain
 * `===` on a shared secret is a finding rather than a style preference. Accumulating the
 * XOR of every byte and testing the accumulator once reads the whole input regardless.
 */
const constantTimeEqual = (a: Uint8Array, b: Uint8Array): boolean => {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    // `noUncheckedIndexedAccess` types these as possibly undefined. `index` is bounded by
    // `a.length` and the lengths are already known equal, so the coalesce is a type
    // obligation rather than a reachable branch.
    difference |= (a[index] ?? 0) ^ (b[index] ?? 0);
  }
  return difference === 0;
};

/**
 * Classify the scheduler credential a request presented, without leaking either secret.
 *
 * Both sides are hashed before they are compared, so the comparison is over two 32-byte
 * digests and its duration cannot depend on the length of the presented value either. The
 * length check inside `constantTimeEqual` is therefore unreachable for real inputs — it is
 * there so the helper is safe if it is ever reused on raw values.
 *
 * `expected` unset means this deployment has no scheduler, and the answer is `"rejected"`,
 * not `"absent"`: a missing secret must never make the global path open to anyone who
 * guesses the header name. `index.ts` logs the misconfiguration by name when this happens;
 * the response is the same rejection a wrong secret gets, so the reply cannot be used to
 * find out whether the variable is set.
 *
 * Neither the presented value nor the expected one is returned, thrown, logged or placed in
 * a message anywhere in this function. The only thing that escapes it is one of three
 * string literals.
 */
export async function classifySchedulerCredential(
  presented: string | null | undefined,
  expected: string | null | undefined,
): Promise<SchedulerCredential> {
  const offered = (presented ?? "").trim();
  if (offered === "") return "absent";

  const secret = (expected ?? "").trim();
  if (secret === "") return "rejected";

  return constantTimeEqual(await digestOf(offered), await digestOf(secret))
    ? "verified"
    : "rejected";
}

/* ------------------------------------------------------------------ */
/* run-jobs                                                           */
/* ------------------------------------------------------------------ */

/**
 * The most jobs one tick may lease, however large a `max` the caller sends.
 *
 * Derived from the worker's own default rather than picked, so the two cannot drift: a
 * deployment that raises `DEFAULT_MAX_JOBS` raises the ceiling with it. Four times is the
 * judgement — enough headroom for a cron catching up after an outage, small enough that a
 * tick which claims its full allowance and then runs out of budget releases a handful of
 * leases rather than the deployment's whole queue.
 *
 * The ceiling is the point of the parameter. `max` arrives from a browser, and `run-jobs`
 * is called by one without a value at all; an unbounded number would let a single request
 * lease every queued job in the deployment, be killed by the wall clock, and leave all of
 * them locked for a full lease. `optionalCount` clamps rather than refusing, so a caller
 * asking for a thousand gets twenty and a working response.
 */
export const MAX_TICK_JOBS = DEFAULT_MAX_JOBS * 4;

/**
 * What `run-jobs` needs beyond an `ActionContext`: which of the two credentials got it in.
 *
 * Declared here rather than on `RouteContext`'s shape for every action, because it is not
 * every action's business — `run-jobs` is the only route that accepts a credential which
 * belongs to no trader, and the router enforces that. `request` stays out for the reason
 * `ActionContext` documents: the header has already been read and classified by the time a
 * handler runs, so the handler needs the verdict, not the request.
 */
export interface RunJobsContext extends ActionContext {
  /**
   * True only when the router verified `RUN_JOBS_SECRET` against
   * `RUN_JOBS_SECRET_HEADER`, which is the one case where this tick may drain the whole
   * deployment's queue.
   *
   * Optional, and absent means user scope. That direction is deliberate: an optional
   * boolean that has to be present-and-true to widen a privilege cannot be widened by
   * forgetting to set it.
   */
  unattended?: boolean;
}

/**
 * A `RuntimeContext` for one trader, built from this invocation's ports.
 *
 * THIS IS THE RE-ENTRY THAT KEEPS THE UNSCOPED REACH AT THE QUEUE.
 * `runJobs` claims rows across every trader — it must, a cron tick has no single owner —
 * and then calls `runSync` with the `user_id` off each row. `engineFor` closes over
 * `ctx.caller.userId` and resolves the account through `repo.scoped(...)`, so handing it
 * *this* caller's context would make every job belonging to anyone else resolve to "that
 * account does not exist". Rebuilding the context per job's own user id is therefore both
 * the correctness fix and the tenancy boundary: the service handle stops at the queue and
 * every read of a trader's data is filtered by the id their job row carries.
 *
 * `transportFor` is wrapped in an arrow rather than copied, so an implementation that
 * depends on its receiver keeps it. Spreading the context would silently unbind it.
 */
const contextForUser = (ctx: ActionContext, userId: string): RuntimeContext => ({
  caller: { userId },
  config: ctx.config,
  repo: ctx.repo,
  log: ctx.log,
  transportFor: (options) => ctx.transportFor(options),
});

/**
 * One worker tick: claim what is runnable, run it, report what is left.
 *
 * WHY THIS IS SAFE TO CALL CONCURRENTLY
 * It is called two ways at once by design — `pg_cron` on a schedule, and the browser every
 * 2.5 seconds while a trader watches a spinner, because the gap to the next scheduled run
 * is dead time in front of them. Both land in `ServiceRepo.claimJobs`, which takes a lease
 * instead of reading and then updating, so two ticks cannot both take one job. Nothing in
 * this handler needs to serialise anything.
 *
 * WHY THE DEADLINE IS SET FROM CONFIG AND NOT LEFT OFF
 * `runJobs` starts no further job once `deadlineAt` passes and releases the leases it is
 * still holding. Without it the tick would keep starting backfills until the platform killed
 * the invocation mid-write, which leaves a lease held and a cursor unadvanced — the trader
 * sees a connection stuck at "syncing" until the lease expires. `budgetMs` is measured from
 * here rather than from the start of the invocation; the identity check and body parse ahead
 * of this are milliseconds, and the budget is already set well inside the platform's limit.
 *
 * `failed` is dropped from the response because the frozen contract is two numbers, and a
 * failed job's own sentence is already on the job row for `sync-status` to return. It is
 * logged instead, so a tick that ran five jobs and failed all five is visible without the
 * browser having to notice.
 */
export const runJobsAction = async (
  ctx: RunJobsContext,
): Promise<{ ran: number; remaining: number }> => {
  const max = optionalCount(ctx.body, "max", MAX_TICK_JOBS) ?? DEFAULT_MAX_JOBS;

  // WHICH SLICE OF THE QUEUE THIS TICK MAY DRAIN.
  //
  // This one expression is the authorization fix. It reads the *credential* the router
  // verified and never the body: a `userId` a client could send would be the same
  // cross-tenant hole with an extra field, and `max` above is the only thing here that a
  // request is allowed to influence.
  //
  // It fails closed by construction. Global scope needs `unattended` to be exactly `true`,
  // which only the verified-secret branch in `index.ts` produces; every other value —
  // false, absent, a future refactor that forgets to set it — lands on the caller's own id.
  // The opposite default would mean a bug in the router silently restores the hole.
  const userId = ctx.unattended === true ? undefined : ctx.caller.userId;

  // Belt and braces on the same expression. `identify()` only ever returns a verified uuid,
  // so this is unreachable today; it exists so that a context arriving with neither a
  // credential nor `unattended` is refused rather than scoped to the empty string, which
  // Postgres would either reject as a bad uuid or — if the predicate were ever loosened —
  // treat as "no filter".
  if (userId !== undefined && userId.trim() === "") {
    throw authError("You need to be signed in to do this.", { retryable: false });
  }

  // One engine per trader per tick, not one per job: a trader with four accounts has four
  // jobs, and rebuilding the composition root for each would re-import the keyring four
  // times for the same connection.
  const engines = new Map<string, RunSync>();
  const runSync: RunSync = (request: SyncRequest) => {
    let engine = engines.get(request.userId);
    if (engine === undefined) {
      engine = engineFor(contextForUser(ctx, request.userId));
      engines.set(request.userId, engine);
    }
    return engine(request);
  };

  const { ran, remaining, failed } = await runJobs({
    repo: ctx.repo,
    clock: systemClock,
    runSync,
    max,
    log: ctx.log,
    deadlineAt: systemClock.now() + ctx.config.budgetMs,
    // Spread rather than assigned, so the key is absent instead of explicitly undefined
    // under `exactOptionalPropertyTypes`. Same idiom as `integrationService.runJobs`.
    ...(userId === undefined ? {} : { userId }),
  });

  if (failed > 0) {
    ctx.log.warn("a worker tick finished with failed jobs", { ran, failed, remaining });
  }

  return { ran, remaining };
};

/* ------------------------------------------------------------------ */
/* reconcile                                                          */
/* ------------------------------------------------------------------ */

/**
 * The period an audit compares.
 *
 * `planWindow` owns every window decision in this system and this is not the place to grow
 * a second one, so the recent window is expressed by bounding the horizon rather than by
 * subtracting days from a date here. With `firstSyncDays` set to the resync overlap, both
 * of `planWindow`'s branches yield the same short period, which is what `mode: "reconcile"`
 * means: comparing two years of history on every audit would cost more than the sync it is
 * checking, and a discrepancy is both most likely and still fixable in the recent window.
 *
 * The provider's declared horizon still wins when it is shorter. Asking a venue for a
 * period it does not serve returns an error or, on several of them, a silently empty page —
 * which an audit would read as "the provider has no trades" and report as missing history.
 *
 * `state` is undefined on purpose. A cursor is per capability and an audit spans several, so
 * there is no single stored position to plan from; bounding the horizon makes the answer the
 * same either way and avoids guessing which capability speaks for the account.
 */
function reconcileWindow(historyHorizonDays: number): SyncWindow {
  const planned = planWindow({
    mode: "reconcile",
    state: undefined,
    clock: systemClock,
    horizonDays: historyHorizonDays,
    firstSyncDays: RESYNC_OVERLAP_DAYS,
  });
  return { from: planned.from, to: planned.to, mode: "reconcile" };
}

/**
 * The engine's four-way check status as the wire's three-way severity.
 *
 * `skipped` folds into `info` beside `ok`, which is the only honest place for it: a
 * capability the provider does not serve was not checked, and rendering that as a warning
 * would put a permanent amber row on the card of every trader whose exchange has no funding
 * payments. `mismatch` is the only status that becomes `problem`, matching the engine's own
 * rule that warnings do not fail a report.
 */
const SEVERITY: Record<ReconciliationCheck["status"], PublicReconciliationFinding["severity"]> = {
  ok: "info",
  skipped: "info",
  warning: "warning",
  mismatch: "problem",
};

/**
 * A check name as a label a trader recognises.
 *
 * Mechanical rather than a lookup table, for the reason `withServerSecrets` gives for the
 * same choice: a table keyed by name would be the first place a provider's vocabulary leaked
 * into shared code, and `reconcileAccount` splices in whatever names `adapter.reconcile()`
 * returns. So `missing-trades` becomes `Missing trades` and an unknown name still reads as
 * words instead of as an identifier.
 */
const humanArea = (name: string): string => {
  const spaced = name.replace(/[-_]+/g, " ").trim();
  if (spaced === "") return "Check";
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
};

/**
 * One check as one finding.
 *
 * `expected` and `actual` pass through unchanged because they are what makes a finding
 * actionable — "expected 412 fills, found 409" tells a trader something that "a problem was
 * found in fills" does not. The engine already sets both or neither, which the panel relies
 * on when it renders the gap between them.
 *
 * `count` is left off. The wire declares it optional, the engine has no such number, and
 * inventing one — the row count, say, or `actual` again — would put a figure a trader might
 * act on next to two that mean something specific. Nothing in the UI reads it.
 */
const projectFinding = (check: ReconciliationCheck): PublicReconciliationFinding => ({
  area: humanArea(check.name),
  severity: SEVERITY[check.status],
  detail: check.detail,
  expected: check.expected,
  actual: check.actual,
  ...(typeof check.asset === "string" && check.asset !== "" ? { asset: check.asset } : {}),
});

/** Release the adapter. A cleanup that throws would hide the result it was cleaning up after. */
async function closeQuietly(
  adapter: { close?: () => void | Promise<void> },
  log: ActionContext["log"],
): Promise<void> {
  try {
    await adapter.close?.();
  } catch {
    log.warn("an adapter failed to close after a reconciliation");
  }
}

/**
 * Compare what we stored against what the provider says today.
 *
 * WHY ONE ADAPTER SERVES EVERY ACCOUNT
 * The accounts under a connection share one credential by definition, so opening an adapter
 * per account would decrypt the same key several times and — because `limiterFor` caches per
 * provider, not per connection — gain nothing on rate limiting either. One adapter, closed
 * once, in a `finally` that runs whether or not a check threw.
 *
 * WHY AN ABSENT `accountId` AUDITS THE WHOLE CONNECTION
 * The connection page never sends one, and the wire type's `accountId: string | null` is
 * shaped for exactly that. The checks from every account are merged into one list and
 * `summarise` — exported from the reconciler for this — writes the sentence over the merged
 * set, so the report is one report rather than a silent audit of only the first account.
 *
 * WHY A FAILING ACCOUNT BECOMES A FINDING RATHER THAN AN ERROR
 * One broken account must not cost a trader the audit of the two beside it, which is the
 * same requirement the worker tick honours per job. So a throw from one account is recorded
 * as a `mismatch` check and the loop continues. The exception is when *every* account
 * failed: that is a fact about the connection — a revoked key fails all three — and
 * reporting it as findings would bury "reconnect this account" inside a panel of problems
 * instead of raising the auth error that names the fix. Only an `IntegrationError`'s message
 * is repeated, because those are written for a trader; anything else gets a sentence from
 * here, and the value itself never reaches the response.
 */
export const reconcileAction = async (
  ctx: ActionContext,
): Promise<{ report: PublicReconciliationReport }> => {
  const connectionId = requireString(ctx.body, "connectionId");
  const requestedAccountId = optionalString(ctx.body, "accountId");

  const connection = await loadLiveConnection(ctx, connectionId);
  const accounts =
    requestedAccountId === undefined
      ? await loadAccounts(ctx, connectionId)
      : [await accountOfConnection(ctx, connectionId, requestedAccountId)];

  if (accounts.length === 0) {
    throw badRequest("That connection has no accounts to check yet.");
  }

  const repo = ctx.repo.scoped(ctx.caller.userId);
  const limiter = limiterFor(String(connection["provider_id"] ?? ""), ctx.log);
  const adapter = await openAdapter(ctx, { connection });

  const checks: ReconciliationCheck[] = [];
  let failures = 0;
  let firstFailure: unknown;

  try {
    const window = reconcileWindow(adapter.descriptor.historyHorizonDays);

    for (const account of accounts) {
      try {
        const report = await reconcileAccount({
          adapter,
          repo,
          accountId: String(account["id"] ?? ""),
          account: accountRefOf(account),
          window,
          clock: systemClock,
          limiter,
          connectionId,
          log: ctx.log,
        });
        checks.push(...report.checks);
      } catch (thrown) {
        failures += 1;
        firstFailure ??= thrown;
        ctx.log.warn("an account could not be reconciled", {
          connectionId,
          kind: isIntegrationError(thrown) ? thrown.kind : "unknown",
        });
        checks.push({
          name: "provider-read",
          status: "mismatch",
          detail: isIntegrationError(thrown)
            ? thrown.message
            : "This account could not be checked against the provider. Support has the details.",
          expected: null,
          actual: null,
        });
      }
    }

    if (failures === accounts.length) throw firstFailure;

    return {
      report: {
        connectionId,
        accountId: requestedAccountId ?? null,
        checkedAt: systemClock.iso(),
        window: { from: window.from, to: window.to },
        // The engine's own rule, recomputed over the merged set so a single-account report
        // and a connection-wide one cannot disagree about what counts as clean.
        ok: checks.every((check) => check.status !== "mismatch"),
        summary: summarise(checks),
        findings: checks.map(projectFinding),
      },
    };
  } finally {
    await closeQuietly(adapter, ctx.log);
  }
};
