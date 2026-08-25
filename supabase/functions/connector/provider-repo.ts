/**
 * Writes into the tables the rest of the app already reads.
 *
 * WHY THIS FUNCTION REUSES `provider_*` RATHER THAN GETTING ITS OWN TABLES
 * A connector-shaped copy of `provider_positions` would mean every reader in `src/`
 * — the accounts page, the position list, the sync card — growing a branch on where
 * the data came from, and the second branch is where the two views start disagreeing.
 * The MT5 connector is another source of the same facts, so it writes the same rows,
 * and `SyncJobList.tsx` renders a connector sync with no change at all because a
 * connector sync is a `provider_sync_jobs` row like any other.
 *
 * Every function here takes a `Device` and stamps `user_id` from it — including
 * `upsertRows`, which stamps each row it is handed rather than trusting the array it
 * was given. The existing `read own rows` RLS policies on these tables are written
 * against `user_id`, so a row stamped this way is covered by them the moment it lands;
 * a row stamped from a request body would be covered by them too — for the wrong
 * trader.
 */

import type { Db } from "./shared.ts";
import type { Device, Row } from "./repo.ts";

interface Result<T> {
  data: T | null;
  error: { message: string; code?: string; details?: string; hint?: string } | null;
}

function unwrap<T>(operation: string, table: string, result: Result<T>): T {
  if (result.error) {
    const { code, message, details, hint } = result.error;
    throw new Error(
      `${operation} on ${table} failed${code ? ` [${code}]` : ""}: ${message}` +
        `${details ? ` — ${details}` : ""}${hint ? ` (${hint})` : ""}`,
    );
  }
  return result.data as T;
}

/**
 * How many rows go in one PostgREST write.
 *
 * A single terminal can hold a few thousand historical deals in one backfill window,
 * and the whole batch in one request body is a payload the gateway rejects with a 413
 * — a failure about size that reads like a failure about data.
 */
const WRITE_CHUNK = 300;

function chunk<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size));
  return out;
}

/**
 * Upsert the account row and return its id.
 *
 * Conflict target `(user_id, connection_id, external_id)`, which is the anonymous
 * `unique` at line 407 of `0008_integrations.sql`. Not invented here: writing a
 * different tuple would make PostgREST answer 42P10 rather than silently create a
 * second account row, but only after a deploy, so it is worth naming the source.
 */
export async function upsertAccount(db: Db, device: Device, row: Row): Promise<string> {
  const query = db
    .from("provider_accounts")
    .upsert({ ...row, user_id: device.userId, connection_id: device.connectionId }, {
      onConflict: "user_id,connection_id,external_id",
      ignoreDuplicates: false,
    })
    .select("id")
    .limit(1);
  const rows = unwrap("upsert", "provider_accounts", (await query) as Result<Row[]>) ?? [];
  const first = rows[0];
  if (first === undefined) {
    throw new Error("upsert on provider_accounts returned no id, so child rows have no parent.");
  }
  return String(first["id"]);
}

/**
 * The account most recently seen on this connection, or null.
 *
 * Used when an ingest chunk carries positions but no `account` block — a mid-run
 * chunk, where re-sending the whole snapshot every time would be wasted bytes.
 */
export async function latestAccountId(db: Db, device: Device): Promise<string | null> {
  const query = db
    .from("provider_accounts")
    .select("id")
    .eq("user_id", device.userId)
    .eq("connection_id", device.connectionId)
    .order("updated_at", { ascending: false })
    .limit(1);
  const rows = unwrap("select", "provider_accounts", (await query) as Result<Row[]>) ?? [];
  const first = rows[0];
  return first === undefined ? null : String(first["id"]);
}

/**
 * The login and server the trader already told us to expect on this connection.
 *
 * Returned by `pair` so the connector can refuse to send data for a terminal that is
 * not the one it was paired for. It is a fact about the trader's own setup, not an
 * instruction — the connector compares and stops, it never reconfigures anything.
 *
 * Takes the tuple rather than a `Device` because `pair` has a claimed pairing row and
 * not yet a device. Both values still originate in a row written while the trader was
 * signed in; neither may ever be passed through from a request body.
 */
export async function expectedIdentity(
  db: Db,
  owner: { userId: string; connectionId: string },
): Promise<{ login: string | null; server: string | null }> {
  const query = db
    .from("provider_accounts")
    .select("login, server")
    .eq("user_id", owner.userId)
    .eq("connection_id", owner.connectionId)
    .order("updated_at", { ascending: false })
    .limit(1);
  const rows = unwrap("select", "provider_accounts", (await query) as Result<Row[]>) ?? [];
  const first = rows[0];
  if (first === undefined) return { login: null, server: null };
  return {
    login: typeof first["login"] === "string" ? first["login"] : null,
    server: typeof first["server"] === "string" ? first["server"] : null,
  };
}

/** Upsert child rows in chunks on an existing conflict target. Returns rows written. */
export async function upsertRows(
  db: Db,
  device: Device,
  table: string,
  rows: readonly Row[],
  onConflict: string,
): Promise<number> {
  if (rows.length === 0) return 0;
  for (const batch of chunk(rows, WRITE_CHUNK)) {
    // `user_id` last, so it wins over anything already on the row. This is the only
    // write in the function that takes a caller-built array, and stamping here rather
    // than trusting the caller is what makes the header's claim true of every function
    // in this file instead of all but one of them. `account_id` is deliberately NOT
    // stamped here: it is not a property of the device, it is resolved per request in
    // `ingest.ts` and already guarded there, and inventing a value for it in this
    // function would be a guess about which account a row belongs to.
    const owned = batch.map((row) => ({ ...row, user_id: device.userId }));
    const query = db.from(table).upsert(owned, { onConflict, ignoreDuplicates: false });
    unwrap("upsert", table, (await query) as Result<null>);
  }
  return rows.length;
}

/* ------------------------------------------------------------------ */
/* The sync job                                                        */
/* ------------------------------------------------------------------ */

/**
 * The job row for a connector run, or null.
 *
 * Found by `payload->>runId` because `provider_sync_jobs` has NO unique constraint
 * and none can be added here — line 771 of `0008_integrations.sql` states that jobs
 * are inserted and never upserted, and two queued syncs for one account is
 * deliberately not a schema-level duplicate. So a run's chunks are correlated by a
 * value inside `payload` and the row is found then updated, never upserted.
 *
 * A connector sends a run's chunks in order on one connection, so the select-then-
 * insert below is not racing itself. Two runs at once would each insert their own
 * row, which is the same thing two concurrent syncs already do.
 */
export async function jobForRun(
  db: Db,
  device: Device,
  runId: string,
): Promise<{ id: string; progressDone: number } | null> {
  const query = db
    .from("provider_sync_jobs")
    .select("id, progress_done")
    .eq("user_id", device.userId)
    .eq("connection_id", device.connectionId)
    .eq("payload->>runId", runId)
    .limit(1);
  const rows = unwrap("select", "provider_sync_jobs", (await query) as Result<Row[]>) ?? [];
  const first = rows[0];
  if (first === undefined) return null;
  const done = first["progress_done"];
  return { id: String(first["id"]), progressDone: typeof done === "number" ? done : 0 };
}

export async function insertJob(db: Db, device: Device, row: Row): Promise<string> {
  const query = db
    .from("provider_sync_jobs")
    .insert({ ...row, user_id: device.userId, connection_id: device.connectionId })
    .select("id")
    .limit(1);
  const rows = unwrap("insert", "provider_sync_jobs", (await query) as Result<Row[]>) ?? [];
  const first = rows[0];
  if (first === undefined) throw new Error("insert on provider_sync_jobs returned no id.");
  return String(first["id"]);
}

export async function updateJob(db: Db, device: Device, jobId: string, patch: Row): Promise<void> {
  const query = db
    .from("provider_sync_jobs")
    .update(patch)
    .eq("id", jobId)
    .eq("user_id", device.userId);
  unwrap("update", "provider_sync_jobs", (await query) as Result<null>);
}
