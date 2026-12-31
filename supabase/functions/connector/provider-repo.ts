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

import { DISCONNECTED_SQLSTATE, disconnectedError } from "../integrations/core/errors.ts";

import type { Db } from "./shared.ts";
import type { Device, Row } from "./repo.ts";

interface Result<T> {
  data: T | null;
  error: { message: string; code?: string; details?: string; hint?: string } | null;
}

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
  for (let index = 0; index < items.length; index += size)
    out.push(items.slice(index, index + size));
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
    .upsert(
      { ...row, user_id: device.userId, connection_id: device.connectionId },
      {
        onConflict: "user_id,connection_id,external_id",
        ignoreDuplicates: false,
      },
    )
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

/**
 * Delete this account's positions whose `external_id` is not in `keep`. Returns nothing.
 *
 * WHY THIS FUNCTION EXISTS AT ALL, IN A FILE WHERE EVERY OTHER WRITE IS AN UPSERT
 * A closed MetaTrader position stops appearing in `positions_get()`. It is not reported
 * as closed — it is simply absent from the next push — so an upsert-only ingest leaves
 * its row in `provider_positions` forever, holding the quantity and unrealised P&L it
 * had at the last sync. The trader sees an open position they closed weeks ago, with a
 * floating profit that never moves, and every account-level exposure and P&L figure
 * computed from that table includes it. Absence is the only close signal the protocol
 * has, so acting on it is the only way the table can ever shrink.
 *
 * WHY IT IS SAFE TO DELETE ON AN ABSENCE
 * The caller — `ingest.ts` — only reaches this on a chunk that is BOTH final AND
 * carries a `positions` array, so a partial push cannot empty the table. That guard is
 * documented there because it is the guard that matters; this function does the delete
 * it is told to do.
 *
 * TENANCY
 * Scoped by `user_id` from the device row and by `account_id`, in that order, for the
 * same reason as everything else in this file: `user_id` comes from a row written while
 * the trader was signed in and never from a request body. `account_id` is passed in
 * rather than taken from the device because it is not a property of the device — it is
 * resolved per request in `ingest.ts`. An unscoped delete here would be the one
 * statement in this tree capable of destroying another trader's data, so both filters
 * are applied before the `not(...)` and neither is optional.
 *
 * IT MUST RUN AFTER THE POSITION UPSERT, NOT BEFORE
 * `provider_positions` is keyed on `(user_id, account_id, provider_symbol, side)` and
 * not on `external_id`, so on a hedging account several tickets collapse onto one row
 * and that row carries whichever ticket `dedupe` kept last. The upsert is what refreshes
 * it to a ticket from the current push. Pruning first would compare the surviving row
 * against a ticket that closed and delete a position that is still open.
 *
 * A ROW WITH A NULL `external_id` IS NEVER PRUNED
 * The column is nullable (`0008_integrations.sql:625`) and SQL's `not in` is unknown
 * rather than true for a null, so such a row is left alone. That is the conservative
 * direction and the one to keep: a stale row that has to be cleared by hand is a smaller
 * failure than a live position deleted out from under a trader. The connector in this
 * repository always supplies a ticket — `_ticket` at `adapters/mt5.py:119-140` returns
 * None only for `0` or a fractional value and a terminal produces neither — so the case
 * does not arise from it.
 */
export async function deleteMissingPositions(
  db: Db,
  device: Device,
  accountId: string,
  keep: readonly string[],
): Promise<void> {
  let query = db
    .from("provider_positions")
    .delete()
    .eq("user_id", device.userId)
    .eq("account_id", accountId);
  if (keep.length > 0) {
    // PostgREST's `in` list is a bracketed, comma-separated set and its members are
    // quoted here because `external_id` is broker-supplied text: an unquoted comma
    // inside a ticket would split one id into two and spare the wrong row, and an
    // unescaped double quote would truncate the list. Ids that survive `asText` are
    // digits today, so neither character can actually occur — the escaping is here so
    // that stays true if the id source ever widens.
    const list = keep.map((id) => `"${id.replace(/"/g, '""')}"`).join(",");
    query = query.not("external_id", "in", `(${list})`);
  }
  unwrap("delete", "provider_positions", (await query) as Result<null>);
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
