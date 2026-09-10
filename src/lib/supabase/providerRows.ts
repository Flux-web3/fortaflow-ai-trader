import type { Direction } from "../types";
import type {
  ProviderAccount,
  ProviderAccountWithConnection,
  ProviderConnectionStatus,
  ProviderEnvironment,
  ProviderExecution,
  ProviderOrder,
  ProviderOrderStatus,
  ProviderOrderType,
  ProviderPosition,
  ProviderSide,
  ProviderStaleness,
} from "../types/providers";

/**
 * Translation layer between the synced `provider_*` rows and the domain types in
 * `../types/providers`.
 *
 * WHY THIS IS A SEPARATE FILE FROM `rows.ts`, AND WHY IT PARSES INSTEAD OF CASTING
 * `rows.ts`'s header (lines 46-49) says its jsonb columns are "cast to their domain
 * types rather than validated", and justifies that with "this app is the only writer,
 * and it writes through the same mappers" — then adds the condition under which the
 * choice stops holding: "If a third party ever writes to these tables, parse them here
 * instead." These tables are that case. Every row here is written by the MT5 connector
 * running on the trader's own machine, out of a payload MetaTrader produced, mapped by
 * `supabase/functions/connector/ingest-map.ts`. Nothing in this repo controls the
 * terminal's build, the broker's spelling, or which fields a future MetaQuotes release
 * decides to stop sending. So the mappers below parse defensively: a missing key, an
 * unexpected null, a `numeric` that arrived as a string, and an enum value outside the
 * union all have a defined outcome, and none of them is a thrown exception. One
 * malformed row must not take out a trader's whole trade history.
 *
 * WHAT "DEFENSIVELY" DOES NOT MEAN
 * It does not mean inventing a value. `money()` keeps null as null for the reason
 * `rows.ts:672` gives — "not reported" and "zero" are different on a balance — and
 * three fields have no honest fallback at all, so a row missing one of them is dropped
 * rather than guessed at. See `UNUSABLE ROWS` below.
 *
 * WHAT IS DELIBERATELY NOT PROJECTED
 * `raw` and `snapshot_raw`. Both hold the provider's untouched payload — `accountRow`
 * in `supabase/functions/connector/ingest-map.ts` writes the entire account block into
 * `snapshot_raw` — so selecting either would ship provider internals, and whatever
 * configuration the terminal happened to include, to the browser. No projection in this
 * file names them and none ever should. Likewise there is no reference anywhere here to
 * `provider_credentials`, `connector_devices` or `connector_pairings`: those have RLS
 * enabled with no policy and their grants revoked (`0008_integrations.sql:288-297`), so
 * they are unreachable from the browser by design, and naming them would be a request
 * to change that.
 *
 * TENANCY
 * `user_id` is on every one of these tables and is in none of these projections. SELECT
 * is gated by the `"read own rows"` policy at `0008_integrations.sql:1049-1069`, which
 * compares `(select auth.uid())` against `user_id` inside Postgres. Reading the column
 * back would only tell the browser what it already proved to get the row.
 */

/* ------------------------------------------------------------------ */
/* Coercion helpers          */
/* ------------------------------------------------------------------ */

/**
 * What PostgREST may hand back for a `numeric` column.
 *
 * Postgres `numeric` is arbitrary-precision, so PostgREST is entitled to send it as a
 * JSON string rather than a number whenever precision demands it — the same hazard
 * `rows.ts:41-44` documents. `undefined` is in the union because a column belonging to
 * a migration that has not been applied is absent from the response object rather than
 * null, and a reader that treats absent as a hard error fails for the entire window
 * between two deploys.
 */
type PgNumeric = number | string | null | undefined;

/** What PostgREST may hand back for a `text` column, absence included. */
type PgText = string | null | undefined;

/**
 * Coerce a numeric that the schema guarantees is present.
 *
 * NaN is folded into the fallback rather than propagated. `rows.ts`'s `num()` does not
 * do this and does not need to, because it reads values this app wrote; here a
 * non-numeric string in a numeric column would otherwise travel as NaN into a sum and
 * turn one bad row into a whole tile reading "NaN". `Number("")` is 0 in JavaScript, so
 * a blank string is rejected before it can be read as a real zero quantity.
 */
const num = (value: PgNumeric, fallback = 0): number => {
  if (value === null || value === undefined) return fallback;
  if (typeof value === "string" && value.trim() === "") return fallback;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};

/**
 * Coerce a numeric that may legitimately not have been reported.
 *
 * null money stays null, exactly as `rows.ts:672-674` has it: "not reported" and "zero"
 * are different facts on a balance, and on a stop loss they are the difference between
 * a trade with no protection and a trade protected at zero. Unparseable also becomes
 * null instead of 0 for the same reason — a dash is a true statement about a value we
 * could not read, and a zero is a false one.
 */
const money = (value: PgNumeric): number | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** Coerce a text column the schema declares `not null default ''`. */
const text = (value: PgText, fallback = ""): string =>
  typeof value === "string" ? value : fallback;

/** Coerce a text column that is nullable, where null is the reportable answer. */
const nullableText = (value: PgText): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/**
 * Coerce a `timestamptz` that may be null.
 *
 * Timestamps are passed through as the ISO strings PostgREST sends rather than parsed
 * into `Date`. The domain types declare them as `string`, and converting here would
 * force every consumer to re-serialise for React keys and query caches.
 */
const timestamp = (value: PgText): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/* ------------------------------------------------------------------ */
/* Enum parsers        */
/* ------------------------------------------------------------------ */

/**
 * Every vocabulary below is parsed against a runtime set rather than cast.
 *
 * The reason is forward-compatibility in the direction that actually happens: a later
 * migration widens one of these Postgres enums, the connector starts writing the new
 * member, and this bundle — cached in a browser that has not reloaded since — receives
 * a value its union does not contain. A cast would put that string into a field typed
 * as the narrow union and every `switch` downstream would fall through to a branch it
 * was never checked against. Mapping to a declared member keeps the type honest.
 *
 * Each fallback is chosen so that the wrong answer is the harmless one, and two of
 * these vocabularies have no harmless answer at all — see `parseSide`.
 */

const ORDER_STATUSES: readonly ProviderOrderStatus[] = [
  "pending",
  "open",
  "partiallyFilled",
  "filled",
  "cancelled",
  "rejected",
  "expired",
  "unknown",
];

const ORDER_TYPES: readonly ProviderOrderType[] = [
  "market",
  "limit",
  "stop",
  "stopLimit",
  "takeProfit",
  "takeProfitLimit",
  "trailingStop",
  "other",
];

const CONNECTION_STATUSES: readonly ProviderConnectionStatus[] = [
  "pending",
  "connected",
  "syncing",
  "error",
  "disconnected",
];

const ENVIRONMENTS: readonly ProviderEnvironment[] = ["live", "demo", "sandbox"];

/**
 * `unknown` is a declared member of `provider_order_status` and not a failure to try —
 * `0008_integrations.sql:131-134` makes that point about the enum itself. So an
 * unrecognised status has somewhere truthful to go.
 */
export const parseOrderStatus = (value: PgText): ProviderOrderStatus =>
  ORDER_STATUSES.find((status) => status === value) ?? "unknown";

/** `other` is the catch-all the enum already carries, for the same reason. */
export const parseOrderType = (value: PgText): ProviderOrderType =>
  ORDER_TYPES.find((type) => type === value) ?? "other";

/**
 * An unrecognised connection status becomes `disconnected`.
 *
 * Of the five members that is the only one that claims nothing: `connected` and
 * `syncing` would assert data is flowing, and `error` would assert something is broken
 * when all we know is that we did not recognise a word. `ProviderSyncStatus`
 * (`../types/providers.ts:308-314`) already warns that this column is never liveness,
 * and `staleness` carries that signal instead.
 */
export const parseConnectionStatus = (value: PgText): ProviderConnectionStatus =>
  CONNECTION_STATUSES.find((status) => status === value) ?? "disconnected";

/**
 * An unrecognised environment becomes `demo`, never `live`.
 *
 * `../types/providers.ts:52` states the one directional guarantee this vocabulary
 * carries — "A demo account must never read as live" — so the fallback is chosen to
 * keep that true rather than to be neutral. It is not neutral: a live account
 * mislabelled `demo` is its own hazard. But the alternative default puts play money and
 * real money behind the same badge, and only one of those two mistakes is one the type
 * explicitly forbids.
 */
export const parseEnvironment = (value: PgText): ProviderEnvironment =>
  ENVIRONMENTS.find((environment) => environment === value) ?? "demo";

/**
 * Buy/sell, and null when it is neither.
 *
 * UNUSABLE ROWS — WHY THIS ONE RETURNS NULL INSTEAD OF A FALLBACK
 * `ProviderSide` is `"buy" | "sell"` and `Direction` is `"long" | "short"`. Neither has
 * a catch-all member, and neither can be given one here: the fallback would have to be
 * one of the two real directions, so an unreadable sell would render as a buy. That is
 * the precise failure `../types/providers.ts:146-149` warns about — "collapsing the two
 * vocabularies is how a short eventually renders as a buy" — and it is worse than a
 * missing row, because a missing fill is visibly missing while an inverted one is a
 * confident lie about which way a trader is exposed. So the mappers below return null
 * for the whole row and the service drops it.
 *
 * Today this branch is unreachable: both columns are `not null` over two-member
 * Postgres enums (`0008_integrations.sql:111` and `:120`), so Postgres itself rejects a
 * third value. It exists for the deploy in which one of those enums is widened.
 */
export const parseSide = (value: PgText): ProviderSide | null =>
  value === "buy" || value === "sell" ? value : null;

/** Long/short for a position, and null when it is neither. Same reasoning as above. */
export const parseDirection = (value: PgText): Direction | null =>
  value === "long" || value === "short" ? value : null;

/* ------------------------------------------------------------------ */
/* A NOTE ON `exactOptionalPropertyTypes`, WHICH IS ON IN THIS REPO    */
/*    */
/* `rows.ts:283-290` spreads optional fields in conditionally, because  */
/* `{ stopPrice: undefined }` is a different type from `{}` and the     */
/* distinction is load-bearing there. No mapper below needs that, and   */
/* the reason is a deliberate choice in the contract rather than luck:  */
/* every field on every type in `../types/providers.ts` is required and */
/* nullable (`number | null`), not optional. "The provider did not      */
/* report this" is therefore expressed as null on a field that always   */
/* exists, which is a fact the UI can render as an em dash, rather than */
/* as an absent key a consumer has to remember to check. Assigning null */
/* directly is correct here; do not "modernise" these into optionals.   */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* provider_connections     */
/* ------------------------------------------------------------------ */

/**
 * The connection fields an account screen needs, and nothing further.
 *
 * `external_id` is absent for the reason `rows.ts:658-662` gives about its own
 * equivalent: it is the provider's handle for the grant and only the Edge Function has
 * a use for it. `options` is absent too. It is non-secret by construction — the
 * encrypted half lives in `provider_credentials` and a descriptor's `AuthField` decides
 * which side a field falls on (`0008_integrations.sql:269-280`) — but it is a free-form
 * jsonb bag of per-connection broker settings, and shipping a bag to a screen that
 * needs four scalars is how the next field added to it ends up in the browser without
 * anyone deciding that it should.
 */
export interface ProviderConnectionRow {
  id: string;
  provider_id: PgText;
  label: PgText;
  status: PgText;
}

export const PROVIDER_CONNECTION_COLUMNS = "id, provider_id, label, status";

/* ------------------------------------------------------------------ */
/* provider_accounts        */
/* ------------------------------------------------------------------ */

export interface ProviderAccountRow {
  id: string;
  connection_id: string;
  login: PgText;
  server: PgText;
  provider_name: PgText;
  label: PgText;
  currency: PgText;
  environment: PgText;
  segment: PgText;
  balance: PgNumeric;
  equity: PgNumeric;
  margin_used: PgNumeric;
  margin_free: PgNumeric;
  /** Added by `0012_mt5_connector.sql:242-243`. Read, not computed. */
  margin_level: PgNumeric;
  leverage: PgNumeric;
  unrealised_pnl: PgNumeric;
  observed_at: PgText;
  last_synced_at: PgText;
  /**
   * Populated by PostgREST's embedding syntax, not by a column — the same mechanism
   * `rows.ts:265-269` documents for `strategies (name)`.
   *
   * Nullable and optional because the embed can come back empty in a way the foreign
   * key does not prevent: `connection_id` is `not null` with an FK, but RLS is applied
   * per table, so a hypothetical account whose parent connection the caller cannot
   * select would arrive with a null parent rather than be excluded. Both tables carry
   * the identical `"read own rows"` policy and the connector writes both under one
   * `user_id`, so this should not occur; `toProviderAccountWithConnection` handles it
   * anyway rather than assuming the invariant holds across a future schema change.
   */
  provider_connections?: ProviderConnectionRow | null;
}

/**
 * `external_id` is deliberately absent, for the reason `rows.ts:658-662` states: it is
 * the provider's own handle for someone's live trading account, and no screen here has
 * a use for it. `login` and `server` ARE projected and are not credentials — a login is
 * the number the trader reads off their own terminal and MetaQuotes publishes server
 * names — but `../types/providers.ts:87-91` is why `login` is masked for display rather
 * than printed in full.
 *
 * `raw` and `snapshot_raw` are absent, permanently. See the file header.
 */
export const PROVIDER_ACCOUNT_COLUMNS =
  "id, connection_id, login, server, provider_name, label, currency, environment, " +
  "segment, balance, equity, margin_used, margin_free, margin_level, leverage, " +
  "unrealised_pnl, observed_at, last_synced_at";

/** The account projection with its parent connection embedded, as one select string. */
export const PROVIDER_ACCOUNT_WITH_CONNECTION_COLUMNS = `${PROVIDER_ACCOUNT_COLUMNS}, provider_connections (${PROVIDER_CONNECTION_COLUMNS})`;

/* ------------------------------------------------------------------ */
/* provider_positions     */
/* ------------------------------------------------------------------ */

export interface ProviderPositionRow {
  id: string;
  account_id: string;
  external_id: PgText;
  provider_symbol: PgText;
  symbol: PgText;
  side: PgText;
  quantity: PgNumeric;
  entry_price: PgNumeric;
  mark_price: PgNumeric;
  /** These four are added by `0012_mt5_connector.sql:207-213`. */
  stop_loss: PgNumeric;
  take_profit: PgNumeric;
  swap: PgNumeric;
  commission: PgNumeric;
  unrealised_pnl: PgNumeric;
  leverage: PgNumeric;
  margin: PgNumeric;
  opened_at: PgText;
  provider_updated_at: PgText;
}

/**
 * `liquidation_price`, `realised_pnl`, `instrument_kind`, `margin_mode` and `raw` are
 * not projected: no field on `ProviderPosition` consumes them, and a projection is the
 * cheapest place to keep a table's growth from reaching the browser by default.
 */
export const PROVIDER_POSITION_COLUMNS =
  "id, account_id, external_id, provider_symbol, symbol, side, quantity, entry_price, " +
  "mark_price, stop_loss, take_profit, swap, commission, unrealised_pnl, leverage, " +
  "margin, opened_at, provider_updated_at";

/* ------------------------------------------------------------------ */
/* provider_orders   */
/* ------------------------------------------------------------------ */

export interface ProviderOrderRow {
  id: string;
  account_id: string;
  external_id: PgText;
  provider_symbol: PgText;
  symbol: PgText;
  side: PgText;
  /**
   * The column is plain lower-case `type`; `0008_integrations.sql:514-516` explains why
   * the DDL quotes it and why renaming it was rejected. It needs no quoting inside a
   * PostgREST select string.
   */
  type: PgText;
  status: PgText;
  quantity: PgNumeric;
  filled_quantity: PgNumeric;
  price: PgNumeric;
  average_price: PgNumeric;
  stop_price: PgNumeric;
  /** Added by `0012_mt5_connector.sql:220-222`, and not the same thing as stop_price. */
  stop_loss: PgNumeric;
  take_profit: PgNumeric;
  placed_at: PgText;
  provider_updated_at: PgText;
}

export const PROVIDER_ORDER_COLUMNS =
  "id, account_id, external_id, provider_symbol, symbol, side, type, status, quantity, " +
  "filled_quantity, price, average_price, stop_price, stop_loss, take_profit, " +
  "placed_at, provider_updated_at";

/* ------------------------------------------------------------------ */
/* provider_executions      */
/* ------------------------------------------------------------------ */

export interface ProviderExecutionRow {
  id: string;
  account_id: string;
  external_id: PgText;
  order_external_id: PgText;
  position_external_id: PgText;
  provider_symbol: PgText;
  symbol: PgText;
  side: PgText;
  quantity: PgNumeric;
  price: PgNumeric;
  fee: PgNumeric;
  fee_currency: PgText;
  realised_pnl: PgNumeric;
  executed_at: PgText;
  /**
   * Added by `0014_provider_read_surface.sql`, both nullable. Declared optional because
   * a column from an unapplied migration is absent from the response object rather than
   * null, so the mapper has to read three states and not two: absent (the migration has
   * not run), null (it has, but this row was ingested before it), and a value.
   */
  commission?: PgNumeric;
  swap?: PgNumeric;
}

/**
 * The base projection, which every applied migration up to 0013 satisfies.
 *
 * `quote_quantity`, `liquidity`, `instrument_kind`, `magic`, `comment` and `raw` are not
 * projected because no field on `ProviderExecution` reads them.
 */
const PROVIDER_EXECUTION_BASE_COLUMNS =
  "id, account_id, external_id, order_external_id, position_external_id, " +
  "provider_symbol, symbol, side, quantity, price, fee, fee_currency, realised_pnl, " +
  "executed_at";

/**
 * The two fee components 0014 adds, kept as their own constant.
 *
 * THE DECISION, AND WHY THE SPLIT EXISTS
 * A column named in a PostgREST select that does not exist in the database does not come
 * back absent — PostgREST rejects the entire request with a 400. So naming `commission`
 * and `swap` here couples this file to 0014: run this code against a database without
 * that migration and every execution read fails, not just the two columns. That coupling
 * is accepted, because the deploy order is migration first and then app code, which
 * makes the dependency point the safe way round. 0014 adds two nullable columns and
 * nothing reads them until this bundle ships, so the migration is deployable on its own;
 * only the reverse — app code ahead of its migration — breaks, and that is the ordering
 * the deploy already forbids. The alternative, a probe-and-retry on 400, would spend a
 * round trip on every cold read to paper over a schema drift that ought to be loud.
 *
 * It is a separate constant so that the escape hatch is one line rather than an edit
 * inside a string: appending nothing produces a valid pre-0014 projection, and
 * `toProviderExecution` already maps both fields to null when they are absent, so the
 * narrower read degrades to "components not recorded" instead of failing.
 *
 * Note that null survives 0014 regardless. Rows ingested before it keep null in both
 * columns forever, which `../types/providers.ts:216-222` calls the honest answer for a
 * row whose components were never stored. Absence is the two-deploy window; null is
 * permanent for the history that predates it.
 */
const PROVIDER_EXECUTION_COMPONENT_COLUMNS = "commission, swap";

export const PROVIDER_EXECUTION_COLUMNS = `${PROVIDER_EXECUTION_BASE_COLUMNS}, ${PROVIDER_EXECUTION_COMPONENT_COLUMNS}`;

/* ------------------------------------------------------------------ */
/* Mappers      */
/* ------------------------------------------------------------------ */

/**
 * Drop the rows a mapper could not read, keep the rest.
 *
 * The three mappers that can return null do so only where inventing a value would be a
 * confident lie about a trader's direction or about when a fill happened — see
 * `parseSide`. Filtering here rather than throwing means a single unreadable row costs
 * that row, not the whole list. The narrowing predicate is what lets the result type
 * lose the null without a cast.
 */
export function mapUsableRows<Row, Domain>(
  rows: readonly Row[],
  map: (row: Row) => Domain | null,
): Domain[] {
  return rows.map(map).filter((mapped): mapped is Domain => mapped !== null);
}

export function toProviderAccount(row: ProviderAccountRow): ProviderAccount {
  return {
    id: row.id,
    connectionId: row.connection_id,
    login: nullableText(row.login),
    server: nullableText(row.server),
    providerName: text(row.provider_name),
    label: text(row.label),
    currency: nullableText(row.currency),
    environment: parseEnvironment(row.environment),
    // `segment` is typed as plain `string` on the domain object rather than as the
    // `provider_account_segment` union, so it is passed through with a default instead
    // of parsed. The default matches the column's own (`0008_integrations.sql:368`).
    segment: text(row.segment, "trading"),
    balance: money(row.balance),
    equity: money(row.equity),
    marginUsed: money(row.margin_used),
    marginFree: money(row.margin_free),
    marginLevel: money(row.margin_level),
    leverage: money(row.leverage),
    unrealisedPnl: money(row.unrealised_pnl),
    observedAt: timestamp(row.observed_at),
    lastSyncedAt: timestamp(row.last_synced_at),
  };
}

/**
 * An account paired with its connection's status.
 *
 * `connectionId` is read from the account's own `connection_id` column rather than from
 * the embedded row's `id`. They are the same value whenever the embed arrived, and when
 * it did not the column is still correct — so taking it from the column means a missing
 * embed costs the status and the label, not the identity of the row.
 */
export function toProviderAccountWithConnection(
  row: ProviderAccountRow,
): ProviderAccountWithConnection {
  const connection = row.provider_connections ?? null;
  return {
    account: toProviderAccount(row),
    connectionId: row.connection_id,
    connectionStatus: parseConnectionStatus(connection?.status),
    provider: text(connection?.provider_id),
    connectionLabel: text(connection?.label),
  };
}

/**
 * One open position, or null when its side is unreadable.
 *
 * `quantity` uses the present-value coercion with a 0 fallback rather than `money()`,
 * because the column is `not null default 0` (`0008_integrations.sql:633`) and the
 * domain field is a non-nullable `number`: here 0 is the schema's own answer and not an
 * invented one. Every other figure on a position is nullable in both places.
 */
export function toProviderPosition(row: ProviderPositionRow): ProviderPosition | null {
  const side = parseDirection(row.side);
  if (side === null) return null;
  return {
    id: row.id,
    accountId: row.account_id,
    externalId: nullableText(row.external_id),
    providerSymbol: text(row.provider_symbol),
    symbol: text(row.symbol),
    side,
    quantity: num(row.quantity),
    entryPrice: money(row.entry_price),
    markPrice: money(row.mark_price),
    stopLoss: money(row.stop_loss),
    takeProfit: money(row.take_profit),
    unrealisedPnl: money(row.unrealised_pnl),
    swap: money(row.swap),
    commission: money(row.commission),
    leverage: money(row.leverage),
    margin: money(row.margin),
    openedAt: timestamp(row.opened_at),
    providerUpdatedAt: timestamp(row.provider_updated_at),
  };
}

/**
 * One order, or null when its side or its placement time is unreadable.
 *
 * `placed_at` is non-nullable on the domain type because the column is
 * `not null default now()` (`0008_integrations.sql:533`), and
 * `../types/providers.ts:204-210` makes the case: a nullable field would force every
 * consumer to write a branch the database cannot reach. That leaves this mapper with no
 * value to fall back to, so an unreadable timestamp drops the row for the same reason
 * `toProviderExecution` drops a fill — substituting "now" would file a months-old order
 * at the top of a list sorted by exactly that column.
 */
export function toProviderOrder(row: ProviderOrderRow): ProviderOrder | null {
  const side = parseSide(row.side);
  const placedAt = timestamp(row.placed_at);
  if (side === null || placedAt === null) return null;
  return {
    id: row.id,
    accountId: row.account_id,
    externalId: text(row.external_id),
    providerSymbol: text(row.provider_symbol),
    symbol: text(row.symbol),
    side,
    type: parseOrderType(row.type),
    status: parseOrderStatus(row.status),
    quantity: num(row.quantity),
    filledQuantity: num(row.filled_quantity),
    price: money(row.price),
    averagePrice: money(row.average_price),
    stopPrice: money(row.stop_price),
    stopLoss: money(row.stop_loss),
    takeProfit: money(row.take_profit),
    placedAt,
    providerUpdatedAt: timestamp(row.provider_updated_at),
  };
}

/**
 * One fill, or null when its side or its timestamp is unreadable.
 *
 * `executed_at` joins `side` on the list of fields with no honest fallback. It is
 * `not null default now()` in the schema, so it is always present in practice, but the
 * default is what makes substituting a value dangerous rather than safe: a fill given
 * "now" because its real time could not be read lands on today, and `executionsToday`
 * in `../services/providerService.ts` counts exactly that boundary. A fill missing from
 * the count is a gap; a fill moved into today is a wrong number presented as a right
 * one.
 *
 * `fee`, `quantity` and `price` take the 0 fallback because all three are
 * `not null default 0` and non-nullable on the domain type. `commission` and `swap` do
 * not: they are the separate components, null both while 0014 is unapplied and forever
 * on rows ingested before it, and `../types/providers.ts:216-228` is explicit that the
 * null renders as an em dash. Summing a null component into 0 would also break the
 * documented sign convention, under which a cost is negative.
 */
export function toProviderExecution(row: ProviderExecutionRow): ProviderExecution | null {
  const side = parseSide(row.side);
  const executedAt = timestamp(row.executed_at);
  if (side === null || executedAt === null) return null;
  return {
    id: row.id,
    accountId: row.account_id,
    externalId: text(row.external_id),
    orderExternalId: nullableText(row.order_external_id),
    positionExternalId: nullableText(row.position_external_id),
    providerSymbol: text(row.provider_symbol),
    symbol: text(row.symbol),
    side,
    quantity: num(row.quantity),
    price: num(row.price),
    fee: num(row.fee),
    commission: money(row.commission),
    swap: money(row.swap),
    feeCurrency: text(row.fee_currency),
    realisedPnl: money(row.realised_pnl),
    executedAt,
  };
}

/* ------------------------------------------------------------------ */
/* Freshness — pure, and deliberately kept out of the service        */
/* ------------------------------------------------------------------ */

/**
 * How long without a write before the data is called stale.
 *
 * MIRRORS `DEVICE_STALE_AFTER_MS` IN
 * `supabase/functions/integrations/repo/connector.ts:280`, AND MUST BE KEPT IN STEP.
 * That constant cannot be imported: it lives in a Deno Edge Function, outside this
 * bundle's module graph and its TypeScript project. The value is not independent — as
 * that file's own comment says, it is a multiple of the connector's heartbeat interval,
 * three of them, so two consecutive missed pushes elapse before a trader is told
 * anything. If the heartbeat ever changes, both copies move together or the account
 * card and the device card will disagree about the same silence.
 */
export const PROVIDER_STALE_AFTER_MS = 3 * 60 * 1000;

/**
 * Milliseconds since the last ingest write, or null when there has not been one.
 *
 * Clamped at zero. A negative age means the row was written at an instant the browser
 * has not reached yet, which happens whenever the trader's machine or their broker's
 * clock runs ahead of the one rendering the page — common enough on a VPS. "Just now"
 * is the truthful summary of that; "-4 minutes ago" is not a duration.
 *
 * An unparseable timestamp yields null, the same answer as never having synced, because
 * both mean the age is not known. `stalenessOf` reports that as `unknown` rather than
 * as fresh.
 */
export function ageMsOf(lastSyncedAt: string | null, now = Date.now()): number | null {
  if (lastSyncedAt === null || lastSyncedAt === "") return null;
  const written = Date.parse(lastSyncedAt);
  if (Number.isNaN(written)) return null;
  return Math.max(0, now - written);
}

/**
 * Fresh, stale, or not known.
 *
 * `unknown` is not a milder `stale`. It is the answer for an account that has never
 * been synced at all, which `../types/providers.ts:297-299` separates deliberately: an
 * account with no `lastSyncedAt` has never had data, while a stale one had data and
 * stopped. A UI that collapsed them would tell a trader who has just connected that
 * their feed has gone down.
 *
 * Pure, and living here rather than in the service, so that the rule can be tested
 * without a database or a Supabase client in scope — `../services/providerService.ts`
 * re-exports it for callers. The boundary is exclusive: an age exactly equal to the
 * threshold is still fresh, because the threshold is the point at which a second push
 * has been missed and not the instant the first one was due.
 */
export function stalenessOf(lastSyncedAt: string | null, now = Date.now()): ProviderStaleness {
  const age = ageMsOf(lastSyncedAt, now);
  if (age === null) return "unknown";
  return age > PROVIDER_STALE_AFTER_MS ? "stale" : "fresh";
}
