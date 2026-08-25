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

const SEGMENTS = ["spot", "margin", "futures", "options", "funding", "portfolio", "trading"] as const;
const ENVIRONMENTS = ["live", "demo", "sandbox"] as const;
const KINDS = ["spot", "perp", "future", "option", "forex", "metal", "index", "cfd", "crypto"] as const;
const ORDER_TYPES = [
  "market", "limit", "stop", "stopLimit", "takeProfit", "takeProfitLimit", "trailingStop", "other",
] as const;
const ORDER_STATUSES = [
  "pending", "open", "partiallyFilled", "filled", "cancelled", "rejected", "expired", "unknown",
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

/**
 * `buy` or `sell`, or null when the payload does not say.
 *
 * Accepts MetaTrader's integer codes as well as words: `POSITION_TYPE_BUY` and
 * `ORDER_TYPE_BUY` are both 0 and their sell counterparts 1. Null rather than a
 * default because `side` is `not null` with no default on three of these tables — a
 * guessed side would invert a trade, so the row is skipped instead.
 */
export function side(value: unknown): "buy" | "sell" | null {
  if (value === 0) return "buy";
  if (value === 1) return "sell";
  const text = typeof value === "string" ? value.trim().toLowerCase() : "";
  if (text === "buy" || text === "long") return "buy";
  if (text === "sell" || text === "short") return "sell";
  return null;
}

/** `long` or `short`, or null. Same reasoning as `side`. */
export function positionSide(value: unknown): "long" | "short" | null {
  const asSide = side(value);
  return asSide === null ? null : asSide === "buy" ? "long" : "short";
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
    environment: oneOf(account["environment"], ENVIRONMENTS, "live"),
    login,
    server: asString(account["server"]),
    provider_name: asString(account["company"]) ?? "",
    balance: asNumber(account["balance"]),
    equity: asNumber(account["equity"]),
    leverage: asNumber(account["leverage"]),
    margin_used: asNumber(account["margin"]) ?? asNumber(account["marginUsed"]),
    margin_free: asNumber(account["marginFree"]),
    unrealised_pnl: asNumber(account["profit"]) ?? asNumber(account["unrealisedPnl"]),
    observed_at: asInstant(account["observedAt"]) ?? nowIso,
    last_synced_at: nowIso,
    snapshot_raw: account,
    updated_at: nowIso,
  };
}

export { ORDER_STATUSES, ORDER_TYPES, TIF, oneOf };
