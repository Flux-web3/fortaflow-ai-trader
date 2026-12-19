import { getSupabase, isSupabaseConfigured } from "@/lib/supabase/client";
import { managedConnectionFromRow, type ManagedConnection } from "@/lib/integrations/managedMt";
import type {
  IntegrationDataset,
  IntegrationErrorKind,
  ProviderCapability,
  PublicAccount,
  PublicBalance,
  PublicConnection,
  PublicDescriptor,
  PublicPosition,
  PublicSyncJob,
  ReconciliationReport,
  SyncMode,
} from "@/lib/types";

/**
 * The browser's client for the `integrations` Edge Function.
 *
 * Everything here goes through one function call. That is a deliberate difference
 * from brokerService, which reads `broker_connections` straight out of Postgres
 * through RLS and only routes provider work through its function. The reason is
 * timing rather than principle: the provider tables are being finalised as this is
 * written, and a page built on a guessed table name is a page that renders an
 * error. The seam for the direct read is marked in `connections()` below, and when
 * it is taken nothing above this file changes.
 *
 * WHY NO CREDENTIAL EVER COMES BACK THROUGH HERE
 * `connect` is the only method that carries a secret, it carries it exactly once,
 * and the function never echoes it. Nothing in this file writes a credential to a
 * query key, a URL, storage, or a log — not truncated, not at debug level. A
 * four-character prefix of an API key is still four characters of an API key, and
 * an exchange key pair with read access is enough to reconstruct someone's entire
 * position book. The callers are expected to clear their form state the moment
 * `connect` resolves; see `src/components/integrations/CredentialForm.tsx`.
 *
 * WHY THE ERROR HANDLING IS THIS ELABORATE
 * supabase-js does not read the body of a non-2xx function response. `error.message`
 * on a FunctionsHttpError is the literal string "Edge Function returned a non-2xx
 * status code", which tells a trader with a key that lacks futures permission
 * nothing whatsoever. The sentence is in the body, and the body is only reachable
 * through `error.context`. On top of that the integrations contract returns `kind`
 * and `retryable` alongside the sentence, and the UI's retry affordance is driven
 * by them — so this file digs all three out and rethrows an IntegrationError
 * rather than a bare Error.
 */

/**
 * A failure with enough structure for the UI to decide what to offer.
 *
 * `retryable` is not cosmetic. A rate limit or a provider outage will succeed on a
 * second attempt and should show a retry button; a wrong API key never will, and
 * showing one there teaches people to press it instead of fixing the key.
 */
export class IntegrationError extends Error {
  readonly kind: IntegrationErrorKind;
  readonly retryable: boolean;

  constructor(message: string, kind: IntegrationErrorKind = "unknown", retryable = false) {
    super(message);
    this.name = "IntegrationError";
    this.kind = kind;
    this.retryable = retryable;
  }
}

/** Narrow an unknown `kind` off the wire without trusting it. */
const errorKinds: readonly IntegrationErrorKind[] = [
  "auth",
  "permission",
  "rateLimit",
  "network",
  "timeout",
  "providerDown",
  "badRequest",
  "notSupported",
  "dataIntegrity",
  "unknown",
];

const asKind = (value: unknown): IntegrationErrorKind =>
  typeof value === "string" && (errorKinds as readonly string[]).includes(value)
    ? (value as IntegrationErrorKind)
    : "unknown";

/** The flat `{ error, kind, retryable }` body the wire contract documents. */
interface WireFailure {
  error?: unknown;
  kind?: unknown;
  retryable?: unknown;
}

/**
 * Read a failure out of a parsed response body, in either shape the function has used.
 *
 * TWO SHAPES, AND WHY BOTH ARE ACCEPTED
 * The contract documents a flat body whose `error` is the sentence itself. What the
 * function emits is nested — `{ error: { kind, message, retryable } }`, on every error path
 * in its `index.ts` — so a parser that understood only the flat form matched nothing,
 * discarded every message the function sent, and left the status-derived guess below to
 * answer for all of them. That is why a trader whose session had expired was told "the
 * connection service refused that request" rather than "sign in again": the real sentence
 * arrived and was thrown away. The nested form is read first because it is the one actually
 * on the wire; the flat form is kept because it is the one written down, and honouring it
 * costs four lines rather than another silent mismatch if either side is corrected.
 *
 * WHY NULL RATHER THAN A FALLBACK ERROR
 * `call` asks this same question of successful responses, where "this body is a failure" and
 * "this body is a payload" have to stay distinguishable — a fallback here would turn every
 * 200 into a thrown error. So the nested branch insists on a string `message` and the flat
 * branch on a string `error`, and anything else is not a failure that this can see.
 */
function wireFailure(body: unknown): IntegrationError | null {
  if (body === null || typeof body !== "object") return null;
  const raw = (body as { error?: unknown }).error;

  if (raw !== null && typeof raw === "object") {
    // `kind` and `retryable` are read from inside the object rather than off the
    // envelope, because in this shape that is where the function puts them.
    const nested = raw as { message?: unknown; kind?: unknown; retryable?: unknown };
    if (typeof nested.message !== "string" || !nested.message) return null;
    return new IntegrationError(
      nested.message,
      asKind(nested.kind),
      typeof nested.retryable === "boolean" ? nested.retryable : false,
    );
  }

  if (typeof raw === "string" && raw) {
    const flat = body as WireFailure;
    return new IntegrationError(
      raw,
      asKind(flat.kind),
      typeof flat.retryable === "boolean" ? flat.retryable : false,
    );
  }

  return null;
}

/**
 * Turn whatever supabase-js threw into an IntegrationError.
 *
 * Three shapes arrive here. A FunctionsHttpError carries the real body on
 * `error.context` as a Response, and that body is the only place the trader-facing
 * sentence exists. A FunctionsFetchError means the request never completed, which
 * is a network problem and is retryable by definition — the function was not
 * reached, so nothing happened that a retry could duplicate. Anything else is
 * unknown and is reported as itself.
 *
 * The Response is cloned before reading because a caller further up may still want
 * it, and a Response body can only be consumed once.
 */
async function failureFrom(error: unknown): Promise<IntegrationError> {
  const context = (error as { context?: unknown } | null)?.context;
  if (context instanceof Response) {
    try {
      const failure = wireFailure(await context.clone().json());
      if (failure !== null) return failure;
    } catch {
      // Not JSON. A gateway or a proxy answered rather than our function, so fall
      // through: the status-derived guess below is more use than an empty message.
    }
    return new IntegrationError(
      context.status >= 500
        ? "The connection service is not responding at the moment. Please try again shortly."
        : "The connection service refused that request.",
      context.status >= 500 ? "providerDown" : "badRequest",
      context.status >= 500,
    );
  }

  const name = (error as { name?: unknown } | null)?.name;
  if (name === "FunctionsFetchError") {
    return new IntegrationError(
      "We could not reach the connection service. Check your internet connection and try again.",
      "network",
      true,
    );
  }

  return new IntegrationError(
    error instanceof Error && error.message
      ? error.message
      : "Something went wrong talking to the connection service.",
    "unknown",
    false,
  );
}

/**
 * One POST to the function, with the failure translated on the way out.
 *
 * The in-band check on `data` is not redundant. 202 is a success status as far as
 * fetch and supabase-js are concerned, and the contract uses 202 for "retryable, or
 * still working" — so an answer that is logically a failure arrives here as data
 * and has to be recognised, not returned to the caller as a result.
 */
async function call<T>(body: Record<string, unknown>): Promise<T> {
  if (!isSupabaseConfigured) {
    throw new IntegrationError(
      "Connecting a broker or an exchange needs Supabase configured.",
      "badRequest",
      false,
    );
  }

  const { data, error } = await getSupabase().functions.invoke("integrations", { body });
  if (error) throw await failureFrom(error);

  const inBand = wireFailure(data);
  if (inBand !== null) throw inBand;
  return data as T;
}

/* ------------------------------------------------------------------ */
/* Request and result shapes                                           */
/* ------------------------------------------------------------------ */

export interface ConnectInput {
  providerId: string;
  /** What the trader wants to call this connection. The provider name is used if empty. */
  label?: string;
  /**
   * The values typed into the generated form, keyed by `AuthField.name`.
   *
   * Sent once and then the caller's copy is dropped. This object must not be put
   * in a query key, a router state or a retry closure that outlives the request.
   */
  credentials: Record<string, string>;
  options?: Record<string, string>;
}

/**
 * What `connect` answers with.
 *
 * `warnings` is required rather than optional, and that was a deliberate amendment
 * to the wire contract. The warning that matters most — this key is allowed to
 * withdraw funds — is worth incomparably more at the moment the key is handed over
 * than on some later re-verify the trader may never run. Empty array when the key
 * is clean; a non-empty one is rendered loudly, which is the one place in this UI
 * where being loud is correct.
 */
export interface ConnectResult {
  connectionId: string;
  accounts: PublicAccount[];
  verified: true;
  warnings: string[];
}

export interface VerifyResult {
  ok: boolean;
  accounts: PublicAccount[];
  warnings: string[];
}

export interface SyncInput {
  connectionId: string;
  /** Our own account row id, not the provider's. Omit to sync every account. */
  accountId?: string;
  mode?: SyncMode;
  /** Narrow what is pulled. Omit for everything the account's capabilities allow. */
  scope?: ProviderCapability[];
}

export interface SyncEnqueued {
  jobId: string;
  status: string;
  queued: true;
}

export interface RunJobsResult {
  ran: number;
  remaining: number;
}

/**
 * What `connector-pair` answers with, and the one moment the code exists.
 *
 * `code` is plaintext, `connector_pairings` stores only its SHA-256, and no action reads
 * one back — so this response is the only place it will ever appear. Treat it the way the
 * server does: render it, let the trader copy it, and do not put it in application state
 * that outlives the panel, in a URL, in analytics or in a log. Minting again expires the
 * previous unclaimed code, so the recovery path for a lost one is another call here rather
 * than anything that retrieves this one.
 *
 * `expiresAt` is an ISO instant roughly ten minutes out. It is in the response because the
 * panel has to count down against the server's clock rather than the browser's — a machine
 * with a skewed clock would otherwise show a code as live after the server had expired it,
 * and the trader would blame the connector.
 */
export interface ConnectorPairResult {
  code: string;
  expiresAt: string;
}

/**
 * What `connector-revoke` answers with. Always `true`, because the action is idempotent.
 *
 * Revoking an already-revoked device returns this rather than an error — the trader is
 * asking for a state, and every honest way of arriving twice (a double click, a retry after
 * a timeout that actually succeeded, a stale card in another tab) describes a machine that
 * is already disconnected. So the UI must not treat a second click as a failure.
 */
export interface ConnectorRevokeResult {
  revoked: true;
}

/**
 * The stored data for one account, and whether there is any.
 *
 * `recorded` is the field that matters. Without it a freshly connected account and
 * an account whose balances genuinely are all zero render identically, and only one
 * of them means "wait for the sync to finish".
 */
export interface AccountDataSnapshot {
  balances: PublicBalance[];
  positions: PublicPosition[];
  equity: number | null;
  recorded: boolean;
}

/* ------------------------------------------------------------------ */
/* The service                                                         */
/* ------------------------------------------------------------------ */

export const integrationService = {
  /**
   * Every provider this build knows about, including the ones it cannot offer.
   *
   * Fails *closed*, unlike brokerService.providers which fails open. The two are
   * answering different questions. There, a failed call would have hidden a connect
   * form whose fields the app already knew; here the descriptor *is* the form —
   * without it there are no fields to render and no permissions advice to give, so
   * inventing an empty provider list and letting someone type into nothing would be
   * worse than saying the list could not be loaded.
   */
  async providers(): Promise<PublicDescriptor[]> {
    const { providers } = await call<{ providers: PublicDescriptor[] }>({ action: "providers" });
    return providers;
  },

  /**
   * Verifies a credential grant and, only if it checks out, stores it.
   *
   * Nothing is persisted before the provider has confirmed the key works and said
   * what it is allowed to do, which is what makes it safe for the UI to treat a
   * failure here as "nothing happened" and let the trader correct a typo without
   * first cleaning up a broken connection.
   */
  connect(input: ConnectInput): Promise<ConnectResult> {
    return call<ConnectResult>({
      action: "connect",
      providerId: input.providerId,
      credentials: input.credentials,
      ...(input.label === undefined ? {} : { label: input.label }),
      ...(input.options === undefined ? {} : { options: input.options }),
    });
  },

  /**
   * Where to send the trader to authorise an OAuth provider.
   *
   * Built server-side because the URL has to carry the client id, and the id is only
   * meaningful next to the secret that redeems the code it comes back with. The same
   * reasoning as brokerService.ctraderAuthorizeUrl, generalised.
   */
  async oauthUrl(providerId: string, redirectUri: string): Promise<string> {
    const { url } = await call<{ url: string }>({ action: "oauth-url", providerId, redirectUri });
    return url;
  },

  /**
   * Redeems the code the provider sent back.
   *
   * `state` is passed through rather than checked here. It was minted server-side
   * and only the function holds what it should equal; a browser-side comparison
   * against something the browser itself stored proves nothing an attacker who can
   * write that storage could not also forge.
   */
  oauthCallback(input: {
    providerId: string;
    code: string;
    redirectUri: string;
    state: string;
  }): Promise<{ connectionId: string; accounts: PublicAccount[] }> {
    return call<{ connectionId: string; accounts: PublicAccount[] }>({
      action: "oauth-callback",
      ...input,
    });
  },

  /**
   * Every connection the signed-in trader has, with its accounts.
   *
   * SEAM — DIRECT RLS READ
   * This is a plain list read and would be better served straight from Postgres:
   * every provider table has the house "own rows" policy, so the browser can select
   * from them safely, and a table read avoids a function cold start on every visit
   * to /connections. It is not done yet because the table names are still being
   * finalised, and a select against a guessed name fails at runtime rather than at
   * compile time — the worst possible place for this particular bug.
   *
   * Taking the seam means: add `PROVIDER_CONNECTION_COLUMNS` and
   * `toPublicConnection` to `src/lib/supabase/rows.ts` (both are already written
   * there against the agreed shape), select the connection rows with their accounts
   * embedded, and map. Return type and every caller stay exactly as they are.
   */
  async connections(): Promise<PublicConnection[]> {
    const { connections } = await call<{ connections: PublicConnection[] }>({
      action: "connections",
    });
    return connections;
  },

  /**
   * Re-checks a live connection without syncing anything.
   *
   * This is the answer to "my key stopped working". A sync would also reveal a dead
   * key, eventually, buried in a job that failed for one of a dozen reasons; this
   * asks the one question directly and comes back in a second or two.
   *
   * @returns warnings even when ok is true — a key that works but carries withdrawal
   *   permission is a successful verification and a thing the trader must be told.
   */
  verify(connectionId: string): Promise<VerifyResult> {
    return call<VerifyResult>({ action: "verify", connectionId });
  },

  /**
   * Queues a sync and returns immediately.
   *
   * It does not wait, and the UI must not pretend it did. An initial backfill can be
   * two years of executions across three accounts, which is far past any Edge
   * Function's wall-clock limit — so the work belongs to the worker, and this returns
   * a job id to poll.
   */
  sync(input: SyncInput): Promise<SyncEnqueued> {
    return call<SyncEnqueued>({
      action: "sync",
      connectionId: input.connectionId,
      ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
      ...(input.mode === undefined ? {} : { mode: input.mode }),
      ...(input.scope === undefined ? {} : { scope: input.scope }),
    });
  },

  /**
   * The jobs for a connection, or one job by id.
   *
   * @param filter pass `connectionId` to watch everything queued for a connection,
   *   which is what the card does — one credential grant can produce a job per
   *   account and the trader is watching the connection, not a particular job.
   */
  async syncStatus(filter: { connectionId?: string; jobId?: string }): Promise<PublicSyncJob[]> {
    const { jobs } = await call<{ jobs: PublicSyncJob[] }>({
      action: "sync-status",
      ...(filter.connectionId === undefined ? {} : { connectionId: filter.connectionId }),
      ...(filter.jobId === undefined ? {} : { jobId: filter.jobId }),
    });
    return jobs;
  },

  /**
   * A worker tick.
   *
   * This was designed as the impatient half of a pair. A scheduled invocation would drain
   * the queue on a cadence, and the page would tick the worker as well, so that a trader
   * watching a spinner right after connecting does not sit through the gap to the next
   * schedule. The function claims job rows under a lease precisely so that two callers
   * racing is safe.
   *
   * The scheduled half does not exist in this deployment, and a plain cron cannot supply
   * it: `index.ts` calls `identify()` before every action including this one, and a
   * service-role JWT carries no end user, so an unattended caller gets 401. That makes
   * this call — driven by the poll in `src/components/integrations/queries.ts` — the only
   * thing that moves a job forward. Sync advances while the trader has the page open and
   * stops when they close the tab. `supabase/README.md` §f is the authority on what
   * closing that gap actually requires; it is not a matter of adding a cron line.
   *
   * A tick is also not scoped to the caller. The worker claims across the whole
   * deployment, so this request may execute another trader's jobs, and `remaining` is a
   * global count rather than this user's queue depth. Do not present it as "your jobs
   * remaining" in the UI.
   *
   * Failures are still swallowed by the caller, and that is now a real gap rather than a
   * harmless one, since no scheduled tick covers for a lost one. It stays swallowed
   * because the poll retries every 2.5s and a red banner over a background nudge the
   * trader never asked for is worse noise than a slow spinner — but a *persistently*
   * failing tick is silent, and nothing else will report it.
   */
  runJobs(max?: number): Promise<RunJobsResult> {
    return call<RunJobsResult>({ action: "run-jobs", ...(max === undefined ? {} : { max }) });
  },

  /** Compares what we stored against what the provider says today. */
  reconcile(connectionId: string, accountId?: string): Promise<ReconciliationReport> {
    return call<{ report: ReconciliationReport }>({
      action: "reconcile",
      connectionId,
      ...(accountId === undefined ? {} : { accountId }),
    }).then((result) => result.report);
  },

  /**
   * Mints a one-time pairing code so a Windows connector can attach to this connection.
   *
   * This is how a MetaTrader connection actually starts carrying data. The connection row
   * exists as soon as the trader picks MetaTrader 5 — there is no credential to check, so
   * `verify` passes immediately with a warning saying so — and nothing arrives until a
   * connector running beside their own terminal claims a code from here.
   *
   * THE RETURN VALUE IS A CREDENTIAL FOR TEN MINUTES. Show it, offer to copy it, and let it
   * fall out of scope. Do not cache it in a query cache, put it in a route param, send it to
   * analytics, or log it — the server deliberately has no log line for it either, on the
   * grounds that a pairing code in a log is a pairing code in whatever ships the logs.
   *
   * Calling this again is the recovery path, not a retry: the previous unclaimed code is
   * expired by the mint, so the code on screen is always the only one that works.
   *
   * @param connectionId one of the caller's own connections. Someone else's fails as "that
   *   connection does not exist" — the same sentence as a uuid that was never a connection,
   *   deliberately, so this endpoint cannot be used to test whether an id is real.
   */
  connectorPair(connectionId: string): Promise<ConnectorPairResult> {
    return call<ConnectorPairResult>({ action: "connector-pair", connectionId });
  },

  /**
   * Retires one paired machine without disconnecting the account.
   *
   * The narrower of the two removals, and the reason it exists separately from `disconnect`:
   * a trader who reinstalls Windows, moves to a VPS or loses a laptop wants that device's
   * token to stop working while the connection, its accounts and its imported history all
   * stay exactly as they are. `disconnect` is the other request.
   *
   * Takes effect on the revoked connector's next request — it is a stored `revoked_at` that
   * `connector/auth.ts` refuses on, not a push — so a machine mid-sync finishes the batch it
   * is sending and then stops. There is no channel from FortaFlow to a connector to
   * interrupt it sooner, which is the same property that makes the whole arrangement
   * read-only.
   *
   * @returns `{ revoked: true }` for a device that was already revoked as well as for one
   *   this call revoked. Do not surface a second click as an error.
   */
  connectorRevoke(deviceId: string): Promise<ConnectorRevokeResult> {
    return call<ConnectorRevokeResult>({ action: "connector-revoke", deviceId });
  },

  /**
   * FFB-134 — connects a MetaTrader 5 account to the FortaFlow-MANAGED gateway.
   *
   * The customer enters the broker's trade server, account number and INVESTOR (read-only)
   * password here, and that is all: no download, no Expert Advisor, no terminal, no VPS.
   * The Edge Function seals the password to the gateway's public key immediately; neither
   * the browser nor the Edge Function can read it back. Pass the password straight from the
   * form field and let it fall out of scope — never store it in state, a cache, analytics,
   * storage or a log.
   *
   * @returns the new connection id; its status starts `pending` and moves to `validating`
   *   when a FortaFlow worker signs in with the investor password.
   */
  managedConnect(input: {
    server: string;
    login: string;
    investorPassword: string;
    consent: boolean;
    label?: string;
  }): Promise<{ connectionId: string; state: "pending" }> {
    return call<{ connectionId: string; state: "pending" }>({
      action: "managed-connect",
      platform: "mt5",
      ...input,
    });
  },

  /**
   * FFB-134 — the caller's managed MetaTrader connections, newest first. Read straight from
   * `mt_gateway_connections` under RLS (select-own); that table carries no secret, and the
   * credential table is not selectable from the browser at all.
   */
  async listManagedConnections(): Promise<ManagedConnection[]> {
    const { data, error } = await getSupabase()
      .from("mt_gateway_connections")
      .select(
        "connection_id,user_id,server,login,state,reason,last_success_at,history_from,history_to,history_partial,cursor_at,consent_at,consent_version,revoked_at,created_at",
      )
      .order("created_at", { ascending: false });
    if (error) {
      // Migration 0025 not applied on this deployment: the feature is absent, not broken.
      if (error.code === "PGRST205" || error.code === "42P01") {
        throw new IntegrationError(
          "FortaFlow-managed MetaTrader connections are not available on this deployment yet.",
          "notSupported",
        );
      }
      throw new IntegrationError("Could not load your MetaTrader connections.", "unknown", true);
    }
    return ((data ?? []) as Record<string, unknown>[]).map(managedConnectionFromRow);
  },

  /**
   * FFB-134 — disconnects a managed MetaTrader connection: the credential is deleted, queued
   * syncs are cancelled and FortaFlow's terminal for it is stopped. With `purge`, the synced
   * broker history is deleted too. Idempotent.
   */
  managedRevoke(connectionId: string, purge = false): Promise<{ revoked: true; purged: boolean }> {
    return call<{ revoked: true; purged: boolean }>({
      action: "managed-revoke",
      connectionId,
      purge,
    });
  },

  /**
   * Removes the connection, the credential and everything pulled through it.
   *
   * @param purge also removes the derived rows this connection contributed to
   *   elsewhere in the app. Off by default: the trader's own journal is theirs, and
   *   a disconnect should not quietly delete work they typed.
   * @returns warning set when the provider-side cleanup did not complete — an OAuth
   *   grant that could not be revoked, a hosted MetaTrader account that could not be
   *   deleted. Local data is gone either way, and the UI has to say both halves.
   */
  disconnect(connectionId: string, purge = false): Promise<{ ok: true; warning: string | null }> {
    return call<{ ok: true; warning: string | null }>({
      action: "disconnect",
      connectionId,
      purge,
    });
  },

  /**
   * The stored balances and positions for one account.
   *
   * Reads what the connections read model already carried rather than making a call
   * of its own. Folding them into that one response was the deliberate choice over
   * adding a read action: it is one round trip for the whole page, and it does not
   * make /connections wait on any other part of the platform.
   *
   * `recorded` is the field that carries the weight. Only non-zero holdings are sent
   * — a Binance spot account lists several hundred assets and almost all of them are
   * zero — so an empty balance list means the account holds nothing, and that is a
   * fact worth stating plainly. It is a different sentence from "the first sync has
   * not finished", which is what an absent list means, and rendering both as an
   * empty table would tell a trader with a funded account that it is empty.
   */
  accountData(account: PublicAccount): AccountDataSnapshot {
    return {
      balances: account.balances ?? [],
      positions: account.positions ?? [],
      equity: account.equity ?? null,
      recorded: account.balances !== undefined || account.positions !== undefined,
    };
  },
};

/* ------------------------------------------------------------------ */
/* Copy that describes the capability system                           */
/* ------------------------------------------------------------------ */

/**
 * What each capability is called on screen.
 *
 * A table rather than prettified identifiers because "openOrders" is not a phrase
 * and "fundingPayments" reads as a typo. It lives beside the service instead of in
 * a component so that the requirements panel, the sync scope picker and the
 * "what was pulled" line cannot drift into three different words for one thing —
 * the same reason platformLabels lives next to brokerService.
 */
export const capabilityLabels: Record<ProviderCapability, string> = {
  spot: "Spot",
  margin: "Margin",
  futures: "Futures",
  options: "Options",
  forex: "Forex",
  cfd: "CFDs",
  orders: "Order history",
  openOrders: "Working orders",
  executions: "Fills",
  positions: "Open positions",
  balances: "Balances",
  transactions: "Transfers and adjustments",
  deposits: "Deposits",
  withdrawals: "Withdrawal records",
  fundingPayments: "Funding payments",
  instruments: "Instrument details",
  historicalBackfill: "Full history backfill",
  incrementalSync: "Incremental updates",
  realtime: "Live updates",
  serverTime: "Clock check",
  permissionIntrospection: "Permission check",
};

/**
 * What each capability means FortaFlow will read, in a sentence.
 *
 * This is the copy that answers "what will you be able to see" before the trader
 * types a key, which is the question the security-minded ones actually have. Every
 * sentence describes reading, because that is all any of it does.
 */
export const capabilityDescriptions: Record<ProviderCapability, string> = {
  spot: "Your spot trading, including the pairs you traded and what you paid in fees.",
  margin: "Your margin trading, including borrowing and interest.",
  futures: "Your futures trading, including leverage and funding.",
  options: "Your options trading.",
  forex: "Your currency trading.",
  cfd: "Your CFD trading.",
  orders: "Every order you placed, whether it filled or not.",
  openOrders: "Orders you have working right now.",
  executions: "Each individual fill, with its price, size and fee.",
  positions: "Positions you have open, with size, entry and unrealised result.",
  balances: "What each account holds, per asset.",
  transactions: "Transfers between your accounts and any adjustments the provider made.",
  deposits: "Records of money and coins you deposited.",
  withdrawals: "Records of withdrawals you already made. Reading them cannot cause one.",
  fundingPayments: "Funding you paid or received on perpetual positions.",
  instruments: "The provider's own details for each symbol, so sizes and fees are read correctly.",
  historicalBackfill: "Your history from before you connected, as far back as the provider serves.",
  incrementalSync: "Only what is new on each later sync, rather than reading everything again.",
  realtime: "Updates as they happen, rather than only when a sync runs.",
  serverTime: "The provider's clock, so a signed request is not rejected for being early or late.",
  permissionIntrospection:
    "What your key is permitted to do, so we can warn you if it can do more than it should.",
};

/** What each dataset is called in the "what was last pulled" line. */
export const datasetLabels: Record<IntegrationDataset, string> = {
  instruments: "Instruments",
  orders: "Orders",
  executions: "Fills",
  positions: "Positions",
  balances: "Balances",
  transactions: "Transfers",
};

/**
 * The worker's current phase, as a sentence.
 *
 * Known phases get real copy; anything else is shown as it arrived rather than
 * hidden. The engine is free to grow a pass without this table being updated in
 * the same commit, and a slightly technical word in a progress line is a far
 * smaller failure than a progress line that goes blank.
 */
const syncPhaseCopy: Record<string, string> = {
  queued: "Waiting to start",
  verifying: "Checking your credentials",
  accounts: "Finding your accounts",
  instruments: "Reading instrument details",
  balances: "Reading balances",
  positions: "Reading open positions",
  orders: "Reading your order history",
  executions: "Reading your fills",
  transactions: "Reading transfers and adjustments",
  reconciling: "Checking what we stored against the provider",
  finalising: "Finishing up",
};

export function syncPhaseLabel(phase: string | null): string {
  if (!phase) return "Working";
  return syncPhaseCopy[phase] ?? phase.charAt(0).toUpperCase() + phase.slice(1);
}

/**
 * How far back this provider will serve, in words.
 *
 * Rounded to months and years on purpose. "730 days" is a number a trader has to
 * do arithmetic on before it means anything, and the exact figure is a provider's
 * policy that can move — the useful fact is whether it covers the history they
 * care about.
 */
export function historyHorizonLabel(days: number | null): string {
  if (days === null) return "As far back as your account goes";
  if (days <= 0) return "Only trading from the moment you connect";
  if (days < 60) return `About the last ${days} days`;
  if (days < 365) return `About the last ${Math.round(days / 30)} months`;
  const years = days / 365;
  return years < 1.5
    ? "About the last year"
    : `About the last ${years % 1 < 0.25 ? Math.round(years) : years.toFixed(1)} years`;
}
