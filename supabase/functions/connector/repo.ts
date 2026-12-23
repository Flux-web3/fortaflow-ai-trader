/**
 * Every database read and write this function makes, behind one seam.
 *
 * WHY A SEAM AT ALL WHEN THE CLIENT IS ALREADY INJECTED
 * The `Db` handle is service-role and therefore RLS-bypassing, so the guarantee that
 * one trader cannot read another's rows is not enforced by Postgres here — it is
 * enforced by every query in this file carrying an explicit `user_id` predicate taken
 * from the authenticated device row. Collecting the queries in one file is what makes
 * that reviewable: a missing `user_id` is visible by reading one screen, rather than
 * by auditing four action handlers.
 *
 * NOTHING IN THIS FILE ACCEPTS A user_id FROM A CALLER. Every function that writes
 * takes a `Device` and reads the tenancy off it. There is deliberately no parameter
 * anywhere below that a request body could supply.
 */

import {
  DISCONNECTED_SQLSTATE,
  disconnectedError,
  IntegrationError,
} from "../integrations/core/errors.ts";

import type { Db } from "./shared.ts";

export type Row = Record<string, unknown>;

interface Result<T> {
  data: T | null;
  error: { message: string; code?: string; details?: string; hint?: string } | null;
}

/**
 * Throw on a PostgREST error, naming the table and the operation and NOTHING ELSE.
 *
 * Same rule as `integrations/repo/db.ts`: no row values and no filter values, ever.
 * A filter value in this tree is a token hash or a pairing code hash, and an error
 * string is the one place a hash would escape into a log aggregator.
 */
function unwrap<T>(operation: string, table: string, result: Result<T>): T {
  if (result.error) {
    if (result.error.code === DISCONNECTED_SQLSTATE) throw disconnectedError();
    const { code, message, details, hint } = result.error;
    throw new Error(
      `${operation} on ${table} failed${code ? ` [${code}]` : ""}: ${message}` +
        `${details ? ` — ${details}` : ""}${hint ? ` (${hint})` : ""}`,
    );
  }
  return result.data as T;
}

/** The authenticated caller. The only source of tenancy in this function. */
export interface Device {
  id: string;
  userId: string;
  connectionId: string;
  revokedAt: string | null;
}

/* ------------------------------------------------------------------ */
/* Devices and pairings                                                */
/* ------------------------------------------------------------------ */

/**
 * The device holding this token hash, revoked or not.
 *
 * `revoked_at` is selected rather than filtered on so `auth.ts` can tell "no such
 * device" from "this device was removed" and say which. Both are 401, so the
 * distinction leaks nothing: reaching either answer requires already holding a
 * token whose hash is in the table.
 */
export async function deviceByTokenHash(db: Db, tokenHash: string): Promise<Device | null> {
  const query = db
    .from("connector_devices")
    .select("id, user_id, connection_id, revoked_at")
    .eq("token_hash", tokenHash)
    .limit(1);
  const rows = unwrap("select", "connector_devices", (await query) as Result<Row[]>) ?? [];
  const row = rows[0];
  if (row === undefined) return null;
  return {
    id: String(row["id"]),
    userId: String(row["user_id"]),
    connectionId: String(row["connection_id"]),
    revokedAt: typeof row["revoked_at"] === "string" ? row["revoked_at"] : null,
  };
}

/**
 * Claim a pairing and create its device, atomically. Null if the code was no good.
 *
 * ONE RPC RATHER THAN AN UPDATE AND AN INSERT
 * `connector_pairings.claimed_device_id` has a non-deferrable foreign key to
 * `connector_devices.id`, so from PostgREST neither order works: claiming first
 * references a device that does not exist and fails *every* time, and inserting first
 * hands a connector that then loses the claim race a row carrying a live token hash —
 * a device that can authenticate for a code it did not win. Each PostgREST call is its
 * own transaction, so `deferrable initially deferred` would not rescue the second
 * order either. `claim_connector_pairing` does both writes in one statement, where the
 * constraint is checked once at the end and both rows are already there. See §6 of
 * `0012_mt5_connector.sql` for the full argument.
 *
 * Expiry and already-claimed are checked inside that statement, not here. A caller
 * cannot tell a wrong hash from an expired code from a used one, because all three are
 * the same absence of a matching row.
 *
 * Returns the tenancy the pairing carried. This is the one function in this file that
 * yields a `user_id` rather than taking one — and it comes from the pairing row the
 * trader created while signed in, never from a request body.
 */
export async function claimPairing(
  db: Db,
  input: {
    codeHash: string;
    nowIso: string;
    deviceId: string;
    tokenHash: string;
    label: string;
    platform: string;
    connectorVersion: string | null;
  },
): Promise<{ userId: string; connectionId: string } | null> {
  // Argument names, not positions: PostgREST resolves an RPC by the names in this
  // object against the names in the function signature. A rename on either side is a
  // PGRST202 at runtime, never a compile error.
  const query = db.rpc("claim_connector_pairing", {
    p_code_hash: input.codeHash,
    p_now: input.nowIso,
    p_device_id: input.deviceId,
    p_token_hash: input.tokenHash,
    p_label: input.label,
    p_platform: input.platform,
    p_connector_version: input.connectorVersion,
  });
  const rows = unwrap("claim", "connector_pairings", (await query) as Result<Row[]>) ?? [];
  const row = rows[0];
  if (row === undefined) return null;
  return {
    userId: String(row["user_id"]),
    connectionId: String(row["connection_id"]),
  };
}

/**
 * Update a device's own liveness columns. Scoped by `user_id` as well as `id`.
 *
 * The `id` alone is unique, so the extra predicate cannot change which row is hit —
 * it is there so that the tenancy rule holds by inspection in every query in this
 * file rather than in all but one of them.
 */
export async function updateDevice(db: Db, device: Device, patch: Row): Promise<void> {
  const query = db
    .from("connector_devices")
    .update(patch)
    .eq("id", device.id)
    .eq("user_id", device.userId)
    .is("revoked_at", null)
    .select("id");
  const rows = unwrap("update", "connector_devices", (await query) as Result<Row[]>) ?? [];
  if (rows.length === 0) throw revokedError();
}

export function revokedError(): IntegrationError {
  return new IntegrationError(
    "auth",
    "This device was removed from your FortaFlow account. Pair it again if you still want it to send data.",
    { retryable: false },
  );
}

/**
 * Refuse if this device was revoked since it was authenticated.
 *
 * An ingest is several writes. The database stops all of them after a disconnect (migration
 * 0031); this is for a computer that was retired while its connection stays connected, which
 * the database cannot tell from any other writer. At most the write already sent completes.
 */
export async function assertStillPaired(db: Db, device: Device): Promise<void> {
  const query = db.from("connector_devices").select("revoked_at").eq("id", device.id).limit(1);
  const rows = unwrap("select", "connector_devices", (await query) as Result<Row[]>) ?? [];
  if (rows[0] === undefined || rows[0]["revoked_at"] !== null) throw revokedError();
}

/**
 * Record that a revoked device called and was refused: the evidence the connections page needs
 * before it can say the connector has been told to stop. The filter makes this a no-op for a
 * device that is not revoked, and the first time stands.
 *
 * Never throws. The caller is about to answer 401, and turning that into a 500 because this
 * note could not be written would make the connector retry instead of stopping.
 */
export async function noteRefused(db: Db, device: Device): Promise<void> {
  try {
    await db
      .from("connector_devices")
      .update({ refused_at: new Date().toISOString() })
      .eq("id", device.id)
      .not("revoked_at", "is", null)
      .is("refused_at", null);
  } catch {
    // Left unrecorded: the page keeps saying "not confirmed yet", which stays true.
  }
}

/**
 * The computer says it has deleted its pairing. Revokes the device if it was still live. The
 * database keeps the first revocation and the first report, so this can be repeated.
 */
export async function recordUnpaired(db: Db, device: Device): Promise<void> {
  const now = new Date().toISOString();
  const query = db
    .from("connector_devices")
    .update({ revoked_at: now, unpaired_at: now, updated_at: now })
    .eq("id", device.id)
    .eq("user_id", device.userId);
  unwrap("unpair", "connector_devices", (await query) as Result<null>);
}
