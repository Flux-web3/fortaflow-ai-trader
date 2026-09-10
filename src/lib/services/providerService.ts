import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase } from "@/lib/supabase/client";
import {
  ageMsOf,
  mapUsableRows,
  PROVIDER_ACCOUNT_WITH_CONNECTION_COLUMNS,
  PROVIDER_EXECUTION_COLUMNS,
  PROVIDER_ORDER_COLUMNS,
  PROVIDER_POSITION_COLUMNS,
  PROVIDER_STALE_AFTER_MS,
  stalenessOf,
  toProviderAccountWithConnection,
  toProviderExecution,
  toProviderOrder,
  toProviderPosition,
  type ProviderAccountRow,
  type ProviderExecutionRow,
  type ProviderOrderRow,
  type ProviderPositionRow,
} from "@/lib/supabase/providerRows";
import type {
  ProviderAccountSummary,
  ProviderAccountWithConnection,
  ProviderExecution,
  ProviderOrder,
  ProviderOrderStatus,
  ProviderPosition,
  ProviderSyncStatus,
} from "@/lib/types/providers";

/**
 * The provider read surface, backed by Supabase.
 *
 * Every method here reads straight from Postgres in the browser. None of them calls the
 * `integrations` Edge Function, and none of them should: an Edge action exists to hold a
 * service-role key for work the browser is not allowed to do, and reading a trader's own
 * rows is not that work.
 *
 * TENANCY, AND WHY NO METHOD TAKES A `user_id`
 * Reads do not filter by `user_id` — the `"read own rows"` policy on all ten synced
 * tables (`supabase/migrations/0008_integrations.sql:1049-1090`) already restricts SELECT
 * to the caller by comparing `(select auth.uid())` from the JWT. This is the same pattern
 * `journalService.ts:11-16` documents. A `user_id` accepted as an argument could only
 * ever be ignored or wrong, so none is accepted.
 *
 * `accountId` and `connectionId` are a different matter and are accepted freely. They
 * narrow a query rather than authorise it: RLS is applied independently of the filter, so
 * an id belonging to somebody else simply intersects with zero visible rows and returns
 * nothing. There is no id a caller can supply that widens what they can see.
 *
 * ERRORS ARE NOT EMPTY LISTS
 * Every failure goes through `fail()` and throws. A read that could not run and an
 * account that genuinely holds no positions are different facts, and a `catch` returning
 * `[]` here would render a broker outage as a flat, confident "no open positions" — the
 * one reading a trader must not be given. Loading is the caller's concern; this layer
 * reports either the data or the failure.
 */

function fail(action: string, error: PostgrestError): never {
  throw new Error(`Could not ${action}: ${error.message}`);
}

/**
 * The staleness rule is re-exported rather than redefined.
 *
 * It lives in `../supabase/providerRows.ts` because that module has no runtime imports at
 * all — only `import type` — which is what lets `tests/providers/providerRows.test.ts`
 * exercise it. `tsconfig.tests.json` records that Bun cannot resolve the `npm:` specifier
 * behind `@supabase/supabase-js`, so anything importing this file transitively cannot run
 * under `bun test`. Putting a pure rule here would have made it untestable.
 */
export { ageMsOf, stalenessOf, PROVIDER_STALE_AFTER_MS };

/**
 * The ceiling on any single read, whatever a caller asks for.
 *
 * PostgREST enforces its own `max-rows`, but that setting lives in project configuration
 * this bundle cannot see and cannot be relied on to exist. Clamping here means a caller
 * passing a limit from a URL parameter cannot ask for a trader's entire deal history in
 * one response.
 */
const MAX_ROWS = 1000;

/** Rows to return when a caller expresses no preference. */
const DEFAULT_ROW_LIMIT = 200;

/**
 * The dashboard's "recent fills" panel shows a handful of rows and no more.
 *
 * Fifty is a screenful with room to scroll, and it is chosen as a default rather than
 * left unbounded because this method runs on a page that is not the trade history: an
 * unbounded read here would pull years of deals across the wire to render ten of them.
 */
const RECENT_EXECUTION_LIMIT = 50;

const clampLimit = (limit: number | undefined, fallback: number): number => {
  if (limit === undefined || !Number.isFinite(limit)) return fallback;
  return Math.min(Math.max(1, Math.floor(limit)), MAX_ROWS);
};

/**
 * The three statuses that mean an order is still live, and the four that mean it is done.
 *
 * Both lists are taken from the `provider_order_status` enum at
 * `supabase/migrations/0008_integrations.sql:136-138` rather than guessed, and between
 * them they name seven of its eight members. The eighth is `unknown`, and it is in
 * neither on purpose: that migration's own comment (lines 131-134) explains that
 * `unknown` is what a provider returns for a historical order carrying no status field,
 * and that inferring `filled` from a non-zero filled quantity would mislabel an order
 * that partially filled and was then cancelled. We are no better placed to guess than the
 * ingest was. Filing it under `working` would show a finished order as live; filing it
 * under `historical` would hide one that may still be working.
 *
 * The consequence is a real hole and is why `"all"` is the default: an order with an
 * unknown status appears only in an unfiltered list. A screen offering the two filters
 * should offer "all" alongside them.
 */
const WORKING_ORDER_STATUSES: readonly ProviderOrderStatus[] = [
  "pending",
  "open",
  "partiallyFilled",
];

const HISTORICAL_ORDER_STATUSES: readonly ProviderOrderStatus[] = [
  "filled",
  "cancelled",
  "rejected",
  "expired",
];

export type ProviderOrderScope = "all" | "working" | "historical";

export interface ProviderOrderQuery {
  limit?: number;
  scope?: ProviderOrderScope;
}

export interface ProviderExecutionQuery {
  limit?: number;
}

/** The most recent of a set of timestamps, ignoring the ones that are absent. */
function latestTimestamp(values: readonly (string | null)[]): string | null {
  return values.reduce<string | null>((latest, value) => {
    if (value === null) return latest;
    if (latest === null) return value;
    // An unparseable timestamp compares false and is skipped rather than being allowed
    // to win by producing NaN — it would otherwise become "the latest sync" forever.
    return Date.parse(value) > Date.parse(latest) ? value : latest;
  }, null);
}

/**
 * The half-open UTC interval `[start, end)` covering the caller's local calendar day.
 *
 * THE TIMEZONE BOUNDARY, STATED EXPLICITLY
 * `provider_executions.executed_at` is `timestamptz` and therefore an instant in UTC,
 * while `ProviderAccountSummary.executionsToday` is defined as fills falling on the
 * caller's LOCAL today (`../types/providers.ts:277`). Those are different windows for
 * most of the world: a London trader at 00:30 has a "today" that began an hour before
 * UTC midnight in summer, and a Sydney trader's today began the previous UTC afternoon.
 * Comparing against UTC midnight would put the first few hours of a trader's session
 * under yesterday's count, which is exactly the number they would check after a morning
 * of trading.
 *
 * So the boundary is computed in the browser's own zone and then converted to the two
 * UTC instants that bracket it. `new Date(y, m, d)` is local midnight by definition, and
 * `d + 1` rolls the month and the year over correctly. Adding 24 hours in milliseconds
 * would not: on the two days a year a zone changes offset, a local day is 23 or 25 hours
 * long, and the fixed-offset version would either miss an hour of fills or count an hour
 * of the next day's.
 *
 * The interval is half-open so that a fill landing exactly on midnight is counted once,
 * by tomorrow, rather than by both days.
 */
function localDayBoundsUtc(now: Date = new Date()): { startIso: string; endIso: string } {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return { startIso: start.toISOString(), endIso: end.toISOString() };
}

/** Total the values that were actually reported, or null when none were. */
function sumReported(values: readonly (number | null)[]): number | null {
  const reported = values.filter((value): value is number => value !== null);
  if (reported.length === 0) return null;
  return reported.reduce((total, value) => total + value, 0);
}

/**
 * Every synced account, optionally narrowed to one, each with its connection embedded.
 *
 * Shared by four of the methods below so that there is a single place where the account
 * projection and its join are spelled out. Ordered oldest first — the order the trader
 * connected them — because the alternative, an unordered read, lets Postgres return the
 * dashboard's accounts in a different sequence between two loads.
 */
async function readAccounts(accountId?: string): Promise<ProviderAccountWithConnection[]> {
  let request = getSupabase()
    .from("provider_accounts")
    .select(PROVIDER_ACCOUNT_WITH_CONNECTION_COLUMNS)
    .order("created_at", { ascending: true });

  if (accountId !== undefined) request = request.eq("id", accountId);

  const { data, error } = await request;
  if (error) fail("load your connected accounts", error);
  return (data as unknown as ProviderAccountRow[]).map(toProviderAccountWithConnection);
}

/**
 * How many fills landed on the caller's local today.
 *
 * A `head: true` count rather than a fetch, following `supabase/functions/broker/index.ts:114-118`:
 * the answer is a single integer and pulling the rows to measure `.length` would move a
 * day of deal history across the wire to render one tile. `count` is `number | null` even
 * on success, and the null is coalesced the same way that file does it.
 */
async function countExecutionsToday(accountId?: string): Promise<number> {
  const { startIso, endIso } = localDayBoundsUtc();
  let request = getSupabase()
    .from("provider_executions")
    .select("id", { count: "exact", head: true })
    .gte("executed_at", startIso)
    .lt("executed_at", endIso);

  if (accountId !== undefined) request = request.eq("account_id", accountId);

  const { count, error } = await request;
  if (error) fail("count today's fills", error);
  return count ?? 0;
}

export const providerService = {
  /** Every synced account, with the status of the connection it belongs to. */
  async getProviderAccounts(): Promise<ProviderAccountWithConnection[]> {
    return readAccounts();
  },

  /**
   * One account, or undefined when there is not one to return.
   *
   * A row that does not exist and a row belonging to somebody else are indistinguishable
   * here, and that is the correct behaviour rather than a limitation worth working
   * around. RLS filters the second case out before the query returns, so both arrive as
   * zero rows — which means this method cannot be used to discover whether an account id
   * exists. Reporting the two differently would be exactly that oracle.
   */
  async getProviderAccount(accountId: string): Promise<ProviderAccountWithConnection | undefined> {
    const { data, error } = await getSupabase()
      .from("provider_accounts")
      .select(PROVIDER_ACCOUNT_WITH_CONNECTION_COLUMNS)
      .eq("id", accountId)
      .maybeSingle();

    if (error) fail("load that account", error);
    if (!data) return undefined;
    return toProviderAccountWithConnection(data as unknown as ProviderAccountRow);
  },

  /**
   * Open positions, across every account or narrowed to one.
   *
   * Not limited. A position row is current exposure rather than history — the table holds
   * at most one row per market per side (`0008_integrations.sql:603-615`) — so the set is
   * bounded by how many markets the trader is in, and truncating it would under-report
   * somebody's risk.
   */
  async getOpenPositions(accountId?: string): Promise<ProviderPosition[]> {
    let request = getSupabase()
      .from("provider_positions")
      .select(PROVIDER_POSITION_COLUMNS)
      .order("opened_at", { ascending: false, nullsFirst: false })
      // A second key so the order is total. `opened_at` is nullable and several
      // positions can share one instant, and without a tiebreak those rows are free to
      // swap places between reads, which reorders the table under the trader's cursor.
      .order("symbol", { ascending: true });

    if (accountId !== undefined) request = request.eq("account_id", accountId);

    const { data, error } = await request;
    if (error) fail("load your open positions", error);
    return mapUsableRows(data as unknown as ProviderPositionRow[], toProviderPosition);
  },

  /** Orders, most recently placed first. See `WORKING_ORDER_STATUSES` on `scope`. */
  async getOrders(accountId?: string, options?: ProviderOrderQuery): Promise<ProviderOrder[]> {
    const scope: ProviderOrderScope = options?.scope ?? "all";
    let request = getSupabase()
      .from("provider_orders")
      .select(PROVIDER_ORDER_COLUMNS)
      .order("placed_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(clampLimit(options?.limit, DEFAULT_ROW_LIMIT));

    if (accountId !== undefined) request = request.eq("account_id", accountId);
    if (scope === "working") request = request.in("status", [...WORKING_ORDER_STATUSES]);
    if (scope === "historical") request = request.in("status", [...HISTORICAL_ORDER_STATUSES]);

    const { data, error } = await request;
    if (error) fail("load your orders", error);
    return mapUsableRows(data as unknown as ProviderOrderRow[], toProviderOrder);
  },

  /**
   * Fills, most recent first.
   *
   * Ordered on `executed_at` — when the broker says the fill happened — and not on
   * `created_at`, which is when our ingest wrote it. A connector coming back after an
   * outage writes a week of backfill in one pass, and ordering on the write time would
   * present all of it as having just happened.
   */
  async getDeals(
    accountId?: string,
    options?: ProviderExecutionQuery,
  ): Promise<ProviderExecution[]> {
    let request = getSupabase()
      .from("provider_executions")
      .select(PROVIDER_EXECUTION_COLUMNS)
      .order("executed_at", { ascending: false })
      .order("id", { ascending: false })
      .limit(clampLimit(options?.limit, DEFAULT_ROW_LIMIT));

    if (accountId !== undefined) request = request.eq("account_id", accountId);

    const { data, error } = await request;
    if (error) fail("load your trade history", error);
    return mapUsableRows(data as unknown as ProviderExecutionRow[], toProviderExecution);
  },

  /** The newest fills across every account, for the dashboard's activity panel. */
  async getRecentExecutions(limit?: number): Promise<ProviderExecution[]> {
    return providerService.getDeals(undefined, {
      limit: clampLimit(limit, RECENT_EXECUTION_LIMIT),
    });
  },

  /**
   * The dashboard's provider tiles.
   *
   * `hasAccount` is the field that keeps the rest of this object honest. A trader with
   * nothing connected and a trader whose account is genuinely flat both produce zero
   * counts, and only the discriminator separates them — so the UI chooses its empty state
   * on `hasAccount` and never on whether a number happens to be zero
   * (`../types/providers.ts:263-270`). Nothing here substitutes 0 for an unreported
   * figure: every money field is null unless something actually reported it.
   */
  async getAccountSummary(accountId?: string): Promise<ProviderAccountSummary> {
    const entries = await readAccounts(accountId);
    const accounts = entries.map((entry) => entry.account);

    if (accounts.length === 0) {
      // Two queries skipped rather than issued, because with no account in scope both can
      // only return nothing. The zero counts here are arithmetic and not a guess — no
      // accounts hold no positions — while every money field stays null, since "no
      // account reported a balance" is precisely what null means on these fields.
      return {
        hasAccount: false,
        connectedAccounts: 0,
        openPositions: 0,
        executionsToday: 0,
        balance: null,
        equity: null,
        unrealisedPnl: null,
        currency: null,
        lastSyncedAt: null,
      };
    }

    // Independent reads, so they are issued together rather than in sequence.
    const [positions, executionsToday] = await Promise.all([
      providerService.getOpenPositions(accountId),
      countExecutionsToday(accountId),
    ]);

    const currencies = new Set(
      accounts.map((account) => account.currency).filter((code): code is string => code !== null),
    );

    /**
     * Whether the accounts in scope can be added up at all.
     *
     * `ProviderAccountSummary` carries one `balance` and one `currency`, so totalling a
     * USD account and a EUR one produces a number that is not a quantity of anything and
     * then labels it with whichever currency won. That is worse than reporting nothing:
     * a dash says "we cannot tell you", and a wrong total says "this is your money". So
     * the money block is filled in only when the figures are commensurable — a single
     * account, or several that all name the same currency — and is null otherwise.
     */
    const commensurable =
      accounts.length <= 1 ||
      (currencies.size === 1 && accounts.every((account) => account.currency !== null));

    return {
      hasAccount: true,
      connectedAccounts: accounts.length,
      // The length of the same list the positions screen renders, rather than a separate
      // count query. `getOpenPositions` drops rows it cannot read, and a count taken in
      // Postgres would include those — leaving a tile saying "4 open" above a table
      // showing three.
      openPositions: positions.length,
      executionsToday,
      balance: commensurable ? sumReported(accounts.map((account) => account.balance)) : null,
      equity: commensurable ? sumReported(accounts.map((account) => account.equity)) : null,
      // Summed from the positions and not from `provider_accounts.unrealised_pnl`,
      // because `../types/providers.ts:281-282` defines the field that way.
      unrealisedPnl: commensurable
        ? sumReported(positions.map((position) => position.unrealisedPnl))
        : null,
      currency: currencies.size === 1 ? ([...currencies][0] ?? null) : null,
      lastSyncedAt: latestTimestamp(accounts.map((account) => account.lastSyncedAt)),
    };
  },

  /**
   * How current the data is, and how sure we are of that.
   *
   * Across several accounts this reports the most recent write, matching how
   * `ProviderAccountSummary.lastSyncedAt` is defined, and pairs it with the status of the
   * connection that produced it so the timestamp and the status describe the same thing.
   *
   * `connectionStatus` falls back to `disconnected` when there is no account in scope.
   * It is the member that claims least: the field is frozen at whatever connect or verify
   * last wrote and is never liveness (`../types/providers.ts:308-314`), so asserting
   * anything more here would be inventing a signal `staleness` already carries honestly.
   */
  async getProviderSyncStatus(accountId?: string): Promise<ProviderSyncStatus> {
    const entries = await readAccounts(accountId);
    const lastSyncedAt = latestTimestamp(entries.map((entry) => entry.account.lastSyncedAt));

    // One clock reading for both derivations, so `ageMs` and `staleness` cannot disagree
    // about which side of the threshold the same timestamp fell on.
    const now = Date.now();

    const freshest =
      entries.find((entry) => entry.account.lastSyncedAt === lastSyncedAt) ?? entries[0];

    return {
      lastSyncedAt,
      staleness: stalenessOf(lastSyncedAt, now),
      ageMs: ageMsOf(lastSyncedAt, now),
      connectionStatus: freshest?.connectionStatus ?? "disconnected",
    };
  },
};
