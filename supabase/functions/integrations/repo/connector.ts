/**
 * Pairing codes, device liveness and revocation — the persistence half of the MT5
 * connector's pairing surface.
 *
 * WHY THIS IS A SEPARATE MODULE AND NOT PART OF `actions/connections.ts`
 * Everything here is about two tables that no other action touches, and one of them holds
 * a credential. Keeping the reads and writes in one small file means the answer to "can a
 * pairing code or a device token reach the browser" is a single file's worth of reading
 * rather than a search of a 700-line action module. The action layer above calls these and
 * shapes errors; it never names a column.
 *
 * WHY `sha256Hex` IS WRITTEN OUT HERE RATHER THAN IMPORTED FROM `connector/shared.ts`
 * Not a second discipline — the same one, and it has to be byte-for-byte the same or
 * pairing silently never matches. It is copied because it cannot be imported: that module
 * imports supabase-js and reads `Deno.env`, and `tests/architecture/testability.test.ts`
 * forbids both in every module under `integrations/` except three entry points. The
 * dependency between the two functions also already runs connector -> integrations
 * (`connector/pair.ts` imports `core/errors.ts`), so importing back would be a cycle
 * across a function boundary. `tests/security/connector-pairing.test.ts` closes that gap in
 * two moves rather than one: it pins this copy against the published SHA-256 vectors, and it
 * reads the other copy as text and requires the two declarations to be identical character
 * for character. Only this side can be executed from a test — that is the whole reason the
 * copy exists — so "both agree with the standard" is not a proof that is available here.
 * Byte equality with a copy that is itself pinned to the standard is the stronger form
 * anyway: it fails on a divergence in the hash, the encoding, the padding or the case, where
 * equal digests on a handful of inputs would not.
 *
 * WHAT THIS MODULE WILL NOT RETURN
 * No function here returns `code_hash` or `token_hash`, and no return type has a field
 * that could carry one. `ConnectorDeviceRow` is built column by column from a named list
 * (`toDeviceRow`), so the secret columns are not referenced anywhere in this file after
 * they are written. The reason that matters more than the reason it looks like belt and
 * braces: the port's `select` is `select("*")` in `repo/db.ts`, so the *wire* read from
 * Postgres does carry `token_hash` into this function's memory. The port offers no column
 * projection and `repo/db.ts` is not this change's to edit, so the projection is enforced
 * at this module's boundary instead — `toDeviceRow` is the narrowest point every device
 * row passes through, and nothing above it ever sees a full row.
 */

import type { Row, ScopedRepo } from "./port.ts";
import type { ClockLike } from "../sync/ports.ts";

/**
 * The two tables this module owns.
 *
 * Deliberately not added to `repo/tables.ts`. Those names are the sync engine's shared
 * vocabulary and every one of them is referenced from several files; these two are read
 * and written from here and nowhere else, so putting them here keeps the pairing tables
 * from looking like part of the provider-data surface that the engine upserts into.
 */
export const CONNECTOR_TABLES = {
  pairings: "connector_pairings",
  devices: "connector_devices",
} as const;

/* ------------------------------------------------------------------ */
/* The pairing code                                                    */
/* ------------------------------------------------------------------ */

/**
 * Crockford's base32 alphabet: the digits and the uppercase letters, minus I, L, O and U.
 *
 * I/1, L/1 and O/0 are the pairs a person reading a code off a screen confuses, and U is
 * dropped so a random draw cannot spell something the trader has to read out to support.
 * That leaves exactly 32 symbols, which is also what makes the draw below unbiased.
 */
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/**
 * Twelve symbols, so 60 bits. Uppercase, no separators.
 *
 * WHY 12 AND NOT 6, AND WHY NOT 32
 * The code has to survive being read off a browser on one machine and typed into a
 * Command Prompt on another — often an RDP session to a VPS, where clipboard sharing is
 * exactly the thing that is not working when someone is setting this up for the first
 * time. Twelve characters is one line, one glance, no grouping to mistype.
 *
 * 60 bits against the 10-minute life below: the whole space is 1.15e18 codes, and at
 * most one is live per connection because minting invalidates the last one. An attacker
 * who could sustain a million guesses a second at the pair endpoint for the entire
 * window gets 6e8 attempts, or a 5e-10 chance of landing on a given live code — and an
 * Edge Function does not serve a million requests a second. Scale that by ten thousand
 * codes live simultaneously across every tenant and it is still 5e-6 at a request rate
 * nothing could actually deliver.
 *
 * The offline direction is the one the length is really chosen for. A database dump
 * yields `code_hash` and `expires_at`, so an attacker knows which hashes are live, and
 * SHA-256 over a 60-bit space is 1.15e18 hashes with no dictionary and no stretching to
 * slow it down. At 1e11 hashes a second — a serious GPU rig — ten minutes buys 6e13
 * attempts, 0.005% of the space. So the expiry is what makes the unsalted fast hash safe
 * here, not the hash choice, and the two numbers are not independent: lengthen the
 * lifetime and this argument needs redoing, not just re-stating.
 *
 * NO SEPARATORS ON PURPOSE. `connector/pair.ts` hashes the string it is given after a
 * trim and nothing else — no case folding, no stripping of dashes — so the code that is
 * shown has to be the code that is hashed, character for character. A displayed
 * `ABCD-EFGH-JKMN` invites a trader to type it without the dashes, and the failure is
 * indistinguishable from a wrong code.
 */
const CODE_LENGTH = 12;

/** 60 bits, stated so a test can assert the length and the alphabet did not drift. */
export const PAIRING_CODE_BITS = 60;

/**
 * Ten minutes.
 *
 * Long enough to walk to the trading machine, log into a VPS and type twelve characters,
 * including one retry. Short enough that the code in a screenshot, a support thread or a
 * chat log is already dead by the time anyone else reads it — which is the property
 * `0012_mt5_connector.sql` §1 asks for when it says a code that stays valid for a day is
 * a code that stays valid in a chat log.
 */
export const PAIRING_CODE_TTL_MS = 10 * 60 * 1000;

/**
 * A fresh pairing code.
 *
 * `crypto.getRandomValues` and never `Math.random`: `Math.random` is seeded from
 * observable state and is not required to be unpredictable by any specification, so a
 * code drawn from it is a code an attacker can sometimes narrow to a handful of guesses.
 *
 * `% CODE_ALPHABET.length` is uniform here because 256 is an exact multiple of 32. That
 * is the modulo-bias trap not being stepped in rather than not existing — the same three
 * lines over a 10-symbol alphabet would make the first six symbols measurably likelier,
 * and the bit count above would be an overstatement.
 */
export function generatePairingCode(): string {
  const bytes = new Uint8Array(CODE_LENGTH);
  crypto.getRandomValues(bytes);
  let code = "";
  // `charAt` rather than an index, so `noUncheckedIndexedAccess` does not force a `??`
  // fallback that would silently shorten the code if the arithmetic above ever changed.
  for (const byte of bytes) code += CODE_ALPHABET.charAt(byte % CODE_ALPHABET.length);
  return code;
}

/**
 * SHA-256 of a secret, lowercase hex — the only form of a pairing code this system keeps.
 *
 * Identical in algorithm and encoding to `connector/shared.ts`'s function of the same
 * name, because that is the side that hashes the trader's typed code and looks the row
 * up. Any divergence here fails as "that pairing code is not valid" for every trader at
 * once, with nothing in the logs to say why, which is why the test vectors are pinned.
 */
export async function sha256Hex(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/* ------------------------------------------------------------------ */
/* Minting                                                             */
/* ------------------------------------------------------------------ */

/** What minting produces. The plaintext code exists nowhere else, ever. */
export interface MintedPairing {
  code: string;
  expiresAt: string;
}

/**
 * Expire every unclaimed pairing for a connection. Returns how many were retired.
 *
 * WHY MINTING INVALIDATES THE PREVIOUS CODE
 * A trader who clicks "Connect MT5", gets distracted, and clicks it again would otherwise
 * leave two live codes on their account and only ever use one. The other stays valid for
 * the rest of its window with nothing on screen still showing it, so nobody would notice
 * it being used. One live code per connection means the code on screen is the only code
 * that exists, and closing the panel is enough to end the exposure.
 *
 * WHY `expires_at` MOVES INSTEAD OF THE ROW BEING DELETED
 * `claim_connector_pairing` matches on `expires_at > p_now`, so setting `expires_at` to
 * now is exactly the predicate the claim already evaluates — no second notion of
 * "invalid" that the claim would have to learn about. Deleting the row would also erase
 * the audit answer to "was a code ever minted for this connection", which §1 of the
 * migration keeps a claimed pairing around specifically to preserve.
 *
 * Racing a claim is safe in both orders. If the claim commits first it sets `claimed_at`,
 * the `claimed_at is null` filter here no longer matches it, and a pairing the trader
 * just completed is not clobbered. If this commits first the claim's `expires_at > p_now`
 * fails and the connector is told to generate a new code, which is what the trader is
 * looking at.
 */
export async function invalidateUnclaimedPairings(input: {
  repo: ScopedRepo;
  connectionId: string;
  clock: ClockLike;
}): Promise<number> {
  const now = input.clock.iso();
  return await input.repo.update(
    CONNECTOR_TABLES.pairings,
    // `claimed_at: null` becomes `is.null` in `repo/db.ts`'s `applyWhere` and an exact
    // `=== null` in the in-memory double, which is why the insert below writes an
    // explicit null rather than omitting the column.
    { connection_id: input.connectionId, claimed_at: null },
    { expires_at: now, updated_at: now },
  );
}

/**
 * Mint a one-time pairing code for a connection the caller already owns.
 *
 * `repo` must be a handle scoped to the authenticated caller. Tenancy is the handle's
 * job and this function never sees a user id: it does not take one, does not read one,
 * and does not write one — `ScopedRepo.insert` stamps `user_id` from the verified JWT,
 * and `connector/pair.ts` later copies tenancy off this row rather than off a request.
 * That is the invariant §2 of the migration states, held one layer earlier.
 */
export async function mintPairing(input: {
  repo: ScopedRepo;
  connectionId: string;
  clock: ClockLike;
}): Promise<MintedPairing> {
  await invalidateUnclaimedPairings(input);

  const code = generatePairingCode();
  const now = input.clock.now();
  const nowIso = new Date(now).toISOString();
  const expiresAt = new Date(now + PAIRING_CODE_TTL_MS).toISOString();

  await input.repo.insert(CONNECTOR_TABLES.pairings, {
    connection_id: input.connectionId,
    // The only trace the code leaves. There is no `code` column to write it to.
    code_hash: await sha256Hex(code),
    // Never null: `claim_connector_pairing` requires `expires_at > p_now`, so a null here
    // would make every claim miss and pairing would fail as "invalid code".
    expires_at: expiresAt,
    // Explicit, not omitted — see `invalidateUnclaimedPairings`.
    claimed_at: null,
    created_at: nowIso,
    updated_at: nowIso,
  });

  // The plaintext leaves the server here and nowhere else. It is not logged, and the row
  // above cannot reproduce it.
  return { code, expiresAt };
}

/* ------------------------------------------------------------------ */
/* Devices                                                             */
/* ------------------------------------------------------------------ */

/**
 * Three states, because a trader whose VPS died and a trader who merely closed MetaTrader
 * need different instructions, and nothing else in the system tells them apart.
 * Collapsing `terminal_offline` into `offline` would send the second one to check whether
 * their machine is powered on.
 */
export type ConnectorDeviceStatus = "connected" | "terminal_offline" | "offline";

/** A device as the connections list renders it. Nothing here is a secret. */
export interface ConnectorDeviceRow {
  id: string;
  connectionId: string;
  label: string | null;
  platform: "mt5";
  status: ConnectorDeviceStatus;
  lastSeenAt: string | null;
  mtLogin: string | null;
  mtServer: string | null;
}

/**
 * A computer whose access has been withdrawn, with what is known about it since. The last two
 * are the only evidence FortaFlow can have about a program on somebody else's computer.
 */
export interface RetiredDeviceRow {
  id: string;
  connectionId: string;
  label: string | null;
  revokedAt: string;
  /** It called after that and was refused. Null: it has not called since. */
  refusedAt: string | null;
  /** It reported deleting its pairing. Null: it never reported that. */
  unpairedAt: string | null;
}

/**
 * Three minutes, from the connector's 60-second heartbeat.
 *
 * `connector/fortaflow_connector/config.py` sets `DEFAULT_HEARTBEAT_SECONDS = 60`, and
 * `service.py`'s loop sleeps `DEFAULT_SYNC_SECONDS`, also 60, between iterations — so a
 * heartbeat that comes due one second into a sleep does not actually go out for another
 * 59, and the observed interval drifts to nearly 120 seconds without anything being
 * wrong. That rules out the two obvious windows. A window shorter than the heartbeat
 * would report a perfectly healthy connector as offline for most of every interval, and
 * one at 2x sits right on the drift, so a single slow sync flaps the card.
 *
 * 3x is two consecutive missed heartbeats before the trader is told anything, and it
 * costs at most 180 seconds of lag between a machine actually dying and the card saying
 * so. A trader whose VPS just died reads "offline" inside three minutes; a trader whose
 * connector is fine never sees it. If the heartbeat interval is ever lowered, this
 * constant is a multiple of it and not an independent number.
 */
export const DEVICE_STALE_AFTER_MS = 3 * 60 * 1000;

/**
 * Which of the three states a device is in, right now.
 *
 * DERIVED AT READ TIME AND NEVER STORED. A stored status would have to be written by
 * something at the moment a machine goes to sleep, loses power or has its network cut,
 * and a machine in any of those states writes nothing. The signal is the *absence* of a
 * heartbeat, and only a read can notice an absence.
 *
 * The boundary is inclusive of the window: at exactly `DEVICE_STALE_AFTER_MS` since the
 * last heartbeat the device is still fresh, and one millisecond later it is offline. Some
 * choice has to be made and an arbitrary one is fine, but it has to be written down or a
 * test asserting it reads as an accident.
 *
 * A null `terminal_online` resolves to `terminal_offline`, not `connected`. §2 of the
 * migration is explicit that null is not false — it means no heartbeat has said either
 * way — but the connector is demonstrably running, because it just sent a heartbeat, and
 * the only two honest readings of "running, MetaTrader unconfirmed" are this one and a
 * fourth state nobody has copy for. Requiring `=== true` for `connected` also fails in
 * the safe direction: the card never claims a terminal is feeding data on the strength of
 * a column that was never set.
 */
export function deriveDeviceStatus(input: {
  lastSeenAt: string | null;
  terminalOnline: boolean | null;
  nowMs: number;
}): ConnectorDeviceStatus {
  if (input.lastSeenAt === null) return "offline";
  const seenMs = Date.parse(input.lastSeenAt);
  // An unparseable timestamp is a device we cannot vouch for, which is `offline` rather
  // than a throw: one corrupt row must not take out the whole connections page.
  if (Number.isNaN(seenMs)) return "offline";
  if (input.nowMs - seenMs > DEVICE_STALE_AFTER_MS) return "offline";
  return input.terminalOnline === true ? "connected" : "terminal_offline";
}

/** One connection's computers: those that can send, and those that no longer can. */
export interface ConnectorDevices {
  devices: ConnectorDeviceRow[];
  retired: RetiredDeviceRow[];
}

/** A column as a non-empty string, or null. Empty and absent collapse, as they do in the UI. */
const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/** A nullable boolean column, keeping null distinct from false. */
const flag = (value: unknown): boolean | null => (typeof value === "boolean" ? value : null);

/**
 * A stored row as the wire shape, naming every column it reads.
 *
 * THIS IS THE PROJECTION. `token_hash` is not named here and appears nowhere else in this
 * file after the pair endpoint writes it, so no object this module hands back can carry
 * it — not through a spread, not through a rename, not through a later field being added
 * by copying the row. Anything that wants a new field on the wire has to add a line here,
 * which is the review point.
 *
 * `platform` is narrowed to the literal `"mt5"` rather than read from the column. The
 * column is `text` so that adding MT4 is a connector release rather than a migration, but
 * `connector/pair.ts` is the only writer of this table and refuses any platform except
 * `mt5` — nothing can serve an MT4 device, since `mt4Module` is unregistered and the
 * Python connector's `SUPPORTED_PLATFORMS` is `("mt5",)`. When MT4 does land, widen this
 * union, `integrationService.ts`'s copy of it, and the card's copy together.
 */
function toDeviceRow(row: Row, nowMs: number): ConnectorDeviceRow {
  return {
    id: String(row["id"] ?? ""),
    connectionId: String(row["connection_id"] ?? ""),
    label: text(row["label"]),
    platform: "mt5",
    status: deriveDeviceStatus({
      lastSeenAt: text(row["last_seen_at"]),
      terminalOnline: flag(row["terminal_online"]),
      nowMs,
    }),
    lastSeenAt: text(row["last_seen_at"]),
    mtLogin: text(row["mt_login"]),
    mtServer: text(row["mt_server"]),
  };
}

/**
 * Every device this caller has, live and retired, grouped by the connection it belongs to.
 *
 * One query for the whole page rather than one per connection, matching `readConnections`
 * above it: a trader with six connections costs one extra read, not six.
 *
 * A revoked device is never in `devices`: listing it there as offline would invite the trader
 * to wait for a machine that can never reconnect. It is in `retired`, which says whether that
 * computer is known to have stopped.
 *
 * Most recently seen first, nulls last, id as the tie-break. The order is stable so the
 * list does not reshuffle under a trader between two polls of the same data.
 */
export async function readConnectorDevices(input: {
  repo: ScopedRepo;
  clock: ClockLike;
}): Promise<Map<string, ConnectorDevices>> {
  const rows = await input.repo.select(CONNECTOR_TABLES.devices, { user_id: input.repo.owner });
  const nowMs = input.clock.now();

  const live = rows
    .filter((row) => text(row["revoked_at"]) === null)
    .map((row) => toDeviceRow(row, nowMs))
    .sort((a, b) => {
      const left = a.lastSeenAt === null ? -Infinity : Date.parse(a.lastSeenAt);
      const right = b.lastSeenAt === null ? -Infinity : Date.parse(b.lastSeenAt);
      if (left !== right) return right - left;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

  const retired = rows
    .flatMap((row): RetiredDeviceRow[] => {
      const revokedAt = text(row["revoked_at"]);
      if (revokedAt === null) return [];
      return [
        {
          id: String(row["id"] ?? ""),
          connectionId: String(row["connection_id"] ?? ""),
          label: text(row["label"]),
          revokedAt,
          refusedAt: text(row["refused_at"]),
          unpairedAt: text(row["unpaired_at"]),
        },
      ];
    })
    .sort((a, b) => (a.revokedAt < b.revokedAt ? 1 : a.revokedAt > b.revokedAt ? -1 : 0));

  const byConnection = new Map<string, ConnectorDevices>();
  const entry = (connectionId: string): ConnectorDevices => {
    let found = byConnection.get(connectionId);
    if (found === undefined) byConnection.set(connectionId, (found = { devices: [], retired: [] }));
    return found;
  };
  for (const device of live) entry(device.connectionId).devices.push(device);
  for (const device of retired) entry(device.connectionId).retired.push(device);
  return byConnection;
}

/**
 * One device, by id, belonging to the caller — or undefined.
 *
 * Undefined covers both "no such device" and "someone else's device", because the handle
 * is scoped and the second case simply does not match. The caller turns that into a
 * not-found; see `connectorRevokeAction`. `revoked_at` is selected so the caller can be
 * idempotent, and it is the only column read beyond the id.
 */
export async function findDevice(input: {
  repo: ScopedRepo;
  deviceId: string;
}): Promise<{ id: string; revokedAt: string | null } | undefined> {
  const row = await input.repo.selectOne(CONNECTOR_TABLES.devices, { id: input.deviceId });
  if (row === undefined) return undefined;
  return { id: String(row["id"] ?? ""), revokedAt: text(row["revoked_at"]) };
}

/**
 * Stamp `revoked_at` on a device. Returns how many rows changed.
 *
 * Set rather than deleted, per §2: a deleted row frees its `token_hash` for a future
 * collision to re-authenticate against and erases the trader's record of what was once
 * connected. `auth.ts` on the connector side already refuses a device whose `revoked_at`
 * is set, so this one column is the whole revocation.
 */
export async function revokeDevice(input: {
  repo: ScopedRepo;
  deviceId: string;
  clock: ClockLike;
}): Promise<number> {
  const now = input.clock.iso();
  return await input.repo.update(
    CONNECTOR_TABLES.devices,
    { id: input.deviceId },
    { revoked_at: now, updated_at: now },
  );
}
