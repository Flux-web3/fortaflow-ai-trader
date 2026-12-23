/**
 * The actions that own a connection's life: connect, list, re-check, remove — and the two
 * that attach a machine to one of them, `connector-pair` and `connector-revoke`.
 *
 * WHY THESE ARE ONE FILE AND THE SYNC ACTIONS ARE ANOTHER
 * They share one invariant, and it is the only invariant in this function that a
 * reviewer has to hold in their head all at once: *a stored connection is a verified
 * connection with a credential behind it*. `connect` establishes it, `verify` re-asserts
 * it, `disconnect` retires it, and `connections` is the read that would expose it if any
 * of the three broke. Splitting them would put the four halves of one rule in four files.
 *
 * The two connector actions belong here for the same reason. A pairing code is minted
 * *for a connection* and a device syncs *into* one, so both are reached through
 * `loadConnection` — the same tenancy boundary the four above use, and the reason neither
 * of them needs a tenancy argument of its own. The devices themselves ride out on
 * `connections` rather than on a `connector-devices` action of their own: the UI already
 * renders connections, a device belongs to exactly one, and a second list to fetch and
 * keep in step with the first is a cache-invalidation problem invented for nothing.
 *
 * NOTHING IS PERSISTED BEFORE THE PROVIDER HAS SAID YES.
 * `connect` calls `adapter.verify()` before it writes a single row, which is what lets
 * the connect screen treat a failure as "nothing happened" — a trader who mistyped a key
 * fixes the typo and presses the button again, rather than first working out how to
 * delete a broken connection they never wanted. Every ordering decision below is
 * downstream of that one, and the compensating delete in `persist` exists because
 * PostgREST gives this function no transaction to lean on instead.
 *
 * NOTHING FROM `provider_credentials` LEAVES THIS FILE.
 * Not the ciphertext, not the key version, not a count of which fields were filled in,
 * not a boolean saying a credential exists. The trader's own values arrive on a request,
 * go into `storeCredential`, and the local that held them goes out of scope. What comes
 * back to the browser is what the *provider* said: which accounts the key can see, what
 * it is permitted to do, and any warnings about the second of those.
 *
 * TENANCY IS `runtime.ts`'S LOADERS AND NOTHING ELSE.
 * Every connection here is reached through `loadConnection`, every account list through
 * `loadAccounts`, and every write through `ctx.repo.scoped(ctx.caller.userId)`. There is
 * no call to `repo.service()` in this file and there is no legitimate reason to add one:
 * none of these six actions has any cross-user work to do. No handler below reads a
 * `userId` out of `ctx.body`, and the two connector actions are where that rule earns its
 * keep — a body-supplied user id there would let anyone mint a pairing code against
 * someone else's connection, which is a device on a stranger's account.
 */

import type { DisconnectState, Row } from "../repo/port.ts";
import { CONFLICT_KEYS, TABLES } from "../repo/tables.ts";
import type { ConnectorDevices } from "../repo/connector.ts";
import { findDevice, mintPairing, readConnectorDevices, revokeDevice } from "../repo/connector.ts";
import type { RuntimeContext } from "../runtime.ts";
import { loadAccounts, loadLiveConnection, openAdapter, storeCredential } from "../runtime.ts";
import type { ProviderDescriptor } from "../core/capabilities.ts";
import type { ProviderAdapter } from "../core/adapter.ts";
import type { ProviderAccount, VerifyResult } from "../core/types.ts";
import { badRequest, dataIntegrityError, redact } from "../core/errors.ts";
import { providers } from "../providers/index.ts";
import { systemClock } from "../sync/ports.ts";
import type { LoggerLike } from "../sync/ports.ts";
import { readConnections, toPublicAccount } from "./public.ts";
import type { PublicAccount, PublicConnection } from "./public.ts";
import {
  optionalBoolean,
  optionalOptions,
  optionalString,
  readEnvironment,
  requireCredentials,
  requireString,
} from "./validate.ts";

/**
 * What these handlers need: the structural runtime context, plus the parsed body.
 *
 * `RuntimeContext` deliberately stops short of the body — it describes what
 * `runtime.ts`'s helpers need and nothing more — so the body is added here rather than
 * by importing `RouteContext` from `index.ts`. That import would be a cycle the moment
 * `index.ts` adds these four to `ROUTES`, which is the whole point of the exercise.
 * `RouteContext` satisfies this by shape, so the routing table wires up unchanged.
 */
export interface ActionContext extends RuntimeContext {
  body: Record<string, unknown>;
}

/* ------------------------------------------------------------------ */
/* Wire shapes                                                         */
/* ------------------------------------------------------------------ */

/**
 * The connector devices attached to one connection.
 *
 * Optional on the connection, and absent rather than `{devices: []}` when a trader has
 * never paired anything. The distinction is what lets the card decide between rendering a
 * device list and rendering nothing at all, without a component having to know which
 * providers can have a connector in the first place.
 */
export type ConnectorView = ConnectorDevices;

/**
 * A connection as the browser reads it, plus its devices.
 *
 * An intersection rather than a new field on `PublicConnection`, and rather than a second
 * action. `connector` is optional, so every existing caller of `connections` still
 * typechecks and still renders — this is additive on a frozen wire contract, which is the
 * only kind of change to one that does not require a deployed browser to be updated first.
 */
export type ConnectionWithConnector = PublicConnection & { connector?: ConnectorView };

/**
 * What `connector-pair` answers with: a code, once, and when it dies.
 *
 * `code` is the plaintext pairing code and this is the only place it will ever appear.
 * There is no column holding it, no log line printing it, and no action that returns it a
 * second time — a trader who loses it mints another, which invalidates this one.
 */
export interface ConnectorPairResult {
  code: string;
  expiresAt: string;
}

/** What `connector-revoke` answers with. Always `true`, because it is idempotent. */
export interface ConnectorRevokeResult {
  revoked: true;
}

/**
 * What `connect` answers with.
 *
 * `warnings` is required rather than optional, matching
 * `src/lib/services/integrationService.ts`, and the reason is worth restating on this
 * side of the wire: the warning that matters most — *this key is allowed to withdraw
 * funds* — is worth incomparably more at the moment the key is handed over than on some
 * later re-verify the trader may never run. An empty array is the clean case. It is
 * never dropped, and it is never folded into the error path either: a key that works and
 * carries too much permission is a successful connection *and* a thing to say loudly.
 */
export interface ConnectResult {
  connectionId: string;
  accounts: PublicAccount[];
  verified: true;
  warnings: string[];
}

/**
 * What `verify` answers with for a connection that already exists.
 *
 * `ok` rather than `verified: true` — the difference from `ConnectResult` is not an
 * inconsistency. Connecting either succeeds or throws, so a `verified` that could only
 * ever be `true` is the honest type. Re-checking an existing connection is a question,
 * and `ok: false` is one of its two answers.
 *
 * `accounts` are the *stored* rows, so each carries the row id the UI needs to sync or
 * inspect one. That is why this branch upserts what the provider reported before it
 * reads back: a sub-account the trader opened last month has no row until something
 * writes one, and returning it without an id would render a card that no button works on.
 */
export interface VerifiedConnection {
  ok: boolean;
  accounts: PublicAccount[];
  warnings: string[];
  permissions: VerifyResult["permissions"];
  providerName: string | null;
  serverTimeSkewMs: number | null;
}

/**
 * What `verify` answers with when it was given raw credentials instead of a connection.
 *
 * The provider's own account descriptions, verbatim, because nothing was stored and so
 * nothing has a row id to report. Deliberately a different shape from
 * `VerifiedConnection` rather than the same one with `id: ""` in it: an empty string in
 * an id field is a value some caller will eventually pass to something that expects a
 * uuid, and the failure will be a long way from here.
 */
export type VerifiedCredential = VerifyResult & { provider: string };

/* ------------------------------------------------------------------ */
/* Shared helpers                                                      */
/* ------------------------------------------------------------------ */

/**
 * The provider named in the body, refused by name if this build has never heard of it.
 *
 * `providers.descriptor` throws on an unknown id, but it throws the registry's message
 * about its own invariants. A trader who picked a provider from a stale tab deserves the
 * sentence that says which id was not recognised.
 */
function descriptorFor(body: Record<string, unknown>, field: string): ProviderDescriptor {
  const providerId = requireString(body, field);
  if (!providers.has(providerId)) {
    throw badRequest(`"${providerId}" is not a provider this build knows about.`);
  }
  return providers.descriptor(providerId);
}

/**
 * The credential fields, checked against what the descriptor says it needs.
 *
 * Positive validation only: every `required` field must be present and non-blank, and a
 * field the descriptor does not declare is passed through rather than refused. That
 * asymmetry is deliberate. A missing required field is a form the trader can fix and the
 * message names it. An *extra* field is not necessarily a mistake — `withServerSecrets`
 * adds this deployment's own values under names no `AuthField` declares, and an OAuth
 * exchange yields a refresh token no form ever rendered — so refusing extras would fail
 * connections whose descriptor was never the thing that was wrong.
 *
 * The two ceilings are the concession that comes with that leniency. Whatever arrives
 * here is sealed and stored, so an unbounded `credentials` object is an unbounded write
 * behind one authenticated request. Neither limit is reachable by a real provider: the
 * widest descriptor in the registry declares three fields, and the longest real
 * credential is an Ed25519 PEM at a few hundred bytes.
 *
 * Field *names* may appear in a message — they come from a descriptor. A field *value*
 * never does, here or anywhere else in this file.
 */
const MAX_CREDENTIAL_FIELDS = 24;
const MAX_CREDENTIAL_BYTES = 8192;

function checkCredentials(
  descriptor: ProviderDescriptor,
  credentials: Record<string, string>,
): void {
  const names = Object.keys(credentials);
  if (names.length > MAX_CREDENTIAL_FIELDS) {
    throw badRequest(`A credential may not carry more than ${MAX_CREDENTIAL_FIELDS} fields.`);
  }
  let bytes = 0;
  for (const name of names) bytes += name.length + (credentials[name]?.length ?? 0);
  if (bytes > MAX_CREDENTIAL_BYTES) {
    throw badRequest(`That credential is larger than the ${MAX_CREDENTIAL_BYTES} bytes allowed.`);
  }

  for (const field of descriptor.authFields) {
    if (!field.required) continue;
    const value = credentials[field.name];
    if (value === undefined || value.trim() === "") {
      throw badRequest(`${descriptor.name} needs "${field.label}" to connect.`);
    }
  }
}

/**
 * Release whatever an adapter holds, and never let the cleanup become the failure.
 *
 * The same rule `sync/engine.ts` states at `closeQuietly`: a `close()` that throws while
 * the interesting work has already succeeded would replace a result the caller wanted
 * with an error about housekeeping. Nothing in this file has anything to roll back by the
 * time it runs.
 */
async function closeQuietly(adapter: ProviderAdapter, log: LoggerLike): Promise<void> {
  try {
    await adapter.close?.();
  } catch (error) {
    log.warn("An adapter failed to close.", { error: redact(String(error)) });
  }
}

/**
 * One account the provider reported, as a row.
 *
 * `capabilities` is written as SQL `NULL` when the adapter did not narrow the account,
 * never as `[]`. Migration 0008 gives the two opposite meanings — null is "everything the
 * descriptor declares", empty is "nothing" — and collapsing them would silence every sync
 * for an account whose adapter simply had nothing to say.
 *
 * `provider_name` is omitted rather than blanked when `verify()` did not report one,
 * because this row is upserted and a reconnect must not overwrite a name a later sync
 * discovered. PostgREST builds its `DO UPDATE SET` list from the keys present in the
 * payload, so an absent key leaves the stored value alone — which is also why `balance`,
 * `equity` and `last_synced_at` survive a reconnect without being mentioned here.
 *
 * An account with a blank `externalId` is refused rather than stored. It is half of the
 * `(user_id, connection_id, external_id)` uniqueness key, so a blank one means the second
 * such account silently overwrites the first — a trader's futures history replaced by
 * their spot history, with nothing anywhere reporting a problem.
 */
function accountRow(
  connectionId: string,
  account: ProviderAccount,
  providerName: string | null,
): Row {
  const externalId = account.externalId.trim();
  if (externalId === "") {
    throw dataIntegrityError(
      "An account arrived with no id of its own. That id is part of the key each account " +
        "row is stored under, so a blank one would have the next account overwrite this one.",
    );
  }
  return {
    connection_id: connectionId,
    external_id: externalId,
    label: account.label.trim() === "" ? externalId : account.label,
    segment: account.segment,
    currency: account.currency,
    settle_asset: account.settleAsset,
    environment: account.environment,
    login: account.login,
    server: account.server,
    capabilities: account.capabilities ?? null,
    ...(providerName === null ? {} : { provider_name: providerName }),
    raw: account.raw ?? {},
  };
}

/**
 * The stored accounts of one connection, as the browser reads them.
 *
 * The provider id is lent onto each row for the same reason `readConnections` lends it:
 * `toPublicAccount` intersects the stored `capabilities` against the registry's list, and
 * an account row has no `provider_id` of its own because it hangs off the connection.
 */
async function publicAccounts(
  ctx: ActionContext,
  connectionId: string,
  providerId: string,
): Promise<PublicAccount[]> {
  const rows = await loadAccounts(ctx, connectionId);
  return rows.map((row) => toPublicAccount({ ...row, provider_id: providerId }));
}

/* ------------------------------------------------------------------ */
/* connect                                                             */
/* ------------------------------------------------------------------ */

/**
 * Check a credential, and store it only if the provider accepted it.
 *
 * THE ORDER IS THE ENTIRE SAFETY PROPERTY, so it is spelled out rather than left to be
 * read off the code:
 *
 *   1. Resolve the descriptor. An unknown provider is refused before anything is read.
 *   2. Validate the credential against the fields that descriptor declares.
 *   3. Merge this deployment's own secrets in — MetaApi's token, which belongs to the
 *      deployment and not to the trader.
 *   4. `adapter.verify()`. NOTHING IS PERSISTED BEFORE THIS RETURNS.
 *   5. Only then write: the connection row, the sealed credential, the account rows.
 *   6. Answer with `verified: true` and every warning `verify()` produced.
 *
 * Step 4 before step 5 is what makes a failure mean "nothing happened". Reversed, a
 * mistyped key leaves a connection stuck in `error` that the trader has to find and
 * delete before they can try again — and the row it leaves behind holds a credential that
 * does not work, which is worse than holding none.
 *
 * ONLY THE TRADER'S OWN FIELDS ARE SEALED. `verify()` is given the merged credential;
 * `storeCredential` is given the fields that arrived on the request. The deployment's
 * secret is the same value for every trader and is not theirs to hold: sealing it into a
 * per-connection ciphertext would mean rotating it required re-sealing every row in the
 * table. `withServerSecrets` in `runtime.ts` argues this at length.
 */
export async function connectAction(ctx: ActionContext): Promise<ConnectResult> {
  const descriptor = descriptorFor(ctx.body, "providerId");
  const supplied = requireCredentials(ctx.body);
  checkCredentials(descriptor, supplied);

  const label = optionalString(ctx.body, "label") ?? descriptor.name;
  const environment = readEnvironment(ctx.body);

  // Stored, not discarded. `provider_connections.options` is a `jsonb not null default
  // '{}'` column in migration 0008, declared for exactly this: the non-secret half of a
  // connection's settings — a MetaTrader server name, a broker region — kept strictly
  // apart from the sealed credential. A descriptor's `AuthField` decides which of the two
  // a field belongs in, and anything that arrives here has already been through
  // `optionalOptions`, so it is a flat map of strings rather than arbitrary JSON.
  const options = optionalOptions(ctx.body);

  // A row-shaped value rather than a row. This is the one case `openAdapter`'s
  // `credentials` override was added for: verifying runs before any row exists, so the
  // id it would otherwise decrypt against is never read. Going through `openAdapter`
  // rather than `providers.create` directly is what gets this the provider's shared
  // limiter, so a trader retrying a rejected key cannot spend the budget a syncing
  // trader is relying on.
  const unsaved: Row = { id: "", provider_id: descriptor.id, environment };
  const adapter = await openAdapter(ctx, { connection: unsaved, credentials: supplied });

  let result: VerifyResult;
  try {
    result = await adapter.verify();
  } finally {
    await closeQuietly(adapter, ctx.log);
  }

  const connectionId = await persist(ctx, {
    descriptor,
    label,
    environment,
    credentials: supplied,
    options,
    result,
  });

  const accounts = await publicAccounts(ctx, connectionId, descriptor.id);

  ctx.log.info("Connected a provider.", {
    providerId: descriptor.id,
    connectionId,
    accounts: accounts.length,
    warnings: result.warnings.length,
  });

  return { connectionId, accounts, verified: true, warnings: result.warnings };
}

/**
 * The three writes, and what happens when the second or third of them fails.
 *
 * The connection row has to go first: `provider_credentials.connection_id` and
 * `provider_accounts.connection_id` are both foreign keys to it, and the connection id is
 * also the additional authenticated data the credential is sealed under — so neither can
 * exist before the row does. There is no way to reorder around that.
 *
 * WHICH MEANS A PARTIAL FAILURE IS POSSIBLE, AND IT IS COMPENSATED RATHER THAN IGNORED.
 * This function has no transaction to lean on; PostgREST offers none across three
 * statements. So a failure after the insert deletes the connection row, and the
 * `ON DELETE CASCADE` on both children takes the credential and any accounts already
 * written with it. The trader sees the original error and a database with nothing new in
 * it, which is the promise `connect` makes.
 *
 * The invariant that must never break is *a connection row with no credential behind it*:
 * that row reads as connected, syncs into an `auth` failure on every attempt, and offers
 * no way to supply the missing key short of deleting it. So the row is inserted as
 * `pending` — the column's own default — and only moved to `connected` once the credential
 * and the accounts are down. A rollback that itself fails therefore leaves a `pending`
 * connection, which the UI already renders as unfinished, rather than a `connected` one
 * that lies.
 *
 * `last_verified_at` is written at insert, not at the end. It records that `verify()`
 * succeeded, and it did, before any of this ran.
 */
async function persist(
  ctx: ActionContext,
  input: {
    descriptor: ProviderDescriptor;
    label: string;
    environment: string;
    credentials: Record<string, string>;
    options: Record<string, string> | undefined;
    result: VerifyResult;
  },
): Promise<string> {
  const repo = ctx.repo.scoped(ctx.caller.userId);

  const connection = await repo.insert(TABLES.connections, {
    provider_id: input.descriptor.id,
    label: input.label,
    status: "pending",
    environment: input.environment,
    last_verified_at: systemClock.iso(),
    last_error: "",
    // Omitted rather than sent as `{}` when there is nothing to store, so the column's
    // own default supplies it and this code does not restate a default the schema owns.
    ...(input.options === undefined ? {} : { options: input.options }),
  });

  const connectionId = String(connection["id"] ?? "");
  if (connectionId === "") {
    throw dataIntegrityError(
      "A connection was stored without an id, so nothing can be hung off it.",
    );
  }

  try {
    await storeCredential(ctx, connectionId, input.credentials);
    await writeAccounts(ctx, connectionId, input.result);
    await repo.update(TABLES.connections, { id: connectionId }, { status: "connected" });
    return connectionId;
  } catch (error) {
    await undo(ctx, connectionId);
    throw error;
  }
}

/**
 * Remove a connection that was only half written, and never mask the reason it was.
 *
 * A failure here is logged and swallowed: the caller is about to rethrow the error that
 * caused the rollback, and replacing it with "the rollback also failed" would lose the
 * only sentence that says what the trader should do differently. The row left behind is
 * `pending`, which is the state the UI shows as an unfinished connection.
 */
async function undo(ctx: ActionContext, connectionId: string): Promise<void> {
  try {
    await ctx.repo.scoped(ctx.caller.userId).delete(TABLES.connections, { id: connectionId });
  } catch (error) {
    ctx.log.error("Could not roll back a half-written connection.", {
      connectionId,
      error: redact(String(error)),
    });
  }
}

/**
 * The accounts `verify()` reported, stored under the connection.
 *
 * `upsert` and not `insert`, on `(user_id, connection_id, external_id)`, because this runs
 * on a reconnect as well as on a first connect: the same three accounts arrive again and
 * an insert would either duplicate them or fail on the unique index. It is also how a
 * sub-account opened after the first connect appears — `verify` on an existing connection
 * calls straight through to here.
 *
 * A credential that verified but listed nothing is stored rather than refused. It happens:
 * a brand-new exchange account with no sub-accounts created yet, or a MetaApi token whose
 * matching terminal has not finished provisioning. The key works, which is what `connect`
 * was asked to establish, and the account list is a thing the next `verify` or sync will
 * fill in.
 */
async function writeAccounts(
  ctx: ActionContext,
  connectionId: string,
  result: VerifyResult,
): Promise<void> {
  if (result.accounts.length === 0) return;
  const rows = result.accounts.map((account) =>
    accountRow(connectionId, account, result.providerName),
  );
  await ctx.repo.scoped(ctx.caller.userId).upsert(TABLES.accounts, rows, CONFLICT_KEYS.accounts);
}

/* ------------------------------------------------------------------ */
/* connections                                                         */
/* ------------------------------------------------------------------ */

/**
 * Every connection this trader has, with accounts, balances, open positions and devices.
 *
 * The bulk of the body is `readConnections`, which issues five queries regardless of how
 * many connections exist and groups them in memory — the reasoning for that shape is in
 * `actions/public.ts` and is not repeated here. What matters at this level is that this
 * handler reaches no provider and decrypts nothing: it renders what has already been
 * stored. A connection whose key was revoked an hour ago still lists here, with the
 * `last_error` that says so, because a page that hid it would leave the trader with no
 * way to reconnect it.
 *
 * `connector` is added by a sixth query, on the same principle: one read for the page
 * rather than one per connection. It is attached only where a device exists, so nothing
 * changes for a trader who has never paired one, and the field is optional on the wire so
 * a browser running the previous build ignores it.
 *
 * The `status` on each device is computed here, from `last_seen_at` against the clock, and
 * is not a column. `repo/connector.ts`'s `deriveDeviceStatus` carries the argument for
 * why; the short version is that the signal is a heartbeat that did *not* arrive, and a
 * machine that has gone to sleep is not going to write a row saying so.
 */
export async function connectionsAction(
  ctx: ActionContext,
): Promise<{ connections: ConnectionWithConnector[] }> {
  const repo = ctx.repo.scoped(ctx.caller.userId);
  const [connections, devicesByConnection] = await Promise.all([
    readConnections(repo),
    readConnectorDevices({ repo, clock: systemClock }),
  ]);

  return {
    connections: connections.map((connection) => {
      const connector = devicesByConnection.get(connection.id);
      return connector === undefined ? connection : { ...connection, connector };
    }),
  };
}

/* ------------------------------------------------------------------ */
/* verify                                                              */
/* ------------------------------------------------------------------ */

/**
 * Re-check a stored connection, or check a credential that has not been stored yet.
 *
 * WHY ONE ACTION ANSWERS TWO QUESTIONS
 * The frontend calls this with `{connectionId}` — re-checking a connection from its card.
 * The connect wizard checks a key *before* storing it, and the shape it sends is
 * `{provider, credentials}`. These are the same question asked of two different sources
 * for the credential, and splitting them into two actions would mean two names for one
 * operation on a frozen wire contract. So the body decides: a `connectionId` reads the
 * sealed credential, anything else expects the raw fields.
 *
 * The two return *different shapes*, and that is deliberate rather than sloppy. Checking a
 * stored connection returns stored accounts, each with the row id the UI needs to sync it.
 * Checking a loose credential has nothing stored and therefore no ids, so it returns the
 * provider's own account descriptions verbatim — see `VerifiedCredential`.
 *
 * WHY A FAILURE IS RECORDED AND THEN RETHROWN
 * A revoked key must leave a mark. Returning `ok: false` quietly would let the connection
 * card keep saying "connected" until the next sync failed, and the trader would learn
 * about it from an empty dashboard rather than from the thing they just clicked. So the
 * status and `last_error` are written first, and the original error — which carries the
 * sentence naming the fix — is what the browser receives.
 */
export async function verifyAction(
  ctx: ActionContext,
): Promise<VerifiedConnection | VerifiedCredential> {
  const connectionId = optionalString(ctx.body, "connectionId");
  if (connectionId === undefined) return verifyCredential(ctx);
  return verifyConnection(ctx, connectionId);
}

/**
 * Check a credential that no row holds yet.
 *
 * Persists nothing, which is the point: a trader who mistypes a secret is told so before
 * anything is stored, and a key that turns out to carry withdrawal rights can be refused
 * before it has ever been written down. This is the path `connect` runs first, minus the
 * three writes.
 */
async function verifyCredential(ctx: ActionContext): Promise<VerifiedCredential> {
  const descriptor = descriptorFor(ctx.body, "provider");
  const credentials = requireCredentials(ctx.body);
  checkCredentials(descriptor, credentials);

  const unsaved: Row = {
    id: "",
    provider_id: descriptor.id,
    environment: readEnvironment(ctx.body),
  };
  const adapter = await openAdapter(ctx, { connection: unsaved, credentials });

  try {
    const result = await adapter.verify();
    ctx.log.info("Checked a credential that is not stored.", {
      providerId: descriptor.id,
      accounts: result.accounts.length,
      warnings: result.warnings.length,
    });
    return { ...result, provider: descriptor.id };
  } finally {
    await closeQuietly(adapter, ctx.log);
  }
}

/**
 * Re-check a connection that already exists, and bring its account list up to date.
 *
 * The accounts are written before they are read back, so a sub-account the trader opened
 * after connecting appears on this call rather than after the next sync. `writeAccounts`
 * upserts on `(user_id, connection_id, external_id)`, so the three that were already there
 * are updated rather than duplicated.
 *
 * An account the provider has *stopped* reporting is deliberately not deleted. It may be a
 * closed sub-account, and it may equally be a key whose permissions were narrowed this
 * morning — and the trader's stored history hangs off that row by foreign key, so deleting
 * it on the strength of one API response would take a year of trades with it. Disconnect
 * with purge is the explicit way to remove data.
 */
async function verifyConnection(
  ctx: ActionContext,
  connectionId: string,
): Promise<VerifiedConnection> {
  const connection = await loadLiveConnection(ctx, connectionId);
  const providerId = String(connection["provider_id"] ?? "");
  const repo = ctx.repo.scoped(ctx.caller.userId);
  const adapter = await openAdapter(ctx, { connection });

  let result: VerifyResult;
  try {
    result = await adapter.verify();
  } catch (error) {
    // `redact` because an adapter may have folded a provider's echo of the request into
    // its message, and this string is stored and later shown. The error itself is rethrown
    // unchanged so the browser still gets its kind and its `retryable` flag.
    await repo.update(
      TABLES.connections,
      { id: connectionId },
      {
        status: "error",
        last_error: redact(error instanceof Error ? error.message : String(error)),
      },
    );
    throw error;
  } finally {
    await closeQuietly(adapter, ctx.log);
  }

  await writeAccounts(ctx, connectionId, result);
  await repo.update(
    TABLES.connections,
    { id: connectionId },
    { status: "connected", last_verified_at: systemClock.iso(), last_error: "" },
  );

  const accounts = await publicAccounts(ctx, connectionId, providerId);
  ctx.log.info("Re-checked a connection.", {
    providerId,
    connectionId,
    accounts: accounts.length,
    warnings: result.warnings.length,
  });

  return {
    ok: true,
    accounts,
    warnings: result.warnings,
    permissions: result.permissions,
    providerName: result.providerName,
    serverTimeSkewMs: result.serverTimeSkewMs,
  };
}

/* ------------------------------------------------------------------ */
/* disconnect                                                          */
/* ------------------------------------------------------------------ */

/**
 * What is known about access at the provider's end, which is a separate question from whether
 * FortaFlow has disconnected. Nothing here is assumed: each value names its evidence.
 *
 * - `nothing_to_revoke`  MetaTrader, and no computer was ever paired.
 * - `connector_stopped`  every paired computer called after losing access and was refused, or
 *                        reported deleting its pairing.
 * - `awaiting_connector` at least one paired computer has done neither yet. It cannot send
 *                        anything, but it may still be running and still holds a dead token.
 * - `manual`             an exchange API key. No supported exchange lets a read-only key be
 *                        deleted through its API, so it works there until the trader deletes it.
 * - `unknown`            the connection was already gone, and what was known went with it.
 */
export type ProviderSideState =
  "nothing_to_revoke" | "connector_stopped" | "awaiting_connector" | "manual" | "unknown";

export interface DisconnectResult {
  ok: true;
  /** `already_*`: an earlier request had done it. Still a success. */
  outcome: "disconnected" | "already_disconnected" | "deleted" | "already_removed";
  disconnectedAt: string | null;
  /** False with `purge` requested means the deletion failed after the disconnect succeeded. */
  historyDeleted: boolean;
  providerSide: { state: ProviderSideState; computers: number; confirmed: number };
  warning: string | null;
}

/**
 * Disconnect, and optionally delete the history behind it.
 *
 * The database does it in one transaction (migration 0031): the credential is deleted, paired
 * computers are revoked, unused codes expire, open jobs are cancelled, and any write that was
 * on its way is refused. This reads back that nothing is left before saying it worked. If that
 * transaction fails, nothing has changed and the request fails: there is no half-done state.
 *
 * `purge` deletes the connection with its accounts and every synced row, and is a second step.
 * If only that step fails, the trader is told exactly that. Absent means keep the history.
 *
 * Asking again is a success. After a purge there is no row left to tell "yours, already
 * deleted" from "never existed" or "somebody else's", and all three get the same answer.
 */
export async function disconnectAction(ctx: ActionContext): Promise<DisconnectResult> {
  const connectionId = requireString(ctx.body, "connectionId");
  const purge = optionalBoolean(ctx.body, "purge") ?? false;
  const repo = ctx.repo.scoped(ctx.caller.userId);

  const state = await repo.disconnectConnection(connectionId);
  if (state === undefined) {
    return {
      ok: true,
      outcome: "already_removed",
      disconnectedAt: null,
      historyDeleted: true,
      providerSide: { state: "unknown", computers: 0, confirmed: 0 },
      warning: null,
    };
  }
  if (state.remaining !== 0) {
    throw new Error(`disconnect left ${state.remaining} live rows behind`);
  }

  const providerSide = providerSideOf(state);
  let historyDeleted = false;
  let purgeFailed = false;
  if (purge) {
    try {
      // False means a concurrent request deleted it first, which is what was asked for.
      await repo.purgeConnection(connectionId);
      historyDeleted = true;
    } catch (error) {
      purgeFailed = true;
      ctx.log.error("A connection was disconnected but its history could not be deleted.", {
        connectionId,
        error: redact(String(error)),
      });
    }
  }

  const outcome = historyDeleted
    ? "deleted"
    : state.changed
      ? "disconnected"
      : "already_disconnected";
  ctx.log.info("Disconnected a connection.", {
    providerId: state.providerId,
    connectionId,
    outcome,
    providerSide: providerSide.state,
  });

  const sentences = [
    purgeFailed
      ? "Disconnected, but its history could not be deleted. Nothing new will be stored. Try deleting it again."
      : null,
    providerSentence(state, providerSide.state),
    // Always said when it is true: a page loaded before this version reads "no warning" as
    // "everything was deleted".
    historyDeleted || purgeFailed ? null : "The imported history has been kept.",
  ].filter((sentence) => sentence !== null);

  return {
    ok: true,
    outcome,
    disconnectedAt: state.disconnectedAt,
    historyDeleted,
    providerSide,
    warning: sentences.length === 0 ? null : sentences.join(" "),
  };
}

function providerSideOf(state: DisconnectState): DisconnectResult["providerSide"] {
  const { total, confirmed } = state.devices;
  const connector =
    providers.has(state.providerId) &&
    providers.descriptor(state.providerId).auth.kind === "connector";
  const known: ProviderSideState = !connector
    ? "manual"
    : total === 0
      ? "nothing_to_revoke"
      : confirmed === total
        ? "connector_stopped"
        : "awaiting_connector";
  return { state: known, computers: total, confirmed };
}

/** The half FortaFlow cannot do, in words. Null when there is nothing left to do. */
function providerSentence(state: DisconnectState, known: ProviderSideState): string | null {
  if (known === "manual") {
    const name = providers.has(state.providerId)
      ? providers.descriptor(state.providerId).name
      : "the provider";
    return `FortaFlow has deleted its copy of your API key, but the key itself still works at ${name} until you delete it there.`;
  }
  if (known === "awaiting_connector") {
    return "FortaFlow no longer accepts anything from your paired computer, but has not yet confirmed that the connector on it has stopped. To finish there, close it and run: python -m fortaflow_connector unpair";
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* connector-pair                                                      */
/* ------------------------------------------------------------------ */

/**
 * Mint a one-time pairing code for one of the caller's own connections.
 *
 * THIS IS THE ONLY WAY A PAIRING CODE COMES INTO EXISTENCE, AND THE ONLY TIME IT IS SEEN.
 * `connector_pairings` has no `code` column — only `code_hash` — so after this function
 * returns, the plaintext exists in exactly one place: the response body on its way to the
 * browser that asked for it. Nothing logs it, nothing stores it, and there is no second
 * endpoint that reads it back. A trader who closes the panel mints a new one.
 *
 * TENANCY COMES FROM THE JWT AND NOTHING ELSE.
 * The only field read from the body is `connectionId`, and it is a value an attacker
 * chooses, so it is resolved through `loadConnection` — the same boundary `verify` and
 * `disconnect` use. That read is scoped to `ctx.caller.userId` and RLS compares the same
 * column to `auth.uid()` independently. A `connectionId` belonging to someone else
 * therefore fails as "that connection does not exist", identical to a uuid that was never
 * a connection at all: confirming the row exists would turn this into an oracle for
 * whether a given id is a real connection somewhere in the system, and would do it on the
 * one endpoint whose success hands out a credential. There is no `userId` field in this
 * request, and adding one that was merely *validated* would be the start of the refactor
 * that later trusts it.
 */
export async function connectorPairAction(ctx: ActionContext): Promise<ConnectorPairResult> {
  const connectionId = requireString(ctx.body, "connectionId");

  // Throws "that connection does not exist" for a connection that is not this caller's, and
  // refuses one that has been disconnected: a new code would let a computer back in.
  // Nothing below runs until it has passed.
  await loadLiveConnection(ctx, connectionId);

  const { code, expiresAt } = await mintPairing({
    repo: ctx.repo.scoped(ctx.caller.userId),
    connectionId,
    clock: systemClock,
  });

  // No log line here, at any level. A pairing code in a log is a pairing code in whatever
  // ships the logs, and this one is a credential for the ten minutes it lives.
  return { code, expiresAt };
}

/* ------------------------------------------------------------------ */
/* connector-revoke                                                    */
/* ------------------------------------------------------------------ */

/**
 * Revoke one of the caller's own devices.
 *
 * IDEMPOTENT ON PURPOSE. Revoking a device that is already revoked returns `revoked: true`
 * rather than an error, and skips the write. The trader is asking for a state, not for an
 * event, and every honest way of arriving here twice — a double click, a retry after a
 * timeout that actually succeeded, a stale card in another tab — describes a machine that
 * is already disconnected. An error there would say the revoke had failed, which is the
 * opposite of the truth, and would leave someone hunting for a device that is already
 * dead.
 *
 * Tenancy is the scoped handle, exactly as in `connector-pair`. `findDevice` returns
 * undefined for a device that is not this caller's *and* for one that never existed,
 * because the handle's filter simply does not match — so both produce the same sentence,
 * and the response cannot be used to confirm that a device id is real.
 */
export async function connectorRevokeAction(ctx: ActionContext): Promise<ConnectorRevokeResult> {
  const deviceId = requireString(ctx.body, "deviceId");
  const repo = ctx.repo.scoped(ctx.caller.userId);

  const device = await findDevice({ repo, deviceId });
  if (device === undefined) {
    throw badRequest("That connector device does not exist.");
  }

  // Already revoked: the requested state is the current state, so there is nothing to do
  // and no reason to overwrite the timestamp that records when it actually happened.
  if (device.revokedAt !== null) return { revoked: true };

  await revokeDevice({ repo, deviceId, clock: systemClock });
  ctx.log.info("A connector device was revoked.", { deviceId });
  return { revoked: true };
}
