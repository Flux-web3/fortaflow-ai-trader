/**
 * Database rows as the browser is allowed to see them.
 *
 * WHY A PROJECTION AND NOT `return row`
 * The tables carry columns the browser must never receive, and the two that matter are
 * not obvious from a column name. `provider_accounts.raw` and `snapshot_raw` hold the
 * provider's untouched payload — kept because a mapping bug is only recoverable if the
 * original is still there — and several providers include account-level identifiers, and
 * on at least one, the API key label, inside it. Returning a row wholesale is how that
 * reaches a network tab. So every field the browser gets is named here, once, and a
 * column added by a future migration is invisible until someone adds it deliberately.
 *
 * WHAT IS DELIBERATELY ABSENT
 * Nothing from `provider_credentials`, in any form. Not the ciphertext, not the key
 * version, not a four-character prefix of the key, not a boolean saying which fields
 * were filled in. `PublicConnection` in `src/lib/types/index.ts` says the same thing from
 * the other side, and this file is the half that enforces it: the credentials table is
 * never read on a path that returns to a browser.
 *
 * WHY THE READS ARE BATCHED THE WAY THEY ARE
 * A connections page shows every connection, its accounts, and each account's balances
 * and open positions. Done naively that is one query per account per dataset, which for
 * a trader with four connections is thirty round trips inside one Edge Function
 * invocation. `readConnections` issues five, regardless of how many connections exist,
 * and groups in memory — see the note there.
 */

import type { Row, ScopedRepo } from "../repo/port.ts";
import { TABLES } from "../repo/tables.ts";
import type { Capability } from "../core/capabilities.ts";
import { providers } from "../providers/index.ts";

/* ------------------------------------------------------------------ */
/* Column readers                                                      */
/* ------------------------------------------------------------------ */

/**
 * The three readers every mapper below is built from.
 *
 * They exist because PostgREST's JSON is looser than the schema suggests: a `numeric`
 * arrives as a string, a `null` arrives for any nullable column, and a column added by a
 * migration this deployment has not applied is simply absent. Reading those with `as
 * number` compiles and then produces `NaN` in a trader's equity figure, which is worse
 * than a wrong number because it renders as nothing at all.
 *
 * `num` returns null rather than 0 for an unreadable value, and that distinction is the
 * whole reason it exists: a balance of zero and a balance nobody has read are different
 * facts, and only one of them should make a trader open their exchange to check.
 */
const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

const num = (value: unknown): number | null => {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

/** A numeric column that a caller needs as a number, with an explicit floor. */
const numOr = (value: unknown, fallback: number): number => num(value) ?? fallback;

/* ------------------------------------------------------------------ */
/* Accounts                                                            */
/* ------------------------------------------------------------------ */

/** Per-asset holdings, as the browser reads them. */
export interface PublicBalance {
  asset: string;
  free: number;
  locked: number;
  total: number;
}

/** Open exposure, as the browser reads it. */
export interface PublicPosition {
  symbol: string;
  providerSymbol: string;
  side: string;
  quantity: number;
  entryPrice: number | null;
  markPrice: number | null;
  unrealisedPnl: number | null;
  leverage: number | null;
}

export interface PublicAccount {
  id: string;
  externalId: string;
  label: string;
  segment: string;
  currency: string | null;
  settleAsset: string | null;
  environment: string;
  login: string | null;
  server: string | null;
  capabilities?: Capability[];
  balances?: PublicBalance[];
  positions?: PublicPosition[];
  equity?: number | null;
}

/**
 * A balance row, or null when the asset is empty.
 *
 * WHY ZERO HOLDINGS ARE DROPPED HERE RATHER THAN IN THE QUERY
 * A Binance spot account lists several hundred assets and a trader holds a handful; the
 * rest are zeros the exchange reports for completeness. Filtering in SQL would need
 * `or(free.gt.0,locked.gt.0,total.gt.0)` on a numeric column, which PostgREST will do but
 * which then has to stay in step with this definition of "empty" in two places. Filtering
 * here costs one pass over rows already fetched and keeps the rule in one place.
 *
 * The consequence is stated in the wire type and is worth repeating: an empty `balances`
 * means the account holds nothing, never that nothing was read.
 */
function toBalance(row: Row): PublicBalance | null {
  const asset = text(row["asset"]);
  if (asset === null) return null;
  const free = numOr(row["free"], 0);
  const locked = numOr(row["locked"], 0);
  const total = numOr(row["total"], 0);
  if (free === 0 && locked === 0 && total === 0) return null;
  return { asset, free, locked, total };
}

/**
 * A position row, or null when it is flat.
 *
 * A zero-quantity position is a closed one. Several providers return it that way rather
 * than omitting it, and the engine's prune step only removes what the provider stopped
 * reporting — so a provider that keeps reporting a closed position at quantity zero would
 * otherwise put a flat row on the trader's dashboard alongside their real exposure.
 */
function toPosition(row: Row): PublicPosition | null {
  const quantity = numOr(row["quantity"], 0);
  if (quantity === 0) return null;
  const providerSymbol = text(row["provider_symbol"]) ?? "";
  return {
    symbol: text(row["symbol"]) ?? providerSymbol,
    providerSymbol,
    side: text(row["side"]) ?? "long",
    quantity,
    entryPrice: num(row["entry_price"]),
    markPrice: num(row["mark_price"]),
    unrealisedPnl: num(row["unrealised_pnl"]),
    leverage: num(row["leverage"]),
  };
}

/**
 * An account row as the browser reads it.
 *
 * `capabilities` is intersected with the provider's rather than sent as stored. The
 * column is written by an adapter at connect time and can outlive the deployment that
 * wrote it: a capability removed from a descriptor — because the provider withdrew the
 * endpoint, or because it was over-claimed — would otherwise keep appearing in this
 * trader's UI as a sync option that produces nothing. The registry's list is the one
 * that was validated against real methods at boot, so it wins.
 */
export function toPublicAccount(
  row: Row,
  extras?: {
    balances?: PublicBalance[];
    positions?: PublicPosition[];
  },
): PublicAccount {
  const providerId = text(row["provider_id"]);
  const stored = row["capabilities"];
  const declared = Array.isArray(stored) ? (stored as Capability[]) : undefined;
  const narrowed =
    declared !== undefined && providerId !== null && providers.has(providerId)
      ? declared.filter((capability) =>
          providers.descriptor(providerId).capabilities.includes(capability),
        )
      : declared;

  return {
    id: String(row["id"] ?? ""),
    externalId: text(row["external_id"]) ?? "",
    label: text(row["label"]) ?? text(row["external_id"]) ?? "Account",
    segment: text(row["segment"]) ?? "trading",
    currency: text(row["currency"]),
    settleAsset: text(row["settle_asset"]),
    environment: text(row["environment"]) ?? "live",
    login: text(row["login"]),
    server: text(row["server"]),
    ...(narrowed === undefined ? {} : { capabilities: narrowed }),
    ...(extras?.balances === undefined ? {} : { balances: extras.balances }),
    ...(extras?.positions === undefined ? {} : { positions: extras.positions }),
    equity: num(row["equity"]),
  };
}

/* ------------------------------------------------------------------ */
/* Connections                                                         */
/* ------------------------------------------------------------------ */

export type PulledCounts = Partial<Record<string, number>>;

export interface PublicConnection {
  id: string;
  providerId: string;
  providerName: string;
  kind: string;
  label: string;
  status: string;
  environment: string;
  createdAt: string;
  lastVerifiedAt: string | null;
  lastSyncedAt: string | null;
  /** When FortaFlow stopped accepting data for it. Null while it is connected. */
  disconnectedAt: string | null;
  lastError: string;
  accounts: PublicAccount[];
  pulled: PulledCounts | null;
}

/**
 * A connection row plus its accounts, as the browser reads them.
 *
 * `lastSyncedAt` IS DERIVED, NOT READ. `provider_connections` has no such column, and
 * that is the schema being right rather than incomplete: a connection does not sync, its
 * accounts do, and a Binance connection whose futures account synced an hour ago and
 * whose spot account has never synced has no single honest answer. The most recent of the
 * accounts' `last_synced_at` is the one a trader means by "last updated", and computing it
 * here keeps a denormalised column from having to be maintained by every write path.
 *
 * `providerName` falls back to the id, per the wire type's note: a deployment that drops a
 * provider still has that trader's connections in the database, and a card reading
 * "binance" is better than one reading "undefined" or a page that throws.
 *
 * `lastError` is `""` rather than null when nothing is wrong, matching the wire type, so
 * no component has to distinguish "no error" from "error not recorded".
 */
export function toPublicConnection(row: Row, accounts: PublicAccount[]): PublicConnection {
  const providerId = text(row["provider_id"]) ?? "";
  const known = providers.has(providerId) ? providers.descriptor(providerId) : undefined;

  return {
    id: String(row["id"] ?? ""),
    providerId,
    providerName: known?.name ?? providerId,
    kind: known?.kind ?? "exchange",
    label: text(row["label"]) ?? known?.name ?? providerId,
    status: text(row["status"]) ?? "pending",
    environment: text(row["environment"]) ?? "live",
    createdAt: text(row["created_at"]) ?? "",
    lastVerifiedAt: text(row["last_verified_at"]),
    lastSyncedAt: null,
    disconnectedAt: text(row["disconnected_at"]),
    lastError: text(row["last_error"]) ?? "",
    accounts,
    pulled: null,
  };
}

/** The most recent instant among a set of account rows, or null if none has one. */
function latestSync(rows: readonly Row[]): string | null {
  let latest: string | null = null;
  for (const row of rows) {
    const at = text(row["last_synced_at"]);
    if (at === null) continue;
    if (latest === null || at > latest) latest = at;
  }
  return latest;
}

/**
 * Group rows by the value of one column.
 *
 * The in-memory half of the batched read below. Trivial, and named rather than inlined
 * four times, because the alternative to it is four `filter` calls inside a loop over
 * connections — which is quadratic in a trader's row count and, on an account with a few
 * thousand instruments, measurably so inside an invocation with a wall clock.
 */
function groupBy(rows: readonly Row[], column: string): Map<string, Row[]> {
  const grouped = new Map<string, Row[]>();
  for (const row of rows) {
    const key = text(row[column]);
    if (key === null) continue;
    const bucket = grouped.get(key);
    if (bucket === undefined) grouped.set(key, [row]);
    else bucket.push(row);
  }
  return grouped;
}

/**
 * Every connection this trader has, with accounts, balances, open positions and counts.
 *
 * FIVE QUERIES, NOT ONE PER ACCOUNT PER DATASET.
 * The naive shape of this — loop the connections, loop their accounts, read each
 * account's balances and positions — is one round trip per account per dataset. For a
 * trader with four connections and three accounts each that is twenty-six sequential
 * round trips inside a single invocation, and each one pays the full PostgREST latency.
 * Reading all of a trader's rows at once and grouping in memory is five, whatever the
 * trader has, because RLS and the scoped repo already restrict every one of them to that
 * trader — the filter that makes the query small is the same filter that makes it safe.
 *
 * `pulled` counts what is *stored*, not what the last sync happened to write. A sync that
 * ran an incremental pass and wrote four rows has not reduced the trader's history to
 * four, and reporting the run's own row count as "pulled" is how a dashboard ends up
 * saying a two-year backfill produced nothing. Instruments are excluded from the count
 * deliberately: several thousand tradable symbols is a fact about the venue, not about the
 * trader, and putting it beside their execution count reads as noise.
 */
export async function readConnections(repo: ScopedRepo): Promise<PublicConnection[]> {
  const owner = { user_id: repo.owner };
  const [connections, accounts, balances, positions] = await Promise.all([
    repo.select(TABLES.connections, owner),
    repo.select(TABLES.accounts, owner),
    repo.select(TABLES.balances, owner),
    repo.select(TABLES.positions, owner),
  ]);

  const accountsByConnection = groupBy(accounts, "connection_id");
  const balancesByAccount = groupBy(balances, "account_id");
  const positionsByAccount = groupBy(positions, "account_id");

  return connections.map((connection) => {
    const id = String(connection["id"] ?? "");
    const rows = accountsByConnection.get(id) ?? [];
    const providerId = text(connection["provider_id"]);

    const mapped = rows.map((account) => {
      const accountId = String(account["id"] ?? "");
      const held = (balancesByAccount.get(accountId) ?? [])
        .map(toBalance)
        .filter((balance): balance is PublicBalance => balance !== null);
      const open = (positionsByAccount.get(accountId) ?? [])
        .map(toPosition)
        .filter((position): position is PublicPosition => position !== null);

      // The account row has no `provider_id` of its own — it hangs off the connection —
      // so the id is lent to the mapper for the capability intersection it performs.
      return toPublicAccount(
        providerId === null ? account : { ...account, provider_id: providerId },
        { balances: held, positions: open },
      );
    });

    return {
      ...toPublicConnection(connection, mapped),
      lastSyncedAt: latestSync(rows),
    };
  });
}

/**
 * How many rows of each dataset one account has stored.
 *
 * Five `count` queries against an index on `(user_id, account_id)`, which Postgres answers
 * without reading the rows. Kept separate from `readConnections` because the connections
 * page does not need it — it renders from what it already has — and a trader with a
 * hundred thousand executions should not pay for five counts on every poll of a sync's
 * progress. The one screen that wants it asks for it.
 *
 * Five and not six: instruments are excluded on purpose. The other five datasets are the
 * trader's own history, so a count of them answers "how much of my account has arrived".
 * An instrument row is a fact about the venue — that BTCUSDT exists and has this tick size
 * — and its count says how many symbols the exchange listed, which tells the trader
 * nothing about their own import and would move when the exchange adds a pair.
 */
export async function readPulled(repo: ScopedRepo, accountId: string): Promise<PulledCounts> {
  const where = { user_id: repo.owner, account_id: accountId };
  const datasets: ReadonlyArray<readonly [string, string]> = [
    ["orders", TABLES.orders],
    ["executions", TABLES.executions],
    ["positions", TABLES.positions],
    ["balances", TABLES.balances],
    ["transactions", TABLES.transactions],
  ];

  const counts = await Promise.all(datasets.map(([, table]) => repo.count(table, where)));
  const pulled: Record<string, number> = {};
  datasets.forEach(([name], index) => {
    pulled[name] = counts[index] ?? 0;
  });
  return pulled;
}
