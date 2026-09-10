/**
 * Turning what a MetaTrader terminal reports into the rows the app already stores.
 *
 * Two jobs, both boring on purpose. It coerces untrusted JSON into the exact enum
 * labels `0008_integrations.sql` declares, and it deduplicates each batch by its
 * conflict key before anything is written. Neither is optional:
 *
 *  - An unknown enum label is `22P02 invalid input value for enum`, which fails the
 *    whole chunk rather than the one row, so every enum-typed column below is written
 *    from a validated literal and never passed through from the body.
 *  - Two rows with the same conflict key in ONE upsert is `21000 ON CONFLICT DO UPDATE
 *    command cannot affect row a second time`. Postgres will not let a single
 *    statement touch a row twice, so a duplicate inside a batch is a hard failure of
 *    the entire write and not a duplicate row. That makes `dedupe` a correctness
 *    requirement, not a tidy-up.
 */

import { asNumber, asObject, asString, asText } from "./shared.ts";
import type { Row } from "./repo.ts";

/** A validated member of an enum type, or the given fallback. */
function oneOf<T extends string>(value: unknown, allowed: readonly T[], fallback: T): T {
  const text = typeof value === "string" ? value.trim() : "";
  return (allowed as readonly string[]).includes(text) ? (text as T) : fallback;
}

/**
 * An instant as ISO text, from ISO text, epoch seconds or epoch milliseconds.
 *
 * MetaTrader's Python API returns epoch SECONDS, and a JavaScript `Date` built from
 * one lands in January 1970. The threshold below is the boundary the two units can be
 * told apart at: 1e11 seconds is the year 5138 and 1e11 milliseconds is 1973, so any
 * plausible trading timestamp is unambiguous. Guessing wrong here would date a fill
 * to 1970 and put it outside every window the UI queries — data present in the table
 * and invisible everywhere.
 */
export function asInstant(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return null;
    const ms = value < 1e11 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  const text = asString(value);
  if (text === null) return null;
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
}

/* ------------------------------------------------------------------ */
/* Enum vocabularies, copied from 0008_integrations.sql                 */
/* ------------------------------------------------------------------ */

const SEGMENTS = [
  "spot",
  "margin",
  "futures",
  "options",
  "funding",
  "portfolio",
  "trading",
] as const;
const ENVIRONMENTS = ["live", "demo", "sandbox"] as const;
const KINDS = [
  "spot",
  "perp",
  "future",
  "option",
  "forex",
  "metal",
  "index",
  "cfd",
  "crypto",
] as const;
const ORDER_TYPES = [
  "market",
  "limit",
  "stop",
  "stopLimit",
  "takeProfit",
  "takeProfitLimit",
  "trailingStop",
  "other",
] as const;
const ORDER_STATUSES = [
  "pending",
  "open",
  "partiallyFilled",
  "filled",
  "cancelled",
  "rejected",
  "expired",
  "unknown",
] as const;
const TIF = ["GTC", "IOC", "FOK", "GTD", "GTX", "unknown"] as const;

/**
 * The instrument kind, defaulting to `cfd`.
 *
 * `cfd` rather than the column's own default of `perp`: a retail MetaTrader symbol is
 * a contract for difference far more often than it is a perpetual future, and every
 * row here is written with this column set so that default never applies. The
 * connector may say `forex`, `metal`, `index` or `crypto` when it knows, which it does
 * from the symbol's path in the terminal — this function does not guess from the
 * symbol name, because `EURUSD.pro` and `XAUUSD.m` are broker-specific spellings and a
 * classifier built on them is wrong for the next broker.
 */
export function instrumentKind(value: unknown): (typeof KINDS)[number] {
  return oneOf(value, KINDS, "cfd");
}

/* ------------------------------------------------------------------ */
/* MetaQuotes member names, which is what the connector actually sends  */
/* ------------------------------------------------------------------ */

/**
 * WHAT ARRIVES ON THE WIRE, AND WHY IT IS A NAME RATHER THAN A NUMBER
 * `connector/fortaflow_connector/adapters/mt5.py:262-265` widens every enum-valued
 * field through a documented integer-to-name table and emits `widened.name`. So a
 * position's `type` is the string `"POSITION_TYPE_BUY"`, an order carries `type` and
 * `state`, a deal carries `type` and `entry`, and no row ever carries a key named
 * `side` at all. An integer MetaQuotes has not documented widens to JSON `null`
 * (`enums/_table.py:65-84`), so an unrecognised value arrives as absence rather than as
 * a plausible-looking wrong answer.
 *
 * WHY THESE TABLES ARE COPIED RATHER THAN IMPORTED
 * The same vocabulary already exists on the sibling read path — `ORDER_SHAPES` and
 * `ORDER_STATUSES` in `integrations/providers/metatrader/map/orders.ts:44-77`, `sideOf`
 * in `map/positions.ts:190-194`, `TRADE_TYPES` in `map/deals.ts:76`. All four are
 * module-private, and the one exported wrapper, `sideOf` in `map/orders.ts:303`,
 * defaults an unrecognised type to `"buy"`, which is exactly the guess this file refuses
 * to make. Importing the modules that hold them would also pull `symbols.ts` and
 * `scalars.ts` into this function for two lookup objects. They are copied instead, and
 * both places are named here so a member added to one is added to the other: the two
 * paths write the same `provider_*` tables, and a name only one of them knows is a row
 * that appears or vanishes depending on which one wrote it.
 */

/** MetaTrader's nine order types as this schema's `type` and side. */
const ORDER_SHAPES: Record<string, { type: (typeof ORDER_TYPES)[number]; side: "buy" | "sell" }> = {
  ORDER_TYPE_BUY: { type: "market", side: "buy" },
  ORDER_TYPE_SELL: { type: "market", side: "sell" },
  ORDER_TYPE_BUY_LIMIT: { type: "limit", side: "buy" },
  ORDER_TYPE_SELL_LIMIT: { type: "limit", side: "sell" },
  ORDER_TYPE_BUY_STOP: { type: "stop", side: "buy" },
  ORDER_TYPE_SELL_STOP: { type: "stop", side: "sell" },
  ORDER_TYPE_BUY_STOP_LIMIT: { type: "stopLimit", side: "buy" },
  ORDER_TYPE_SELL_STOP_LIMIT: { type: "stopLimit", side: "sell" },
  // A close-by closes a long against a short on a hedging account and reduces both, so
  // neither side is true of it. `side` is `not null`, and the choice is between an
  // arbitrary-but-documented value and dropping an order the trader really placed.
  // `type: "other"` is the flag that says the side is not meaningful, and this is the
  // same answer `map/orders.ts:53-60` gives, which is the point: one order must not be
  // stored differently depending on which mapper saw it.
  ORDER_TYPE_CLOSE_BY: { type: "other", side: "buy" },
};

/** MetaTrader's ten order states as this schema's `status`. */
const ORDER_STATE_NAMES: Record<string, (typeof ORDER_STATUSES)[number]> = {
  ORDER_STATE_STARTED: "pending",
  ORDER_STATE_PLACED: "open",
  ORDER_STATE_CANCELED: "cancelled",
  ORDER_STATE_PARTIAL: "partiallyFilled",
  ORDER_STATE_FILLED: "filled",
  ORDER_STATE_REJECTED: "rejected",
  ORDER_STATE_EXPIRED: "expired",
  // The three request states are the terminal's in-flight bookkeeping: the order has
  // been asked for and the server has not answered yet.
  ORDER_STATE_REQUEST_ADD: "pending",
  ORDER_STATE_REQUEST_MODIFY: "pending",
  ORDER_STATE_REQUEST_CANCEL: "pending",
};

/**
 * The position and deal names that carry a side, and deliberately only those.
 *
 * IT IS AN EXPLICIT LIST BECAUSE A PREFIX TEST WOULD BE WRONG
 * `DEAL_TYPE_BUY_CANCELED` begins with `DEAL_TYPE_BUY` and is not a buy — it is a fill
 * the server withdrew. Matching on a prefix would enter a cancelled deal into a
 * trader's history as a real one, which is the single most damaging thing this file
 * could do, so every name that means a trade is written out and everything else falls
 * through to null. `map/deals.ts:76` draws the same line with the same two members.
 */
const SIDE_NAMES: Record<string, "buy" | "sell"> = {
  POSITION_TYPE_BUY: "buy",
  POSITION_TYPE_SELL: "sell",
  DEAL_TYPE_BUY: "buy",
  DEAL_TYPE_SELL: "sell",
};

/**
 * `buy` or `sell`, or null when the payload does not say.
 *
 * Three shapes are accepted, and the two older ones are kept on purpose. The connector
 * in this repository sends MetaQuotes member names; an out-of-repo connector built
 * against the earlier contract sends MetaTrader's integer codes, where
 * `POSITION_TYPE_BUY` and `ORDER_TYPE_BUY` are both 0 and their sell counterparts 1, or
 * the bare words. Dropping either older shape would stop a connector already in the
 * field without any message saying why.
 *
 * Null rather than a default because `side` is `not null` with no default on three of
 * these tables — a guessed side would invert a trade, so the row is skipped instead.
 * That is also the right answer for every deal type that is not a fill: a commission
 * sweep, a balance adjustment, a charge, interest, a dividend, tax and a cancelled deal
 * all reach this function and none of them has a side. They return null and are skipped
 * by `dealRow`, which is correct and not an omission — they are money movements rather
 * than trades, and `provider_transactions` is where they would belong. Turning them
 * into fills to avoid the skip would put trades a trader never made into their history.
 */
export function side(value: unknown): "buy" | "sell" | null {
  if (value === 0) return "buy";
  if (value === 1) return "sell";
  const text = typeof value === "string" ? value.trim() : "";
  const named = SIDE_NAMES[text] ?? ORDER_SHAPES[text]?.side;
  if (named !== undefined) return named;
  const word = text.toLowerCase();
  if (word === "buy" || word === "long") return "buy";
  if (word === "sell" || word === "short") return "sell";
  return null;
}

/** `long` or `short`, or null. Same reasoning as `side`. */
export function positionSide(value: unknown): "long" | "short" | null {
  const asSide = side(value);
  return asSide === null ? null : asSide === "buy" ? "long" : "short";
}

/**
 * The order type, defaulting to `other`.
 *
 * Falls through to `oneOf` so a payload that already speaks this schema's vocabulary —
 * `"limit"`, `"stopLimit"` — still works. Unlike `side`, an unrecognised type does not
 * drop the row: `type` has a safe "we could not tell" member and the order itself is
 * still worth storing, whereas a wrong side is worse than no row.
 */
export function orderType(value: unknown): (typeof ORDER_TYPES)[number] {
  const text = typeof value === "string" ? value.trim() : "";
  return ORDER_SHAPES[text]?.type ?? oneOf(value, ORDER_TYPES, "other");
}

/** The order status, defaulting to `unknown`. Same fallthrough as `orderType`. */
export function orderStatus(value: unknown): (typeof ORDER_STATUSES)[number] {
  const text = typeof value === "string" ? value.trim() : "";
  return ORDER_STATE_NAMES[text] ?? oneOf(value, ORDER_STATUSES, "unknown");
}

/**
 * A price level, where MetaTrader spells "not set" as `0.0`.
 *
 * `0012_mt5_connector.sql:199-202` states the contract these columns are declared
 * under: null means "no stop set" and a stop stored at zero is a claim that the
 * trader's downside is unprotected in the opposite direction. A position showing a
 * stop-loss of 0.00 reads as protected on a screen and is not, and no instrument
 * trades at zero, so nothing is lost by refusing the value.
 *
 * `adapters/mt5.py:113-116` already applies this to `sl`, `tp` and `priceStoplimit`
 * before they leave the trader's machine, so for the connector in this repository the
 * zero branch is unreachable. It is here for the same reason `side` still accepts
 * integers: an out-of-repo connector posting the terminal's raw values must not be able
 * to write a stop at zero.
 */
export function priceLevel(value: unknown): number | null {
  const level = asNumber(value);
  return level === null || level === 0 ? null : level;
}

/**
 * The last row for each conflict key, in first-seen key order.
 *
 * "Last wins" is the same rule the upsert itself applies across chunks, so choosing it
 * inside a chunk keeps one behaviour rather than two. See the note on hedge-mode
 * positions in `ingest-rows.ts` for the one case where this discards information.
 *
 * THE DELIMITER IS U+0000, AND IT IS WRITTEN AS AN ESCAPE ON PURPOSE
 * A printable separator makes the key ambiguous. `external_id` is broker-supplied text
 * and `CHILD_KEY` joins three fields, so with a space the pair
 * ("acct", "12 34") and ("acct 12", "34") produce one key and one of the two rows is
 * silently dropped from the batch. No value reaching this function can contain a NUL,
 * which is what makes the join injective.
 *
 * It is spelled `\u0000` rather than embedded as a raw byte because a raw NUL makes
 * this file *binary* to the tooling: git stops producing a line diff for it and grep
 * and ripgrep skip its contents by default, reporting only "Binary file matches". A
 * file in this directory that a `user_id` audit silently walks past is a worse defect
 * than any it could contain. The runtime value is identical.
 */
export function dedupe(rows: readonly Row[], columns: readonly string[]): Row[] {
  const byKey = new Map<string, Row>();
  for (const row of rows) {
    byKey.set(columns.map((column) => String(row[column] ?? "")).join("\u0000"), row);
  }
  return [...byKey.values()];
}

/* ------------------------------------------------------------------ */
/* The account snapshot                                                */
/* ------------------------------------------------------------------ */

/**
 * `ENUM_ACCOUNT_TRADE_MODE` as MQL5 numbers it.
 *
 * `tradeMode` is one of the six enum fields the connector forwards UNWIDENED —
 * `adapters/mt5.py:177` lists `trade_mode` in `_RAW_ENUM_ATTRS` and `mt5.py:199` reads
 * it with `_int`, so it arrives as a bare integer and not as a member name like the
 * other enums. Widening it is therefore this side's job. That is the deliberate
 * direction and `map/accounts.ts:45-64` argues it: which `environment` a row lands in
 * is a FortaFlow schema commitment, and schema commitments stay on FortaFlow's servers
 * where changing one is a deploy rather than a request that every trader update
 * software on their own machine. The numbering is repeated here from that file, which
 * is the second copy of it and the reason both are named in each other's comments.
 */
const TRADE_MODE_DEMO = 0;
const TRADE_MODE_CONTEST = 1;
const TRADE_MODE_REAL = 2;

/** The same three, should a future connector widen them itself. */
const TRADE_MODE_NAMES: Record<string, (typeof ENVIRONMENTS)[number]> = {
  ACCOUNT_TRADE_MODE_DEMO: "demo",
  ACCOUNT_TRADE_MODE_CONTEST: "demo",
  ACCOUNT_TRADE_MODE_REAL: "live",
};

/**
 * Which environment an account snapshot describes.
 *
 * WHY THIS IS NOT `oneOf(account["environment"], …)` ALONE
 * The connector does not send an `environment` field, so that call could only ever
 * return its `live` default — and it did, which recorded every demo account in the
 * product as live. A trader's practice account then appears beside their real one with
 * nothing distinguishing them, and any equity or P&L rollup that spans environments
 * counts imaginary money as real. The trade mode is the only thing in the snapshot that
 * answers the question, so it is read.
 *
 * A contest account is a demo account with a leaderboard — no real money is at risk —
 * so it maps to `demo` rather than to `sandbox`. `sandbox` in this codebase means an
 * exchange's separate testnet host, which MetaTrader has no equivalent of.
 *
 * `live` remains the fallback when nothing says otherwise, because `environment` has no
 * fourth "unknown" member and one of the three has to be chosen. It is unchanged
 * behaviour for a payload that carries no trade mode at all.
 */
function environmentOf(account: Record<string, unknown>): (typeof ENVIRONMENTS)[number] {
  // An explicit `environment` still wins: a caller that already knows has said so.
  const declared = account["environment"];
  if (
    typeof declared === "string" &&
    (ENVIRONMENTS as readonly string[]).includes(declared.trim())
  ) {
    return declared.trim() as (typeof ENVIRONMENTS)[number];
  }
  const mode = account["tradeMode"];
  if (mode === TRADE_MODE_DEMO || mode === TRADE_MODE_CONTEST) return "demo";
  if (mode === TRADE_MODE_REAL) return "live";
  return TRADE_MODE_NAMES[typeof mode === "string" ? mode.trim() : ""] ?? "live";
}

/**
 * The `account` block as a `provider_accounts` row, or null if it has no login.
 *
 * `external_id` is the MetaTrader login, because that is the only identifier a
 * terminal offers that survives a restart, a reinstall and a broker-side password
 * change. It is `not null`, so a snapshot without one cannot be stored and is skipped
 * rather than stored under a fabricated id that the next sync would not match.
 *
 * `user_id` and `connection_id` are NOT set here. They are stamped by
 * `upsertAccount`, from the device row.
 */
export function accountRow(value: unknown, nowIso: string): Row | null {
  const account = asObject(value);
  if (account === null) return null;
  const login = asText(account["login"]);
  if (login === null) return null;

  return {
    external_id: login,
    label: asString(account["name"]) ?? asString(account["label"]) ?? login,
    segment: oneOf(account["segment"], SEGMENTS, "trading"),
    currency: asString(account["currency"]),
    environment: environmentOf(account),
    login,
    server: asString(account["server"]),
    provider_name: asString(account["company"]) ?? "",
    balance: asNumber(account["balance"]),
    equity: asNumber(account["equity"]),
    leverage: asNumber(account["leverage"]),
    margin_used: asNumber(account["margin"]) ?? asNumber(account["marginUsed"]),
    margin_free: asNumber(account["marginFree"]),
    // The percentage MetaTrader itself uses to decide a margin call, added by
    // `0012_mt5_connector.sql:242-243` and read rather than computed: equity/margin_used
    // is undefined at zero margin and brokers apply their own rounding, so a derived
    // figure would disagree with the number on the trader's own terminal.
    margin_level: asNumber(account["marginLevel"]),
    unrealised_pnl: asNumber(account["profit"]) ?? asNumber(account["unrealisedPnl"]),
    observed_at: asInstant(account["observedAt"]) ?? nowIso,
    last_synced_at: nowIso,
    snapshot_raw: account,
    updated_at: nowIso,
  };
}

export { ORDER_STATUSES, ORDER_TYPES, TIF, oneOf };
