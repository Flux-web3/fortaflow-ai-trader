/**
 * The composition root: where a provider, a credential and a database become a
 * runnable sync.
 *
 * WHY THIS FILE EXISTS SEPARATELY FROM BOTH `index.ts` AND `sync/**`
 * `sync/**` is forbidden from importing supabase-js, `Deno`, the provider registry or
 * the credential store — that restriction is what makes the engine loadable by
 * `bun test`, and `tests/architecture/testability.test.ts` enforces it. But something
 * has to hold all four at once, or nothing ever runs. That is this file. It is the only
 * place where "which provider is this connection" and "what is its decrypted key" are
 * answered, and it hands the engine a closure so the engine never has to ask.
 *
 * `index.ts` could have done it inline. It should not: every action needs the same four
 * steps — load the connection under the caller's id, decrypt, build an adapter with a
 * limiter, run — and nine handlers each doing that by hand is nine chances to forget
 * the `user_id` filter. Here it is one function, and a handler that skips it has to
 * skip it visibly.
 *
 * EVERY READ HERE IS SCOPED TO THE CALLER. `loadConnection` and `loadAccount` are the
 * tenancy boundary for every connection-addressed action in the function: they take the
 * id from the request body, which is attacker-controlled, and resolve it through
 * `repo.scoped(caller.userId)`, so a request naming someone else's connection gets the
 * same answer as one naming a connection that does not exist. No handler may reach a
 * connection any other way.
 */

import type { Repo, Row } from "./repo/port.ts";
import { TABLES } from "./repo/tables.ts";
import type { IntegrationsConfig } from "./config.ts";
import { loadKeyring } from "./config.ts";
import type { AccountRef, ProviderAdapter, Transport } from "./core/adapter.ts";
import { methodFor } from "./core/adapter.ts";
import type { Capability, ProviderDescriptor, RateLimitProfile } from "./core/capabilities.ts";
import { accountCapabilities, CAPABILITIES } from "./core/capabilities.ts";
import type { CredentialFields, Keyring, SealedCredential } from "./core/crypto.ts";
import { openCredential, sealCredential } from "./core/crypto.ts";
import { authError, badRequest, IntegrationError } from "./core/errors.ts";
import type { AccountSegment, Environment } from "./core/types.ts";
import { providers } from "./providers/index.ts";
import type { Budget } from "./sync/limiter.ts";
import { createLimiter } from "./sync/limiter.ts";
import type { LimiterLike, LoggerLike } from "./sync/ports.ts";
import { systemClock } from "./sync/ports.ts";
import { createEngine, type OpenAccount } from "./sync/engine.ts";
import type { RunSync, SyncRequest } from "./sync/jobs.ts";

/**
 * What every helper here needs, declared structurally rather than imported.
 *
 * `RouteContext` in `index.ts` satisfies this by shape, so no import runs in either
 * direction and there is no cycle to reason about — the same technique `sync/jobs.ts`
 * uses to describe the engine it cannot import. It also means a test can call any of
 * this with four plain objects.
 */
export interface RuntimeContext {
  caller: { userId: string };
  config: IntegrationsConfig;
  repo: Repo;
  log: LoggerLike;
  transportFor(options: { providerId: string; limiter?: LimiterLike }): Transport;
}

/* ------------------------------------------------------------------ */
/* Rate limiting                                                       */
/* ------------------------------------------------------------------ */

/**
 * A provider's declared rate limit, as the token bucket the limiter understands.
 *
 * The two styles are not interchangeable and collapsing them would be wrong in a way
 * that only appears under load. A `requests` provider counts calls, so every call costs
 * one. A `weight` provider prices endpoints differently — an order-history page can cost
 * twenty times a balance read — and charging one unit per call there would let the
 * adapter spend its whole minute-budget in three requests while the limiter believed it
 * had barely started.
 */
export function budgetsFor(profile: RateLimitProfile): Budget[] {
  const seconds = Math.max(1, profile.windowMs) / 1000;
  const refillPerSecond = profile.limit / seconds;
  return [
    {
      name: profile.style,
      capacity: profile.limit,
      refillPerSecond,
      charge: profile.style === "weight" ? "weight" : "request",
    },
  ];
}

/**
 * One limiter per provider, for the life of this isolate.
 *
 * WHY IT IS SHARED ACROSS TRADERS AND NOT ONE PER CONNECTION
 * Most of these limits are enforced per API key, so a limiter per connection would be
 * the accurate model. It is still the wrong one, because the limits that are *not* per
 * key are enforced per IP — and every trader on this deployment shares one. A
 * per-connection limiter lets fifty connections to the same exchange each believe they
 * have the full budget, the deployment's IP collects a 429 storm and, on several venues,
 * a temporary ban. That is precisely the "one connection must not affect other users"
 * failure, arrived at from the other direction. Sharing is the conservative error: it
 * can only ever make a sync slower.
 *
 * A module-level cache rather than a per-request one because a bucket that is recreated
 * on every invocation starts full every time, which is the same as having no limiter at
 * all under the load that matters.
 */
const LIMITERS = new Map<string, LimiterLike>();

export function limiterFor(providerId: string, log: LoggerLike): LimiterLike {
  const existing = LIMITERS.get(providerId);
  if (existing !== undefined) return existing;
  const descriptor = providers.descriptor(providerId);
  const created = createLimiter({
    budgets: budgetsFor(descriptor.rateLimit),
    clock: systemClock,
    log,
  });
  LIMITERS.set(providerId, created);
  return created;
}

/* ------------------------------------------------------------------ */
/* Credentials                                                         */
/* ------------------------------------------------------------------ */

/**
 * The keyring, imported once per isolate.
 *
 * Cached as the promise rather than the resolved value so two concurrent requests in a
 * cold isolate import the key once instead of racing. Key import is the expensive part
 * of every credential read, and doing it per request would put a measurable cost on the
 * most common operation in the function.
 */
let keyringOnce: Promise<Keyring> | undefined;

export function keyring(): Promise<Keyring> {
  keyringOnce ??= loadKeyring();
  return keyringOnce;
}

/**
 * Read and decrypt the credential for one connection.
 *
 * The decrypted fields exist as a local for the duration of one adapter's life and are
 * never returned to a caller that could serialise them — every path that needs them
 * passes them straight into `providers.create`. They are never logged: `redactDeep` in
 * `core/errors.ts` covers the accidental case, and this file simply does not log them.
 *
 * A missing credential row is an `auth` failure and not a "not found", because that is
 * what it means to the trader: the connection exists, its key does not, and the fix is
 * to reconnect. Retryable is false — waiting will not create the row.
 */
export async function credentialsFor(
  ctx: RuntimeContext,
  connectionId: string,
): Promise<CredentialFields> {
  const repo = ctx.repo.scoped(ctx.caller.userId);
  const row = await repo.selectOne(TABLES.credentials, { connection_id: connectionId });
  if (row === undefined) {
    throw authError("This connection has no stored credential. Reconnect the account to add one.", {
      retryable: false,
    });
  }
  const sealed: SealedCredential = {
    ciphertext: String(row["ciphertext"] ?? ""),
    iv: String(row["iv"] ?? ""),
    key_version: String(row["key_version"] ?? ""),
  };
  return await openCredential(sealed, connectionId, await keyring());
}

/**
 * Encrypt and store a credential against a connection.
 *
 * Upsert on `connection_id`, so reconnecting an existing connection replaces the key
 * rather than accumulating rows — a second row would be indistinguishable from the
 * first to every reader and only one of them would work.
 *
 * The AAD is the connection id, which is what makes a ciphertext non-transplantable: a
 * row copied from one connection to another fails to open rather than decrypting into
 * someone else's working credential. `core/crypto.ts` explains it in full.
 */
export async function storeCredential(
  ctx: RuntimeContext,
  connectionId: string,
  fields: CredentialFields,
): Promise<void> {
  const sealed = await sealCredential(fields, connectionId, await keyring());
  const repo = ctx.repo.scoped(ctx.caller.userId);
  await repo.upsert(
    TABLES.credentials,
    [
      {
        connection_id: connectionId,
        ciphertext: sealed.ciphertext,
        iv: sealed.iv,
        key_version: sealed.key_version,
      },
    ],
    ["connection_id"],
  );
}

/**
 * The deployment's own secrets, added to a connection's credential fields.
 *
 * WHY THIS EXISTS AT ALL
 * Not every provider's credential comes entirely from the trader. Where a provider
 * authenticates partly with a value that belongs to this deployment — an OAuth client
 * secret is the archetype — that value must never be stored in `provider_credentials`: it
 * is not the trader's, it is the same value for every trader, and putting it in a
 * per-connection ciphertext would mean rotating it required re-sealing every row. So it
 * stays an Edge Function secret and is merged in here, per request, on the way to the
 * adapter.
 *
 * NO REGISTERED PROVIDER USES THIS TODAY, AND IT IS KEPT ANYWAY
 * Worth stating plainly, because the honest reading of `grep serverSecrets` is that every
 * descriptor declares `[]` and this function therefore returns its input unchanged every
 * time it is called. MetaApi was its only user: the trader supplied a login, a server and an
 * investor password, and the token that authorised every HTTP call belonged to FortaFlow.
 * That arrangement is gone — MetaTrader is now read by a connector on the trader's own
 * machine and holds no vendor credential of ours at all.
 *
 * It is not deleted, for two reasons. It is not a dead *path* — it is called unconditionally
 * in the connect flow and no-ops on the empty list, so there is nothing here that could be
 * accidentally invoked. And `AuthKind` still has `oauth2`, which cannot work without exactly
 * this hook; deleting it would mean rediscovering the "never per-connection ciphertext"
 * argument above from scratch when the first OAuth provider lands.
 *
 * The values arrive on `IntegrationsConfig.serverSecrets` rather than being read from
 * the environment here, because this is a restricted module: `tests/architecture`
 * permits the runtime global only in `index.ts`, `config.ts` and `repo/db.ts`, and that
 * restriction is what lets every function in this file be tested with four plain
 * objects and no Deno.
 *
 * WHY THE MAPPING IS MECHANICAL AND NOT A TABLE
 * `SCREAMING_SNAKE` to `camelCase`, so a declared `ACME_CLIENT_SECRET` arrives to the
 * adapter as `acmeClientSecret`. A lookup table keyed by provider id would work and would
 * also be the first place a provider name leaked into shared code. The descriptor's
 * `serverSecrets` list is the contract: an adapter that wants a server secret names the
 * environment variable there and reads the camelCase form, and the convention is that it
 * exports the field name as a constant so the two sides agree by reference rather than by
 * coincidence.
 *
 * A declared secret that is not set is left absent rather than added as an empty
 * string. `isConfigured` in `config.ts` reads the same list and reports the provider as
 * unconfigured, so the connect screen never offers it; an empty string would instead
 * reach the provider as a malformed token and come back as "invalid credentials",
 * blaming the trader for a deployment's missing environment variable.
 */
export function withServerSecrets(
  descriptor: ProviderDescriptor,
  fields: CredentialFields,
  available: Readonly<Record<string, string>>,
): CredentialFields {
  if (descriptor.auth.serverSecrets.length === 0) return fields;
  const merged: Record<string, string> = { ...fields };
  for (const name of descriptor.auth.serverSecrets) {
    const value = available[name];
    if (value === undefined || value === "") continue;
    merged[camelCase(name)] = value;
  }
  return merged;
}

const camelCase = (name: string): string =>
  name
    .toLowerCase()
    .split("_")
    .map((part, index) => (index === 0 ? part : part.charAt(0).toUpperCase() + part.slice(1)))
    .join("");

/* ------------------------------------------------------------------ */
/* Loading a connection and its accounts                               */
/* ------------------------------------------------------------------ */

/**
 * One connection, by id, belonging to the caller.
 *
 * THIS IS THE TENANCY BOUNDARY AND THERE IS NO OTHER ROUTE TO A CONNECTION.
 * `connectionId` arrives in a request body, so it is a value an attacker chooses. The
 * read goes through `repo.scoped(caller.userId)`, which adds `user_id = caller` to the
 * filter, and RLS on `provider_connections` compares the same column to `auth.uid()`
 * independently — so this is wrong twice before it is wrong once.
 *
 * A connection that belongs to someone else and a connection that does not exist
 * produce the *same* error, deliberately. Distinguishing them would turn this into an
 * oracle for whether a given uuid is a real connection somewhere in the system, which
 * is a small leak but a completely free one to avoid.
 */
export async function loadConnection(ctx: RuntimeContext, connectionId: string): Promise<Row> {
  const repo = ctx.repo.scoped(ctx.caller.userId);
  const row = await repo.selectOne(TABLES.connections, { id: connectionId });
  if (row === undefined) {
    throw badRequest("That connection does not exist.");
  }
  return row;
}

/**
 * `loadConnection` for an action that would read from the provider or attach something to it.
 * The database refuses the writes anyway; this says so before a provider is called.
 */
export async function loadLiveConnection(ctx: RuntimeContext, connectionId: string): Promise<Row> {
  const connection = await loadConnection(ctx, connectionId);
  if (connection["status"] === "disconnected") {
    throw new IntegrationError(
      "badRequest",
      "This connection has been disconnected. Connect the account again to resume.",
    );
  }
  return connection;
}

/** Every account under one connection, oldest first, for a stable render order. */
export async function loadAccounts(ctx: RuntimeContext, connectionId: string): Promise<Row[]> {
  const repo = ctx.repo.scoped(ctx.caller.userId);
  return await repo.select(TABLES.accounts, { connection_id: connectionId });
}

/**
 * One account, by id, belonging to the caller — with the connection it hangs off.
 *
 * Both rows in one helper because every account-addressed action needs both and needs
 * them consistent: the account says which external id to read, the connection says
 * which provider and which credential to read it with. Fetching them in two places
 * invites the version where an account id from one connection is used with another
 * connection's key, which would either fail confusingly or, worse, succeed.
 */
export async function loadAccount(
  ctx: RuntimeContext,
  accountId: string,
): Promise<{ account: Row; connection: Row }> {
  const repo = ctx.repo.scoped(ctx.caller.userId);
  const account = await repo.selectOne(TABLES.accounts, { id: accountId });
  if (account === undefined) {
    throw badRequest("That account does not exist.");
  }
  const connectionId = String(account["connection_id"] ?? "");
  const connection = await loadConnection(ctx, connectionId);
  return { account, connection };
}

/** A text column as an `Environment`, defaulting to `live` rather than throwing. */
export function environmentOf(row: Row): Environment {
  const value = row["environment"];
  return value === "demo" || value === "sandbox" ? value : "live";
}

/**
 * A stored account row as the `AccountRef` an adapter is addressed with.
 *
 * The optional properties are spread conditionally rather than assigned as
 * `undefined`, because `exactOptionalPropertyTypes` distinguishes "absent" from
 * "present and undefined" and `AccountRef` declares them optional rather than
 * nullable. It is fussy, and it is the reason an adapter can read `ref.login` and know
 * that a value means the trader gave one.
 */
export function accountRefOf(row: Row): AccountRef {
  const segment = row["segment"];
  const login = row["login"];
  const server = row["server"];
  const currency = row["currency"];
  return {
    externalId: String(row["external_id"] ?? ""),
    ...(typeof segment === "string" && segment !== ""
      ? { segment: segment as AccountSegment }
      : {}),
    ...(typeof login === "string" && login !== "" ? { login } : {}),
    ...(typeof server === "string" && server !== "" ? { server } : {}),
    ...(typeof currency === "string" && currency !== "" ? { currency } : {}),
    environment: environmentOf(row),
  };
}

/* ------------------------------------------------------------------ */
/* Building an adapter                                                 */
/* ------------------------------------------------------------------ */

/**
 * A live adapter for one connection.
 *
 * The four things it composes — the provider's factory, the decrypted credential, a
 * shared limiter, a transport that respects it — are each defensible alone and only
 * useful together, which is the definition of a composition root.
 *
 * `credentials` may be supplied by the caller, for exactly one case: `verify` runs
 * before any row exists, on fields that came straight off the request. Every other
 * path leaves it absent and gets the stored, decrypted credential. Making the override
 * explicit in the signature is what stops "verify a credential" and "use the stored
 * credential" from quietly becoming the same code path with a nullable field.
 *
 * `repo` is deliberately *not* passed. `AdapterContext.repo` exists for the rare
 * adapter that must persist its own progress marker mid-sync, none of the six do, and
 * an adapter holding a writable repo is an adapter that can write outside the tables
 * the engine orders its writes into. It is added when a provider needs it, per
 * connection, and not before.
 */
export async function openAdapter(
  ctx: RuntimeContext,
  input: { connection: Row; credentials?: CredentialFields | undefined },
): Promise<ProviderAdapter> {
  const providerId = String(input.connection["provider_id"] ?? "");
  const connectionId = String(input.connection["id"] ?? "");
  const descriptor = providers.descriptor(providerId);

  const supplied = input.credentials ?? (await credentialsFor(ctx, connectionId));
  const credentials = withServerSecrets(descriptor, supplied, ctx.config.serverSecrets);
  const limiter = limiterFor(providerId, ctx.log);

  return providers.create(providerId, {
    transport: ctx.transportFor({ providerId, limiter }),
    clock: systemClock,
    limiter,
    log: ctx.log,
    credentials,
    environment: environmentOf(input.connection),
  });
}

/* ------------------------------------------------------------------ */
/* Wiring the engine                                                   */
/* ------------------------------------------------------------------ */

/**
 * The capabilities a sync can actually fetch, derived rather than listed.
 *
 * `CAPABILITY_METHOD` already records which method each capability obliges, so the
 * syncable set is "everything whose method is a `fetch*`" minus the two that answer a
 * question about the connection rather than returning rows. Deriving it means a
 * capability added to `core/capabilities.ts` with a `fetch*` method is syncable the
 * moment it is declared, and one added without a method cannot silently become a scope
 * entry that no unit in the engine will ever match.
 *
 * `fetchPermissions` is excluded because it reports what a key is allowed to do, which
 * `verify` asks and no table stores. `serverTime` is excluded for the same reason: it
 * measures clock skew.
 */
export const SYNCABLE: readonly Capability[] = CAPABILITIES.filter((capability) => {
  const method = methodFor(capability);
  return method !== undefined && method.startsWith("fetch") && method !== "fetchPermissions";
});

/**
 * What a sync reads when the trader did not narrow it.
 *
 * The provider's declared capabilities, narrowed to this account's, narrowed to what a
 * sync can fetch. `accountCapabilities` intersects rather than trusting the stored list,
 * so a stale `capabilities` column written by an older deployment cannot widen the scope
 * past what the registry validated the adapter against at boot.
 */
export function defaultScope(descriptor: ProviderDescriptor, account: Row): Capability[] {
  const stored = account["capabilities"];
  const declared = Array.isArray(stored)
    ? accountCapabilities(descriptor, { capabilities: stored as Capability[] })
    : [...descriptor.capabilities];
  return declared.filter((capability) => SYNCABLE.includes(capability));
}

/**
 * A `RunSync` bound to this caller.
 *
 * The closure is the whole point. `sync/engine.ts` may not import the registry or the
 * credential store, so it cannot answer "what adapter serves this account" — it is
 * handed a function that can, and calls it once per run. Everything provider-specific
 * about a sync therefore happens in the two lines below, before the engine's first
 * page, and the engine itself stays a paging loop with no provider knowledge in it.
 *
 * WHY THE ACCOUNT IS RE-READ HERE RATHER THAN PASSED IN
 * A queued job carries ids, not rows: it may have been enqueued minutes ago by a
 * different invocation, and the account's `capabilities` or `server` can have changed
 * since. Reading both rows at the moment of the run — through the scoped repo, so the
 * job's `user_id` is checked against the account's a second time — is what keeps a
 * stale job from syncing with stale addressing.
 */
export function engineFor(ctx: RuntimeContext): RunSync {
  const open: OpenAccount = async (request: SyncRequest) => {
    const { account, connection } = await loadAccount(ctx, request.accountId);
    const adapter = await openAdapter(ctx, { connection });
    return { adapter, account: accountRefOf(account) };
  };

  return createEngine({
    repo: ctx.repo,
    open,
    clock: systemClock,
    log: ctx.log,
  });
}
