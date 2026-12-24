/**
 * The persistence port, implemented over supabase-js.
 *
 * WHAT THIS FILE IS ALLOWED TO DO THAT NOTHING ELSE IS
 * It imports `@supabase/supabase-js` and it touches `Deno`. Only three modules
 * may — this one, `index.ts` and `config.ts` — and
 * `tests/architecture/testability.test.ts` fails the build if a fourth appears.
 * The rule is what keeps the engine testable: `bun` can resolve neither an `npm:`
 * specifier nor the `Deno` global, so a single `Deno.env.get()` inside a mapping
 * module makes that module untestable and everything importing it untestable too.
 * The engine talks to `port.ts`; this file is the only thing that knows there is a
 * Postgres at the other end.
 *
 * WHY THE PIN IS EXACT
 * `npm:@supabase/supabase-js@2.112.3`, the same version `broker/index.ts` runs.
 * Edge Functions resolve npm specifiers at deploy time, so a floating range means
 * the client library can change under a function nobody redeployed, and the two
 * functions in this project would be running different clients against the same
 * database.
 *
 * FOUR THINGS THIS IMPLEMENTATION DOES THAT A THIN WRAPPER WOULD NOT
 *
 * 1. It refuses an upsert whose conflict key is empty or whose rows are missing a
 *    conflict column. Under the overlap window a conflict is the normal case, so
 *    both mistakes produce duplicates rather than errors — see `upsert`.
 *
 * 2. It de-duplicates a chunk by conflict key before writing. Postgres raises
 *    21000, "ON CONFLICT DO UPDATE command cannot affect row a second time", when
 *    one statement carries two rows with the same key, and a provider page that
 *    lists a fill twice would otherwise fail the whole 500-row chunk.
 *
 * 3. It reads the existing keys before writing so that `inserted` and `updated`
 *    are real counts. PostgREST cannot report the split — an upsert returns the
 *    affected rows without saying which were new — and a wrapper that guessed
 *    would make "how many trades did that sync actually add" unanswerable.
 *
 * 4. It stamps `user_id` from the handle's own scope LAST, overriding anything a
 *    row carries. `tests/support/repo.ts` lets the row win; production does not.
 *    A scoped handle is bound to one trader by construction, and the service-role
 *    key means a wrong `user_id` in a row would be written without complaint.
 */

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.112.3";

import { requireEnv } from "../config.ts";
import type { Capability } from "../core/capabilities.ts";
import { DISCONNECTED_SQLSTATE, disconnectedError } from "../core/errors.ts";
import type {
  DisconnectState,
  Repo,
  RepoHandle,
  Row,
  ScopedRepo,
  ServiceRepo,
  UpsertResult,
  Where,
} from "./port.ts";
import { CONFLICT_KEYS, TABLES, WRITE_CHUNK } from "./tables.ts";

/** What supabase-js hands back on every call, narrowed to what is used here. */
interface Result<T> {
  data: T | null;
  error: { message: string; code?: string; details?: string; hint?: string } | null;
  count?: number | null;
}

/**
 * How many keys go in one `in` filter on the pre-read.
 *
 * Lower than `WRITE_CHUNK` because a write is a POST body and a read is a query
 * string: 500 external ids in a URL is roughly ten kilobytes, past the header
 * limit of the gateway in front of PostgREST, and the failure is a 414 on the read
 * rather than anything to do with the data. 200 keeps the longest URL near four
 * kilobytes while still costing at most three reads per written chunk.
 */
const READ_KEY_CHUNK = 200;

/** Postgres' "invalid input syntax": an id that is not a uuid names no connection. */
const MALFORMED_ID = "22P02";

/**
 * The queue columns that may arrive as epoch milliseconds.
 *
 * The port hands the clock in as a number — `claimJobs({ now, leaseMs })` — and the
 * in-memory double stores the lease as one, so engine code that writes a lease or a
 * backoff delay through `update()` naturally has a number in hand. In Postgres these
 * are `timestamptz`, because a bigint would make every operational query read
 * `to_timestamp(locked_until / 1000)` and hide the backoff from anyone looking at
 * the table. This set is where the two representations meet.
 *
 * Deliberately only the three queue columns. Every provider timestamp is an
 * `IsoInstant` by the contract in `core/types.ts`, so a number in `executed_at` is a
 * mapper bug and gets Postgres's type error rather than a silent conversion.
 */
const MS_TIMESTAMP_COLUMNS = new Set(["locked_until", "started_at", "finished_at"]);

/**
 * Below this, a "millisecond" timestamp is really seconds.
 *
 * 1e12 ms is September 2001, so no real lease or start time is under it, while every
 * epoch-*seconds* value this century is — and seconds where milliseconds were meant
 * is the single most common timestamp bug in exchange integrations, because half the
 * venues report one and half the other. Silently accepting it would date a lease to
 * January 1970, which reads as "expired" and makes a job claimable by every tick at
 * once. Failing here says which column and what to multiply.
 */
const MS_FLOOR = 1e12;

/** Epoch milliseconds as Postgres wants them. */
const isoFromMs = (column: string, value: number): string => {
  if (!Number.isFinite(value)) {
    throw new Error(`${column} was given a non-finite number, which is not an instant.`);
  }
  if (value > 0 && value < MS_FLOOR) {
    throw new Error(
      `${column} was given ${value}, which is epoch seconds rather than milliseconds. ` +
        `A lease dated 1970 is expired, so every worker tick would claim the job at once.`,
    );
  }
  return new Date(value).toISOString();
};

/** A row with the queue's numeric instants converted, and nothing else touched. */
const forWrite = (row: Row): Row => {
  let converted: Row | undefined;
  for (const [column, value] of Object.entries(row)) {
    if (typeof value === "number" && MS_TIMESTAMP_COLUMNS.has(column)) {
      converted ??= { ...row };
      converted[column] = isoFromMs(column, value);
    }
  }
  return converted ?? row;
};

/**
 * Throw on a PostgREST error, with the table and the operation and NOTHING ELSE.
 *
 * No row values, no filter values, ever. Errors are logged, and rows from
 * `provider_credentials` carry ciphertext while rows from every other table carry a
 * trader's positions. PostgREST's own message names columns and constraints, which
 * is what a reader actually needs: a 23505 naming
 * `provider_executions_user_id_account_id_external_id_key` says the conflict key and
 * the upsert's `onConflict` have drifted apart.
 */
const unwrap = <T>(operation: string, table: string, result: Result<T>): T => {
  if (result.error) {
    if (result.error.code === DISCONNECTED_SQLSTATE) throw disconnectedError();
    const { code, message, details, hint } = result.error;
    throw new Error(
      `${operation} on ${table} failed${code ? ` [${code}]` : ""}: ${message}` +
        `${details ? ` — ${details}` : ""}${hint ? ` (${hint})` : ""}`,
    );
  }
  return result.data as T;
};

/** `items` in slices of at most `size`, in order. */
const chunk = <T>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    out.push(items.slice(index, index + size));
  }
  return out;
};

/**
 * A row's conflict key as one comparable string.
 *
 * `JSON.stringify` of the values in key order rather than a joined string, because a
 * separator that can appear inside a value collides: MetaTrader symbols contain dots
 * and OKX option ids contain dashes, so `["BTC-26DEC25", "C"]` and `["BTC", "26DEC25-C"]`
 * would produce the same joined key and one row would be dropped as a duplicate of an
 * unrelated one. `JSON.stringify` escapes and delimits, so distinct tuples stay
 * distinct.
 *
 * Values are compared as their JSON form, which is also how Postgres will see them
 * after PostgREST serialises the row — so a key that matches here matches there.
 */
const keyOf = (row: Row, conflict: readonly string[]): string =>
  JSON.stringify(conflict.map((column) => row[column] ?? null));

/**
 * The last row for each conflict key, in first-appearance order.
 *
 * Postgres raises 21000 — "ON CONFLICT DO UPDATE command cannot affect row a second
 * time" — when one statement carries two rows with the same conflict key, and that
 * kills the whole chunk rather than the offending row. Real provider pages do repeat
 * a row: a paginated fill list can echo the boundary record, and a symbol-by-symbol
 * spot backfill can return the same trade under two markets on venues that report
 * both legs.
 *
 * Last wins, which is what `tests/support/repo.ts` does when the same key is upserted
 * twice in one call, and what Postgres would do across two statements. Later pages
 * carry later data — the fee booked after the fill — so keeping the last is also the
 * correct choice rather than merely the compatible one.
 */
const dedupe = (rows: readonly Row[], conflict: readonly string[]): Row[] => {
  const byKey = new Map<string, Row>();
  for (const row of rows) byKey.set(keyOf(row, conflict), row);
  return [...byKey.values()];
};

/**
 * Apply a `Where` to a PostgREST builder.
 *
 * `null` becomes `is.null` rather than `eq.null`: in SQL nothing equals null, so
 * `eq` on a null matches zero rows and the caller gets an empty result for a filter
 * they wrote expecting "the rows where this is unset" — silently, since an empty
 * result is a legal answer. `provider_positions.external_id` and
 * `provider_sync_jobs.account_id` are both legitimately null, so this is reached.
 *
 * `undefined` throws. It reaches here only from a mistyped column or an unresolved
 * variable, and the alternative is a filter that quietly is not applied: a `delete`
 * meant for one account would take the whole table.
 */
// deno-lint-ignore no-explicit-any
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const applyWhere = <T extends { eq: any; is: any }>(builder: T, where: Where, table: string): T => {
  let scoped = builder;
  for (const [column, value] of Object.entries(where)) {
    if (value === undefined) {
      throw new Error(
        `A filter on ${table} passed undefined for "${column}". An unapplied filter is a ` +
          `query against every row, so this fails rather than widening silently.`,
      );
    }
    scoped = value === null ? scoped.is(column, null) : scoped.eq(column, value);
  }
  return scoped;
};

/* ------------------------------------------------------------------ */
/* The shared handle                                                   */
/* ------------------------------------------------------------------ */

/**
 * Everything both handles do. The only difference between them is `tenancy`.
 *
 * TENANCY IS APPLIED LAST, to filters and to written rows alike. `where` and the row
 * are the caller's; `tenancy` is the handle's identity, and a scoped handle that could
 * be talked out of its own scope by a `user_id` in a caller's argument would not be a
 * boundary at all. The service-role key bypasses RLS, so this object is the only thing
 * standing between one trader's history and another's — there is no second line of
 * defence to fall back on if a mapper sets the wrong id.
 *
 * `tests/support/repo.ts` applies scope last for the same reason, and goes one step
 * further: where this handle quietly narrows a caller-supplied `user_id` back to the
 * owner, the double throws. Both are safe — neither can return another trader's row —
 * and the difference is deliberate. Production narrows because a mapper that sets the
 * wrong id should not take a trader's sync down; the double throws because in a test that
 * same mistake is a bug worth failing on rather than silently correcting.
 */
abstract class SupabaseHandle implements RepoHandle {
  protected readonly client: SupabaseClient;
  /** `{ user_id }` on the scoped handle, `{}` on the service handle. */
  protected readonly tenancy: Where;

  protected constructor(client: SupabaseClient, tenancy: Where) {
    this.client = client;
    this.tenancy = tenancy;
  }

  /** The caller's filter with this handle's tenancy layered over the top. */
  protected filter(where: Where = {}): Where {
    return { ...where, ...this.tenancy };
  }

  /**
   * Refuse a row or patch that names a different trader than this handle serves.
   *
   * The filters above are already safe — tenancy is spread last, so a caller cannot
   * widen a read or a `where` past its own rows. This guards the one direction that
   * layering does not cover: the *payload*. `update` sends its patch through
   * unstamped, so `update(table, { id }, { user_id: someoneElse })` would move a row
   * this trader owns into another trader's account, and every later scoped read would
   * agree the row was never theirs. Nothing in the engine sets `user_id` itself, so
   * this cannot fire today; it exists because the failure is a silent transfer of
   * data between traders rather than an error anybody would see.
   *
   * Throwing rather than overwriting, even on `insert` and `upsert` where the spread
   * would win anyway. A caller that supplied a foreign `user_id` believes something
   * false about what it is writing, and quietly correcting the value leaves that
   * belief in place — the next payload it builds may be one that layering does not
   * catch. It also keeps this handle's behaviour identical to the double in
   * `tests/support/repo.ts`, so a test can hold production to the same rule.
   *
   * A no-op on the service handle, whose tenancy is `{}` by construction: a cron tick
   * legitimately writes rows for every trader and has no single owner to compare to.
   */
  protected guardTenancy(operation: string, table: string, payload: Row): Row {
    const owner = this.tenancy["user_id"];
    if (owner === undefined) return payload;
    const claimed = payload["user_id"];
    if (claimed !== undefined && claimed !== owner) {
      throw new Error(
        `${operation} on ${table} carried a user_id that is not this handle's owner. A ` +
          `scoped handle may only write rows for the trader it was opened for.`,
      );
    }
    return payload;
  }

  async select(table: string, where: Where = {}): Promise<Row[]> {
    const query = applyWhere(this.client.from(table).select("*"), this.filter(where), table);
    return unwrap("select", table, (await query) as Result<Row[]>) ?? [];
  }

  /**
   * The single row matching, or undefined. Throws when the filter matched several.
   *
   * `limit(2)` rather than fetching everything and counting: two rows is all the
   * evidence needed, and the alternative pulls a whole table into an Edge Function's
   * memory when a filter is wrong.
   *
   * Throwing rather than taking the first is the point. Two rows where one was expected
   * means either the filter is too loose or a unique index is missing from the
   * migration, and the quiet version picks an arbitrary row and produces a result that
   * is wrong in a way nobody can reproduce. This is also the port's early-warning system
   * for a conflict key that has drifted from `CONFLICT_KEYS`: the duplicate that a wrong
   * key creates surfaces here, on the next read, rather than months later in a total.
   */
  async selectOne(table: string, where: Where = {}): Promise<Row | undefined> {
    const query = applyWhere(
      this.client.from(table).select("*").limit(2),
      this.filter(where),
      table,
    );
    const rows = unwrap("selectOne", table, (await query) as Result<Row[]>) ?? [];
    if (rows.length > 1) {
      throw new Error(
        `selectOne on ${table} matched more than one row for columns ` +
          `[${Object.keys(this.filter(where)).join(", ")}]. Either the filter is too loose ` +
          `or a uniqueness constraint is missing from the migration.`,
      );
    }
    return rows[0];
  }

  /** How many rows match. Counted server-side; the rows themselves are not fetched. */
  async count(table: string, where: Where = {}): Promise<number> {
    const query = applyWhere(
      this.client.from(table).select("*", { count: "exact", head: true }),
      this.filter(where),
      table,
    );
    const result = (await query) as Result<null>;
    unwrap("count", table, result);
    return result.count ?? 0;
  }

  async insert(table: string, row: Row): Promise<Row> {
    this.guardTenancy("insert", table, row);
    const query = this.client
      .from(table)
      .insert(forWrite({ ...row, ...this.tenancy }))
      .select()
      .single();
    return unwrap("insert", table, (await query) as Result<Row>);
  }

  /**
   * Insert or overwrite on a conflict key. The only way synced data is ever written.
   *
   * Three refusals, all of them because the failure they prevent is silent. An empty
   * `conflict` is an insert, and an insert on a re-read window duplicates every row it
   * re-reads. A row missing a conflict column is the subtler version: Postgres treats
   * a null as distinct from every other null, so the row inserts rather than conflicts
   * and the duplicate appears only for the rows where that column happened to be
   * absent — a history that is right for most symbols and doubled for one.
   *
   * `ignoreDuplicates: false` is stated rather than left to the default because the two
   * behaviours are `ON CONFLICT DO UPDATE` and `ON CONFLICT DO NOTHING`, and the second
   * would mean a fill whose fee was booked late kept its provisional fee forever.
   */
  async upsert(table: string, rows: Row[], conflict: readonly string[]): Promise<UpsertResult> {
    if (conflict.length === 0) {
      throw new Error(
        `upsert on ${table} was given no conflict key. Without one a re-sync duplicates ` +
          `every row it re-reads instead of updating it.`,
      );
    }
    if (rows.length === 0) return { inserted: 0, updated: 0 };

    const stamped = rows.map((row) =>
      forWrite({ ...this.guardTenancy("upsert", table, row), ...this.tenancy }),
    );
    for (const row of stamped) {
      for (const column of conflict) {
        if (row[column] === undefined || row[column] === null) {
          throw new Error(
            `upsert on ${table} is missing conflict column "${column}" on a row. Postgres ` +
              `would treat the null as distinct from every other null and insert a duplicate.`,
          );
        }
      }
    }

    const result: UpsertResult = { inserted: 0, updated: 0 };
    for (const batch of chunk(dedupe(stamped, conflict), WRITE_CHUNK)) {
      // Read before write: PostgREST returns the affected rows without saying which
      // were new, so this is the only way `inserted` and `updated` are true counts.
      const existing = await this.#existingKeys(table, batch, conflict);
      const query = this.client
        .from(table)
        .upsert(batch, { onConflict: conflict.join(","), ignoreDuplicates: false });
      unwrap("upsert", table, (await query) as Result<null>);
      for (const row of batch) {
        if (existing.has(keyOf(row, conflict))) result.updated += 1;
        else result.inserted += 1;
      }
    }
    return result;
  }

  /**
   * Which of these rows' conflict keys are already stored.
   *
   * One indexed read per `READ_KEY_CHUNK` rows, filtered on the conflict columns
   * themselves so it rides the same unique index the write will use. Constant columns
   * — `user_id` always, `account_id` almost always — become an equality and only the
   * varying ones become an `in`, which keeps the URL short and the plan tight.
   *
   * The filters are a product rather than a tuple list, so this can match keys that are
   * not in the batch: with two rows (BTC, buy) and (ETH, sell) it also matches
   * (BTC, sell) if that exists. Harmless, because only keys taken from the batch are
   * ever looked up in the returned set — and the alternative, an `or` of bracketed
   * `and` groups, is a URL that grows with every row and a plan that stops using the
   * index.
   */
  async #existingKeys(
    table: string,
    rows: readonly Row[],
    conflict: readonly string[],
  ): Promise<Set<string>> {
    const found = new Set<string>();
    for (const batch of chunk(rows, READ_KEY_CHUNK)) {
      // deno-lint-ignore no-explicit-any
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      let query: any = applyWhere(
        this.client.from(table).select(conflict.join(",")),
        this.tenancy,
        table,
      );
      for (const column of conflict) {
        if (column in this.tenancy) continue;
        const values = [...new Set(batch.map((row) => row[column]))];
        query = values.length === 1 ? query.eq(column, values[0]) : query.in(column, values);
      }
      const matched = unwrap("upsert pre-read", table, (await query) as Result<Row[]>) ?? [];
      for (const row of matched) found.add(keyOf(row, conflict));
    }
    return found;
  }

  /**
   * Refuse an unfiltered write.
   *
   * A scoped handle always has `user_id` in its filter, so this only ever fires on the
   * service handle — where an empty filter means every row belonging to every trader.
   * No legitimate operation wants that, and the worker tick runs unattended: nobody is
   * watching to notice that the number returned was larger than expected.
   */
  protected guardFilter(operation: string, table: string, filter: Where): Where {
    if (Object.keys(filter).length === 0) {
      throw new Error(
        `${operation} on ${table} was given no filter, which on the service handle means ` +
          `every row belonging to every trader. Name what you meant to change.`,
      );
    }
    return filter;
  }

  async update(table: string, where: Where, patch: Row): Promise<number> {
    const query = applyWhere(
      this.client.from(table).update(forWrite(this.guardTenancy("update", table, patch)), {
        count: "exact",
      }),
      this.guardFilter("update", table, this.filter(where)),
      table,
    );
    const result = (await query) as Result<null>;
    unwrap("update", table, result);
    return result.count ?? 0;
  }

  async delete(table: string, where: Where): Promise<number> {
    const query = applyWhere(
      this.client.from(table).delete({ count: "exact" }),
      this.guardFilter("delete", table, this.filter(where)),
      table,
    );
    const result = (await query) as Result<null>;
    unwrap("delete", table, result);
    return result.count ?? 0;
  }
}

/* ------------------------------------------------------------------ */
/* The request-path handle                                             */
/* ------------------------------------------------------------------ */

/**
 * Bound to one user for its whole life. Every read is filtered by that id and every
 * write is stamped with it.
 *
 * The constructor refuses an empty id rather than trusting the caller, because an empty
 * `user_id` produces `user_id=eq.` — which PostgREST rejects for a uuid column, but only
 * after the code has been shipped believing the handle was scoped. The id comes from a
 * verified JWT, so the only way it is empty is a caller that skipped verification.
 */
class DbScopedRepo extends SupabaseHandle implements ScopedRepo {
  readonly owner: string;

  constructor(client: SupabaseClient, userId: string) {
    if (typeof userId !== "string" || userId.length === 0) {
      throw new Error(
        `scoped() needs the user id from the verified JWT. An empty one would produce a ` +
          `handle that looks scoped and is not.`,
      );
    }
    super(client, { user_id: userId });
    this.owner = userId;
  }

  /**
   * Where the last durable write for this account and capability reached.
   *
   * An empty string reads as "never": the column defaults to `''`, and a cursor is a
   * position in a provider's history, so the empty one is not a position at all. Handing
   * `''` to an adapter as `fromId=` or `after=` would either error or, worse, be ignored
   * and return the newest page — which is the page a backfill least wants.
   */
  async cursor(accountId: string, capability: Capability): Promise<string | undefined> {
    const row = await this.selectOne(TABLES.cursors, {
      account_id: accountId,
      capability,
    });
    const value = row?.["cursor"];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  }

  /**
   * Record where a capability has reached.
   *
   * Called only AFTER the page it describes has been durably written. The order is the
   * whole point: a cursor stored before its rows means a crash between the two loses
   * those rows permanently and silently, because the next sync starts after them and no
   * later run ever looks there again. Afterwards, a crash costs one page re-read, which
   * the conflict key makes free.
   */
  async setCursor(accountId: string, capability: Capability, cursor: string): Promise<void> {
    await this.upsert(
      TABLES.cursors,
      [{ account_id: accountId, capability, cursor }],
      CONFLICT_KEYS.cursors,
    );
  }

  /** Forget a cursor, so the next sync for it backfills from the horizon again. */
  async clearCursor(accountId: string, capability: Capability): Promise<void> {
    await this.delete(TABLES.cursors, { account_id: accountId, capability });
  }

  async disconnectConnection(connectionId: string): Promise<DisconnectState | undefined> {
    const result = (await this.client.rpc("disconnect_provider_connection", {
      p_user_id: this.owner,
      p_connection_id: connectionId,
    })) as Result<Row>;
    if (result.error?.code === MALFORMED_ID) return undefined;
    const row = unwrap("disconnect", TABLES.connections, result);
    if (row["found"] !== true) return undefined;
    const devices = (row["devices"] ?? {}) as Row;
    return {
      changed: row["changed"] === true,
      providerId: String(row["provider_id"] ?? ""),
      disconnectedAt: typeof row["disconnected_at"] === "string" ? row["disconnected_at"] : null,
      devices: { total: Number(devices["total"]), confirmed: Number(devices["confirmed"]) },
      remaining: Object.values(row["remaining"] as Row).reduce<number>((n, v) => n + Number(v), 0),
    };
  }

  async purgeConnection(connectionId: string): Promise<boolean> {
    const result = (await this.client.rpc("purge_provider_connection", {
      p_user_id: this.owner,
      p_connection_id: connectionId,
    })) as Result<boolean>;
    return unwrap("purge", TABLES.connections, result) === true;
  }
}

/* ------------------------------------------------------------------ */
/* The cross-user handle                                               */
/* ------------------------------------------------------------------ */

/**
 * The worker tick's handle, and nothing else's.
 *
 * A cron invocation of `run-jobs` processes the queue for every trader and cannot scope
 * itself to one of them. That is the single legitimate exception to the tenancy rule, and
 * `reason` is required so the exception cannot be reached without saying why in code a
 * reviewer reads. The worker re-enters `scoped()` with the id off the job row before it
 * touches any of that trader's data, so the unscoped reach ends at the queue.
 */
class DbServiceRepo extends SupabaseHandle implements ServiceRepo {
  /** Why this handle exists, kept so a log line can say. */
  readonly reason: string;

  constructor(client: SupabaseClient, reason: string) {
    if (typeof reason !== "string" || reason.trim().length === 0) {
      throw new Error(
        `service() needs a reason naming the cross-user operation. The unscoped handle ` +
          `bypasses every tenancy filter, so reaching for it is a decision, not a default.`,
      );
    }
    super(client, {});
    this.reason = reason;
  }

  /**
   * Claim up to `max` runnable jobs by taking a lease, and return the ones taken.
   *
   * Delegated to `provider_claim_sync_jobs()` in migration 0008 because the claim has to
   * be ONE statement. PostgREST can express neither `for update skip locked` nor
   * `attempts = attempts + 1`, and a select followed by an update is two round trips with
   * a gap in the middle — long enough for the cron tick and a browser poll to claim the
   * same job and run the same backfill twice, doubling every provider request and racing
   * each other's cursor writes.
   *
   * The clock crosses the boundary here: the port passes epoch milliseconds from the
   * injected clock, never `Date.now()` at a call site, and the function takes
   * `timestamptz`. `isoFromMs` is what catches a seconds-valued clock, which would date
   * every lease to 1970 and make every job permanently claimable.
   *
   * WHY `p_user_id` IS SENT EVEN WHEN IT IS NULL, AND WHY THE NAME IS EXACT
   * PostgREST resolves an RPC by the *names* of the arguments in the body, not by their
   * order or their count. `p_user_id` is spelled to match migration
   * `0012_mt5_connector.sql` §5 character-for-character; a typo here does not fall back
   * to the four-argument form, it returns `PGRST202` — no such function — and the queue
   * stops for the whole deployment. Sending it explicitly as `null` rather than omitting
   * the key keeps one code path for both scopes, so the global claim is a value a
   * reviewer can see rather than an absence they have to infer.
   */
  async claimJobs(input: {
    max: number;
    now: number;
    leaseMs: number;
    maxAttempts?: number;
    userId?: string;
  }): Promise<Row[]> {
    const result = (await this.client.rpc("provider_claim_sync_jobs", {
      p_max: input.max,
      p_now: isoFromMs("claimJobs.now", input.now),
      p_lease_ms: input.leaseMs,
      p_max_attempts: input.maxAttempts ?? null,
      p_user_id: input.userId ?? null,
    })) as Result<Row[]>;
    return unwrap("claimJobs", TABLES.jobs, result) ?? [];
  }

  /** How many jobs are still runnable, for the `remaining` field of `run-jobs`. */
  async countRunnable(input: {
    now: number;
    maxAttempts?: number;
    userId?: string;
  }): Promise<number> {
    const result = (await this.client.rpc("provider_count_runnable_sync_jobs", {
      p_now: isoFromMs("countRunnable.now", input.now),
      p_max_attempts: input.maxAttempts ?? null,
      p_user_id: input.userId ?? null,
    })) as Result<number | string>;
    // count(*) is a bigint, which PostgREST may serialise as a string.
    const value = unwrap("countRunnable", TABLES.jobs, result);
    const parsed = typeof value === "number" ? value : Number(value ?? 0);
    return Number.isFinite(parsed) ? parsed : 0;
  }
}

/* ------------------------------------------------------------------ */
/* Construction                                                        */
/* ------------------------------------------------------------------ */

/**
 * The port over a client somebody else made.
 *
 * Separate from `serviceRoleRepo()` so that the wiring is testable and so that a caller
 * with its own client — a script, a one-off backfill, a future function — reuses this
 * implementation rather than writing a second one.
 */
export const supabaseRepo = (client: SupabaseClient): Repo => ({
  scoped: (userId: string) => new DbScopedRepo(client, userId),
  service: (reason: string) => new DbServiceRepo(client, reason),
});

/*
 * `requireEnv` comes from `../config.ts` rather than being defined here again.
 * Its `env()` helper trims and treats blank or whitespace-only as absent, which is
 * what this file needs: `supabase secrets set KEY=$(cat key.txt)` keeps the trailing
 * newline, and an untrimmed service-role key is an invalid JWT that fails at the
 * first request with a 401 instead of at construction with a sentence. It still
 * throws on an unset variable rather than returning a default.
 */

/**
 * The service-role client, and why it is the right key here.
 *
 * Migration 0008 gives the browser SELECT on the synced tables and nothing more: they are
 * a mirror of what a provider says happened, and a client that could edit one would make
 * a fabricated fill indistinguishable from a real one. So the function that writes them
 * cannot use the caller's own RLS-bound session — it would be refused.
 *
 * The consequence is the reason `ScopedRepo` exists at all. This key bypasses RLS
 * entirely, so `.eq("user_id", userId)` is the only thing separating one trader's history
 * from another's, and a missing one is invisible in every functional test because a test
 * with a single user passes either way. The id comes from the verified JWT, `scoped()`
 * binds it once, and no read or write in this file can happen without a handle.
 *
 * `persistSession` and `autoRefreshToken` are off because an Edge Function isolate is
 * reused across invocations for different traders: a persisted session is state that
 * outlives the request that created it, and a refresh timer is a timer that fires during
 * somebody else's.
 */
export const serviceRoleClient = (): SupabaseClient =>
  createClient(requireEnv("SUPABASE_URL"), requireEnv("SUPABASE_SERVICE_ROLE_KEY"), {
    auth: { persistSession: false, autoRefreshToken: false },
  });

/** The port as the deployed function uses it. */
export const serviceRoleRepo = (): Repo => supabaseRepo(serviceRoleClient());
