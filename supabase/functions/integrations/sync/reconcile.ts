/**
 * Reconciliation: is what we stored actually a faithful picture of what the
 * provider holds?
 *
 * WHY THIS EXISTS AS A FIRST-CLASS ACTION AND NOT AS A DEBUGGING SCRIPT
 * Every failure this file looks for is silent. A page dropped mid-backfill, a
 * conflict key that does not match the unique index in the migration, a job that
 * died halfway through a window, a provider that changed a field's scale — none of
 * them raise anything. They all leave a history that *looks* complete, and the
 * trader finds out when their reported P&L disagrees with the exchange's own screen
 * and they have no way to tell which of the two is lying. Counting the rows and
 * comparing them against the provider is the only way to notice.
 *
 * WHY IT DETECTS AND NEVER REPAIRS
 * A reconciler that fixes what it finds is one nobody can trust, for two reasons.
 * It destroys the evidence: the interesting question about a duplicate is which
 * write produced it, and a silent delete answers it forever. And a repair is a guess
 * about which side is right — the provider usually is, but a provider mid-incident
 * serving a truncated position list is not, and "repair" there means deleting a real
 * position. So this returns a report; acting on it is a decision a human or an
 * explicitly requested resync makes.
 *
 * READ-ONLY, MECHANICALLY
 * Nothing here places, amends or cancels an order, and nothing moves funds. It reads
 * through `ScopedRepo` and through `ProviderAdapter`'s fetch methods, and it writes
 * nothing at all — not even its own findings, which are returned to the caller so
 * that the decision about persisting them stays in the action layer.
 *
 * WHY THERE IS NO PROVIDER BRANCHING, ANYWHERE
 * Providers differ enormously in what they will tell you: spot exchanges have no
 * positions, MetaTrader has no per-asset balance list, several brokers expose no
 * fill ids at all. Expressing those differences as a branch on the provider's identity
 * would put six providers' quirks in the one file meant to be the neutral judge of all
 * of them. They are expressed as capabilities instead: a check whose capability the
 * adapter cannot serve is reported SKIPPED, which is deliberately and visibly
 * different from PASSED. "We checked and it matched" and "we could not check" must
 * never render as the same green tick.
 */

import type { AccountRef, ProviderAdapter } from "../core/adapter.ts";
import { canServe } from "../core/adapter.ts";
import type { Capability } from "../core/capabilities.ts";
import { badRequest, isIntegrationError, redact } from "../core/errors.ts";
import type {
  Balance,
  Execution,
  Page,
  Position,
  ReconciliationCheck,
  ReconciliationReport,
  SyncWindow,
} from "../core/types.ts";
import type { Row, ScopedRepo } from "../repo/port.ts";
import { JOB_COLUMNS, TABLES, type JobStatus } from "../repo/tables.ts";
import { JOB_BACKOFF } from "./backoff.ts";
import type { CursorState } from "./cursor.ts";
import { readCursors } from "./cursor.ts";
import type { ClockLike, LimiterLike, LoggerLike } from "./ports.ts";
import { silentLogger } from "./ports.ts";

/* ------------------------------------------------------------------ */
/* The six checks, named once                                          */
/* ------------------------------------------------------------------ */

/**
 * `ReconciliationCheck.name` is a free string by design — `core/types.ts` says
 * nothing branches on it — but the six names are still a contract with whoever reads
 * the report. A card that says "missing-trades" in one release and "missingTrades"
 * in the next has silently broken every saved filter and every alert rule built on
 * it. Naming them here means the UI imports a constant instead of retyping a
 * literal, and a rename is one edit rather than a hunt.
 */
export const CHECK_NAMES = {
  /** At the provider, absent locally. The one that means lost history. */
  missingTrades: "missing-trades",
  /** One provider fill stored as more than one row. A conflict-key failure. */
  duplicateTrades: "duplicate-trades",
  /** An order we believe filled, with no executions accounting for the quantity. */
  missingFills: "missing-fills",
  /** Stored position size, side or entry disagreeing with the provider's. */
  positionState: "position-state",
  /** Stored balance against provider balance, beyond tolerance. */
  balances: "balances",
  /** A cursor claiming ground its rows never covered, or a job that died mid-window. */
  partialSync: "partial-sync",
} as const;

export type CheckName = (typeof CHECK_NAMES)[keyof typeof CHECK_NAMES];

/* ------------------------------------------------------------------ */
/* The columns this audit reads                                        */
/* ------------------------------------------------------------------ */

/**
 * Table names come from `repo/tables.ts` and are never spelled here. Column names
 * are not centralised anywhere yet, so the ones this file needs are named here
 * rather than left as literals at a dozen call sites: a misspelled column through
 * PostgREST does not throw, it returns undefined, and an undefined quantity reads as
 * a discrepancy. A reconciler inventing a mismatch out of its own typo is worse than
 * no reconciler, because it sends someone to go and look at the provider.
 */
const SCOPE = { userId: "user_id", accountId: "account_id" } as const;

const EXEC_COLS = {
  externalId: "external_id",
  orderExternalId: "order_external_id",
  providerSymbol: "provider_symbol",
  side: "side",
  quantity: "quantity",
  price: "price",
  executedAt: "executed_at",
} as const;

const ORDER_COLS = {
  externalId: "external_id",
  status: "status",
  quantity: "quantity",
  filledQuantity: "filled_quantity",
  providerSymbol: "provider_symbol",
  placedAt: "placed_at",
  updatedAt: "provider_updated_at",
} as const;

const POSITION_COLS = {
  providerSymbol: "provider_symbol",
  side: "side",
  quantity: "quantity",
  entryPrice: "entry_price",
} as const;

const BALANCE_COLS = { asset: "asset", total: "total" } as const;

/* ------------------------------------------------------------------ */
/* Tolerance, never equality                                           */
/* ------------------------------------------------------------------ */

/**
 * How close two figures have to be before this file calls them the same.
 *
 * WHY EQUALITY IS THE WRONG TEST
 * Postgres hands `numeric` back through PostgREST as a decimal *string*, providers
 * serve their own decimals as strings too, and the two are rounded by different rules
 * at different scales: one exchange reports a wallet total to eighteen places, another
 * to two, and MetaTrader rounds to the account currency's cent. Parsing both to
 * `number` and testing `===` therefore fails on data that is perfectly correct — and
 * it fails *intermittently*, on whichever values happen not to be representable in
 * binary floating point. A reconciler that cries wolf over 0.1 + 0.2 gets muted, and
 * a muted reconciler is not a reconciler.
 *
 * Both an absolute and a relative bound are needed, and a difference must breach both
 * to count as a finding. Absolute alone is wrong at scale: 0.01 is nothing against a
 * 900,000 USDT balance and everything against 0.02 BTC. Relative alone is wrong near
 * zero, where any rounding difference is an enormous relative error.
 */
export interface Tolerances {
  /** Absolute, in base units. One satoshi, so dust rounding is not a finding. */
  quantity: number;
  /** Relative, for prices. Five basis points covers VWAP recomputation drift. */
  price: number;
  /** Absolute, in the asset's own units. A cent, because brokers round to one. */
  balance: number;
  /** The relative floor applied to every comparison alongside its absolute bound. */
  relative: number;
}

export const DEFAULT_TOLERANCES: Tolerances = {
  quantity: 1e-8,
  price: 5e-4,
  balance: 0.01,
  relative: 1e-6,
};

/** How many pages of provider history one audit walks before it stops asking. */
const MAX_AUDIT_PAGES = 20;
/** Rows per page to ask for. Adapters clamp this to their documented maximum. */
const AUDIT_PAGE_LIMIT = 500;
/** How many offending ids a finding names before it says "and N more". */
const MAX_REPORTED_IDS = 5;

/**
 * A decimal column or a provider decimal as a number, or null when there is none.
 *
 * Null and zero are kept apart deliberately, which is the whole reason this is not
 * `Number(value) || 0`. `Number(null)` is 0, so the lazy version turns "this provider
 * does not report an entry price" into "the entry price is zero" and then reports a
 * mismatch against a real price — a finding manufactured entirely by the parser. An
 * unparseable string is null for the same reason.
 */
export function toDecimal(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed === "") return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Whether two figures agree to within `absolute`, or failing that within `relative`.
 *
 * Exported because it is the single decision the entire report rests on, and a rule
 * that consequential should be assertable directly rather than only through the
 * behaviour of some check that happens to call it.
 */
export function withinTolerance(
  a: number,
  b: number,
  absolute: number,
  relative: number = DEFAULT_TOLERANCES.relative,
): boolean {
  const difference = Math.abs(a - b);
  if (difference <= absolute) return true;
  const scale = Math.max(Math.abs(a), Math.abs(b));
  return scale > 0 && difference / scale <= relative;
}

/** An ISO instant as epoch milliseconds, or null when absent or unreadable. */
const instantMs = (value: unknown): number | null => {
  if (typeof value !== "string" || value === "") return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
};

/** A text column, or null. Empty is null: the migration defaults several to `''`. */
const text = (value: unknown): string | null =>
  typeof value === "string" && value !== "" ? value : null;

/**
 * A handful of ids, then a count.
 *
 * A finding has to be actionable, and an operator can do nothing with "37 executions
 * are missing". It also has to fit in a card and a log line, so it names the first few
 * and counts the rest.
 */
const nameSome = (ids: readonly string[]): string => {
  const shown = ids.slice(0, MAX_REPORTED_IDS);
  const rest = ids.length - shown.length;
  return rest > 0 ? `${shown.join(", ")} and ${rest} more` : shown.join(", ");
};

/* ------------------------------------------------------------------ */
/* What one audit is handed                                            */
/* ------------------------------------------------------------------ */

/**
 * Everything the reconciler needs. Nothing is reached for.
 *
 * The clock and the limiter are injected for the reason `sync/ports.ts` gives at
 * length: a module that reads the wall clock cannot be tested, and one that calls a
 * provider outside the shared budget gets the trader's API key banned by an audit
 * they never asked for.
 *
 * `accountId` and `account.externalId` are both required and are not the same thing.
 * The first is our own `provider_accounts.id`, which every stored row points at; the
 * second is the provider's id, which the adapter and the report speak. Conflating them
 * makes every check read zero rows and report a catastrophe.
 */
export interface ReconcileInput {
  adapter: ProviderAdapter;
  repo: ScopedRepo;
  /** Our `provider_accounts.id`. The foreign key on every row being audited. */
  accountId: string;
  /** The provider's own handle on the account, as the adapter wants it. */
  account: AccountRef;
  /** The period audited. Anything outside it is not this run's business. */
  window: SyncWindow;
  clock: ClockLike;
  limiter: LimiterLike;
  /** Log context only. Never a credential — see `logContext` below. */
  connectionId?: string;
  log?: LoggerLike;
  /** Per-run overrides; anything absent falls back to `DEFAULT_TOLERANCES`. */
  tolerances?: Partial<Tolerances>;
}

/** The resolved input, so the six checks take one argument rather than nine. */
interface Audit {
  readonly input: ReconcileInput;
  readonly log: LoggerLike;
  readonly tolerances: Tolerances;
  /** `{user_id, account_id}`, the filter every stored read starts from. */
  readonly scope: Row;
  readonly windowFromMs: number;
  readonly windowToMs: number;
}

/* ------------------------------------------------------------------ */
/* Findings                                                           */
/* ------------------------------------------------------------------ */

/**
 * The four outcomes, as constructors, so that every finding carries the fields an
 * operator needs and no call site can forget one.
 *
 * `expected` is always the provider's figure and `actual` always ours, in that order,
 * everywhere in this file. The two being swapped in one check is a bug that reads as
 * a correct report — the numbers are both there and both right, and only the sign of
 * the story is inverted — so the convention is stated once and never varied.
 */
const ok = (
  name: string,
  detail: string,
  expected: number | null = null,
  actual: number | null = null,
): ReconciliationCheck => ({ name, status: "ok", detail, expected, actual });

const warning = (
  name: string,
  detail: string,
  expected: number | null = null,
  actual: number | null = null,
): ReconciliationCheck => ({ name, status: "warning", detail, expected, actual });

const mismatch = (
  name: string,
  detail: string,
  expected: number | null = null,
  actual: number | null = null,
): ReconciliationCheck => ({ name, status: "mismatch", detail, expected, actual });

/**
 * The capability was not available, so nothing was compared.
 *
 * This is the status hard rule "capability-aware" exists for. A spot-only exchange
 * has no position endpoint, and reporting that as `ok` would tell a trader their
 * positions were verified when no position was ever looked at. The detail always
 * names the capability, so the report explains itself without the reader having to
 * know which provider they are looking at.
 */
const skipped = (name: string, capability: Capability, why: string): ReconciliationCheck => ({
  name,
  status: "skipped",
  detail: `Not checked: ${why} (capability "${capability}").`,
  expected: null,
  actual: null,
});

/**
 * The log context for every line this file writes.
 *
 * Ids only. There is no branch here that could reach a credential — the adapter holds
 * those and never hands them out — and the way to keep that true is for the log fields
 * to be assembled in exactly one place that obviously contains none.
 */
const logContext = (audit: Audit): Record<string, unknown> => ({
  connectionId: audit.input.connectionId ?? null,
  accountId: audit.input.accountId,
  accountExternalId: audit.input.account.externalId,
  from: audit.input.window.from,
  to: audit.input.window.to,
});

/**
 * A sentence describing why a provider read could not be completed.
 *
 * `redact()` from `core/errors.ts` runs over it because a provider's own error body is
 * third-party text that occasionally echoes a request back — and a request carries an
 * API key. A message pasted verbatim into a report the UI renders is the one plausible
 * way a credential escapes this file, so it is scrubbed at the boundary rather than
 * trusted not to contain one.
 */
const describeFailure = (thrown: unknown): string => {
  if (isIntegrationError(thrown)) return redact(thrown.message);
  if (thrown instanceof Error) return redact(thrown.message);
  return "the provider read failed for an unrecognised reason";
};

/* ------------------------------------------------------------------ */
/* Reading the provider                                                */
/* ------------------------------------------------------------------ */

/**
 * Walk a paginated provider read to the end of the window, or to the page cap.
 *
 * The cap is not a nicety. Reconciliation runs inside the same Edge Function
 * wall-clock limit as everything else, and an account with two years of high-frequency
 * fills would spend the whole budget here and return nothing at all. Twenty pages is a
 * bounded, useful audit, and the return says whether it saw the whole window — because
 * "no missing trades in the part we could reach" is a different claim from "no missing
 * trades", and a report that conflated them would be reassuring and wrong.
 *
 * `limiter.acquire()` precedes every request. An audit is not more important than the
 * sync it is auditing and must not spend someone else's budget.
 */
async function walkPages<T>(
  audit: Audit,
  read: (window: SyncWindow) => Promise<Page<T>>,
): Promise<{ items: T[]; complete: boolean }> {
  const items: T[] = [];
  let cursor: string | undefined;
  let complete = false;

  for (let page = 0; page < MAX_AUDIT_PAGES; page += 1) {
    await audit.input.limiter.acquire();
    const request: SyncWindow = {
      from: audit.input.window.from,
      to: audit.input.window.to,
      pageLimit: AUDIT_PAGE_LIMIT,
      mode: "reconcile",
      ...(cursor === undefined ? {} : { cursor }),
    };
    const result = await read(request);
    items.push(...result.items);
    // Page-level detail at debug, because the interesting question when an audit is slow
    // or expensive is how many pages it walked, and that is invisible from the report.
    audit.log.debug("reconcile.page", {
      ...logContext(audit),
      page: page + 1,
      rows: result.items.length,
      done: result.done,
    });
    if (result.done || result.cursor === undefined || result.cursor === cursor) {
      complete = true;
      break;
    }
    cursor = result.cursor;
  }
  return { items, complete };
}

/* ------------------------------------------------------------------ */
/* Reading what we stored                                              */
/* ------------------------------------------------------------------ */

/**
 * Every stored row for the audited account, unnarrowed.
 *
 * WHY THE WINDOW PREDICATE IS APPLIED IN MEMORY AND NOT IN THE QUERY
 * `RepoHandle` offers column *equality* filters and nothing else, on purpose: its
 * comment explains that a general predicate language would force the in-memory double
 * in `tests/support/repo.ts` to implement a query planner to stay faithful, and a
 * double that is only approximately faithful is worse than none. So the range is
 * applied after the fetch. The cost is bounded by the fact that this reads one
 * account's rows, and the moment the port grows a named range method this function is
 * the single place that changes.
 *
 * A CONSEQUENCE WORTH STATING, BECAUSE TWO CHECKS DEPEND ON IT
 * Since the fetch is unnarrowed, the window is a *semantic* narrowing and not a cost
 * saving: every row is already in hand. So a check whose question has no window
 * semantics — is this fill stored twice, do these executions add up to this order —
 * may ask it of the whole account for free, and should, because narrowing it would only
 * hide findings.
 */
const storedForAccount = (audit: Audit, table: string): Promise<Row[]> =>
  audit.input.repo.select(table, audit.scope);

/**
 * The subset of those rows the audited window touched.
 *
 * Several columns rather than one, because "did the window touch this row" is not
 * always answered by a single timestamp. An order is placed once and updated whenever
 * it fills, so a resting limit order that filled today was placed a week ago: a filter
 * on `placed_at` alone drops it from the audit of the day it actually filled, and it is
 * then invisible in every window — too old for this one, and not yet filled in the one
 * it was placed in.
 *
 * A row whose timestamps are all unreadable or absent is *kept* rather than dropped.
 * Dropping it would make a corrupt timestamp look like a missing trade in one check and
 * vanish from another, which is the confusing kind of wrong; keeping it means it is
 * compared, and a genuine problem with it surfaces as itself.
 */
function inWindow(audit: Audit, rows: readonly Row[], columns: readonly string[]): Row[] {
  return rows.filter((row) => {
    let readable = false;
    for (const column of columns) {
      const at = instantMs(row[column]);
      if (at === null) continue;
      readable = true;
      if (at >= audit.windowFromMs && at <= audit.windowToMs) return true;
    }
    return !readable;
  });
}

/**
 * The fingerprint of a fill as the *provider* would recognise it: same market, same
 * side, same size, same price, same instant.
 *
 * This is what makes check 2 a statement about duplicated *fills* rather than about
 * duplicated rows. `CONFLICT_KEYS.executions` is `(user_id, account_id, external_id)`,
 * so two rows sharing an external id can only exist where that key was not the one
 * enforced — but the subtler failure is an adapter that derives the id differently on
 * two runs (a synthetic id built from a page offset, say). Then the ids differ, the
 * upsert cannot collide, and one fill lands twice with nothing structurally wrong.
 * Only the fingerprint catches that.
 *
 * The price and quantity go in at fixed scale rather than as raw strings, because the
 * same fill re-read can come back as "0.5" and "0.50000000" and a textual key would
 * call those two different fills.
 */
const fillFingerprint = (row: Row): string => {
  const scale = (value: unknown): string => {
    const parsed = toDecimal(value);
    return parsed === null ? "?" : parsed.toFixed(12);
  };
  return [
    text(row[EXEC_COLS.providerSymbol]) ?? "?",
    text(row[EXEC_COLS.side]) ?? "?",
    scale(row[EXEC_COLS.quantity]),
    scale(row[EXEC_COLS.price]),
    String(instantMs(row[EXEC_COLS.executedAt]) ?? "?"),
  ].join("|");
};

/* ------------------------------------------------------------------ */
/* 1. Missing trades — at the provider, absent locally                 */
/* ------------------------------------------------------------------ */

/**
 * The provider's fills for the window, or why there are none to compare against.
 *
 * Three outcomes and not two. "The adapter cannot serve executions" and "the provider
 * refused the request" both mean no comparison happened, but they mean completely
 * different things to whoever reads the report: the first is permanent and expected,
 * the second is transient and worth retrying. Collapsing them into one empty array
 * would also be the worst possible bug in this file, because an empty provider list
 * compared against stored rows reads as "everything we hold is fabricated".
 */
type ProviderFills =
  | { state: "absent" }
  | { state: "failed"; why: string }
  | { state: "read"; items: Execution[]; complete: boolean };

async function readProviderFills(audit: Audit): Promise<ProviderFills> {
  const { adapter, account } = audit.input;
  const fetchExecutions = adapter.fetchExecutions;
  if (!canServe(adapter, "executions") || typeof fetchExecutions !== "function") {
    return { state: "absent" };
  }
  try {
    const walked = await walkPages<Execution>(audit, (window) =>
      fetchExecutions.call(adapter, account, window),
    );
    return { state: "read", items: walked.items, complete: walked.complete };
  } catch (thrown) {
    return { state: "failed", why: describeFailure(thrown) };
  }
}

/**
 * Every fill the provider reports in the window that we do not hold.
 *
 * This is the check that catches lost history, and lost history is the failure the
 * whole engine is arranged to avoid — see the cursor-ordering argument in
 * `sync/cursor.ts`. Matching is by the provider's own fill id, which is the only
 * identifier both sides agree on.
 *
 * An incomplete walk downgrades the verdict rather than voiding it. Finding a gap in
 * the first twenty pages is a real finding whether or not there are forty more; but
 * finding *no* gap in twenty of sixty pages is not a clean bill of health, so a clean
 * result on a truncated walk is a warning that says so.
 */
function checkMissingTrades(
  audit: Audit,
  fills: ProviderFills,
  storedExecutions: Row[],
): ReconciliationCheck {
  const name = CHECK_NAMES.missingTrades;
  const external = audit.input.account.externalId;
  if (fills.state === "absent") {
    return skipped(name, "executions", "this provider does not expose individual fills");
  }
  if (fills.state === "failed") {
    return warning(name, `Could not compare fills for account ${external}: ${fills.why}`);
  }

  const held = new Set<string>();
  for (const row of storedExecutions) {
    const id = text(row[EXEC_COLS.externalId]);
    if (id !== null) held.add(id);
  }
  const absent = fills.items.map((fill) => fill.externalId).filter((id) => !held.has(id));
  const expected = fills.items.length;
  const actual = expected - absent.length;

  if (absent.length > 0) {
    return mismatch(
      name,
      `Account ${external} is missing ${absent.length} of ${expected} fills the provider reports between ${audit.input.window.from} and ${audit.input.window.to}. Expected to hold every one of them locally; ${actual} are stored. Missing provider fill ids: ${nameSome(absent)}. Re-syncing this window will fetch them, because every write is an upsert.`,
      expected,
      actual,
    );
  }
  const clean = `All ${expected} fills the provider reports for account ${external} in this window are stored locally.`;
  return fills.complete
    ? ok(name, clean, expected, actual)
    : warning(
        name,
        `${clean} The provider had more history than one audit reads (${MAX_AUDIT_PAGES} pages), so this covers the most recent part of the window only.`,
        expected,
        actual,
      );
}

/* ------------------------------------------------------------------ */
/* 2. Duplicate trades — one provider fill stored more than once       */
/* ------------------------------------------------------------------ */

/**
 * The same fill counted twice, which is the failure a wrong upsert conflict key
 * produces.
 *
 * WHY THIS IS THE MOST DANGEROUS OF THE SIX
 * `repo/tables.ts` spells the mechanism out: the incremental window deliberately
 * re-reads three days that were already pulled, because brokers book swap and
 * commission late. Under that design a conflict is the *normal* case, so a table whose
 * key does not match its unique index does not error — it silently doubles a trader's
 * history. Every derived number then doubles with it: volume, fee total, win rate,
 * realised P&L. Nothing looks broken; the numbers are just wrong, and they get worse
 * with every sync.
 *
 * Two passes, reported at two severities, because they are two different bugs:
 *
 *  - By external id. Two rows sharing `(user_id, account_id, external_id)` can only
 *    exist if that key was not the one enforced, so this is a `mismatch` and the
 *    finding names the key that would have prevented it — the operator's next step is
 *    to check the unique index in the migration, not to look at the provider.
 *
 *  - By fingerprint, across *distinct* ids. Same market, side, size, price and instant,
 *    stored under two ids: an adapter deriving synthetic ids differently on two runs.
 *    This is a `warning` and not a `mismatch`, because a large order genuinely can fill
 *    twice for the same size at the same price in the same millisecond, and calling
 *    that corruption would train people to ignore the check.
 *
 * WHY IT IS ASKED OF THE WHOLE ACCOUNT AND NOT OF THE AUDITED WINDOW
 * Duplication has no window semantics. Two rows for one fill double every lifetime
 * aggregate — volume, fee total, win rate, realised P&L — whichever week they were
 * written in, and they keep doing it until someone deletes one. Narrowing this scan to
 * the window would mean a duplicate written last month reads as a clean bill of health
 * this month, in the one direction a reconciler must never be wrong in. It also costs
 * nothing: `storedForAccount` has already fetched every row. The findings below are
 * therefore worded about the account rather than about the period, which is what they
 * always claimed.
 */
function checkDuplicateTrades(audit: Audit, accountExecutions: Row[]): ReconciliationCheck {
  const name = CHECK_NAMES.duplicateTrades;
  const external = audit.input.account.externalId;

  const byId = new Map<string, number>();
  const byFingerprint = new Map<string, Set<string>>();
  let unidentified = 0;

  for (const row of accountExecutions) {
    const id = text(row[EXEC_COLS.externalId]);
    if (id === null) {
      unidentified += 1;
      continue;
    }
    byId.set(id, (byId.get(id) ?? 0) + 1);
    const print = fillFingerprint(row);
    const seen = byFingerprint.get(print);
    if (seen) seen.add(id);
    else byFingerprint.set(print, new Set([id]));
  }

  const repeatedIds = [...byId.entries()].filter(([, n]) => n > 1).map(([id]) => id);
  const total = accountExecutions.length;

  if (repeatedIds.length > 0) {
    const surplus = repeatedIds.reduce((sum, id) => sum + ((byId.get(id) ?? 1) - 1), 0);
    return mismatch(
      name,
      `Account ${external} holds ${surplus} duplicate execution row(s): ${repeatedIds.length} provider fill id(s) appear more than once. Expected one row per fill id; found ${total} rows for ${byId.size} distinct ids. Affected ids: ${nameSome(repeatedIds)}. The unique index behind CONFLICT_KEYS.executions — (user_id, account_id, external_id) — is what prevents this, so it is the thing to verify in the migration.`,
      byId.size,
      total,
    );
  }

  const collided = [...byFingerprint.values()].filter((ids) => ids.size > 1);
  if (collided.length > 0) {
    const ids = collided.flatMap((set) => [...set]);
    return warning(
      name,
      `Account ${external} holds ${collided.length} group(s) of fills that are identical in market, side, size, price and instant but stored under different provider ids: ${nameSome(ids)}. Two genuinely identical fills are possible, so this is not proof of duplication — but an adapter that derives fill ids differently between runs produces exactly this, and its rows cannot be de-duplicated by any conflict key.`,
      byFingerprint.size,
      total,
    );
  }

  if (unidentified > 0) {
    return warning(
      name,
      `Account ${external} holds ${unidentified} execution row(s) with no provider fill id, so they cannot be checked for duplication and no conflict key can protect them. Expected every stored fill to carry an external id.`,
      total,
      total - unidentified,
    );
  }
  return ok(
    name,
    `No duplicated fills: ${total} stored executions, ${byId.size} distinct provider fill ids.`,
    byId.size,
    total,
  );
}

/* ------------------------------------------------------------------ */
/* 3. Missing fills — a filled order with nothing to account for it    */
/* ------------------------------------------------------------------ */

/**
 * Orders we believe filled, whose executions do not add up to the filled quantity.
 *
 * WHY THIS IS WORTH CHECKING SEPARATELY FROM CHECK 1
 * Check 1 asks the provider what happened. This one asks whether our own two tables
 * agree with each other, and it catches the case check 1 cannot: a window in which the
 * order endpoint succeeded and the execution endpoint failed or was truncated. The
 * order row then says `filled_quantity` of 2.5 and there is not a single fill behind
 * it. Every analytic built on executions silently omits that trade while the orders
 * view shows it, and the two screens disagree with no error anywhere.
 *
 * It needs no provider call, which is why it still runs when the provider is refusing
 * requests — but it is meaningless unless the adapter serves both capabilities, so it
 * skips when either is absent. A provider that reports orders but not fills has no
 * inconsistency to find; the rows are missing by design and reporting that as a
 * mismatch would flag every account on that provider, permanently.
 *
 * The comparison is tolerance-based because `filled_quantity` is a provider-reported
 * aggregate and the fills are provider-reported parts, rounded independently at
 * different scales. Requiring the sum to match to the last decimal place flags every
 * partially filled order on any venue that rounds them differently.
 *
 * WHY THE FILLS ARE SUMMED OVER THE ACCOUNT AND THE ORDERS ARE NOT
 * The two sides are scoped differently on purpose. An order is in scope when the window
 * touched it, because that is what bounds the audit. Its fills are summed over every
 * execution stored for the account, because an order and its fills straddle boundaries
 * routinely — placed at 23:58, filled at 00:01 — and summing only the windowed fills
 * makes them vanish while the order stays, which reports a perfectly synced account as
 * missing its fills. That was a manufactured mismatch on the most ordinary data there
 * is, and it cost nothing to remove: the rows were already fetched.
 */
function checkMissingFills(
  audit: Audit,
  windowedOrders: Row[],
  accountExecutions: Row[],
): ReconciliationCheck {
  const name = CHECK_NAMES.missingFills;
  const external = audit.input.account.externalId;
  const { adapter } = audit.input;

  if (!canServe(adapter, "orders")) {
    return skipped(name, "orders", "this provider does not expose order history");
  }
  if (!canServe(adapter, "executions")) {
    return skipped(name, "executions", "this provider does not expose individual fills");
  }

  /** Filled quantity per order id, summed from every execution we hold for the account. */
  const filledByOrder = new Map<string, number>();
  for (const row of accountExecutions) {
    const orderId = text(row[EXEC_COLS.orderExternalId]);
    if (orderId === null) continue;
    const quantity = toDecimal(row[EXEC_COLS.quantity]) ?? 0;
    filledByOrder.set(orderId, (filledByOrder.get(orderId) ?? 0) + quantity);
  }

  const unaccounted: string[] = [];
  const shortfall: string[] = [];
  let examined = 0;

  for (const order of windowedOrders) {
    const id = text(order[ORDER_COLS.externalId]);
    if (id === null) continue;
    const believedFilled = toDecimal(order[ORDER_COLS.filledQuantity]) ?? 0;
    if (believedFilled <= audit.tolerances.quantity) continue;
    examined += 1;
    const accounted = filledByOrder.get(id);
    if (accounted === undefined) {
      unaccounted.push(id);
      continue;
    }
    const agrees = withinTolerance(
      believedFilled,
      accounted,
      audit.tolerances.quantity,
      audit.tolerances.relative,
    );
    if (!agrees && accounted < believedFilled) shortfall.push(id);
  }

  if (unaccounted.length > 0 || shortfall.length > 0) {
    const parts: string[] = [];
    if (unaccounted.length > 0) {
      parts.push(
        `${unaccounted.length} order(s) report a filled quantity with no execution rows at all (${nameSome(unaccounted)})`,
      );
    }
    if (shortfall.length > 0) {
      parts.push(
        `${shortfall.length} order(s) have executions that add up to less than the quantity the provider says filled (${nameSome(shortfall)})`,
      );
    }
    return mismatch(
      name,
      `Account ${external}: ${parts.join("; ")}. Expected the stored fills to account for every filled order in this window; ${examined - unaccounted.length - shortfall.length} of ${examined} do. The fills for these orders were never written, so anything derived from executions is understating this account.`,
      examined,
      examined - unaccounted.length - shortfall.length,
    );
  }
  return ok(
    name,
    examined === 0
      ? `No orders filled for account ${external} in this window, so there are no fills to account for.`
      : `All ${examined} filled order(s) for account ${external} are fully accounted for by stored executions.`,
    examined,
    examined,
  );
}

/* ------------------------------------------------------------------ */
/* 4. Position state — what we think is open, against what is open     */
/* ------------------------------------------------------------------ */

/**
 * Stored positions against the provider's, keyed on market and side.
 *
 * WHY THE KEY IS (SYMBOL, SIDE) AND WHAT THAT MEANS FOR A WRONG SIDE
 * It is the key `CONFLICT_KEYS.positions` uses, and for the reason given there: a
 * position is current state rather than history, most providers give an open position
 * no durable id, and a hedge-mode futures account can hold a long and a short on the
 * same market at once. A consequence worth stating, because it is not obvious from the
 * output: a position stored with the *wrong side* appears here as one position missing
 * and one that should not exist, rather than as a single "side is wrong" line. The
 * finding names both, which is what an operator needs either way.
 *
 * A position we hold that the provider does not is reported as loudly as the reverse.
 * It is the more dangerous direction: a closed position we still show tells the trader
 * they have exposure they do not have, and someone acting on that number hedges
 * against nothing.
 */
async function checkPositionState(audit: Audit): Promise<ReconciliationCheck> {
  const name = CHECK_NAMES.positionState;
  const external = audit.input.account.externalId;
  const { adapter, account, repo } = audit.input;
  const fetchPositions = adapter.fetchPositions;

  if (!canServe(adapter, "positions") || typeof fetchPositions !== "function") {
    return skipped(name, "positions", "this provider has no position endpoint");
  }

  let live: Position[];
  try {
    await audit.input.limiter.acquire();
    live = await fetchPositions.call(adapter, account);
  } catch (thrown) {
    return warning(
      name,
      `Could not compare positions for account ${external}: ${describeFailure(thrown)}`,
    );
  }

  const key = (symbol: string, side: string): string => `${symbol}|${side}`;
  const stored = new Map<string, Row>();
  for (const row of await repo.select(TABLES.positions, audit.scope)) {
    const symbol = text(row[POSITION_COLS.providerSymbol]);
    const side = text(row[POSITION_COLS.side]);
    if (symbol === null || side === null) continue;
    stored.set(key(symbol, side), row);
  }

  const absent: string[] = [];
  const drifted: string[] = [];
  const matched = new Set<string>();

  for (const position of live) {
    const identity = key(position.providerSymbol, position.side);
    const row = stored.get(identity);
    if (row === undefined) {
      absent.push(identity);
      continue;
    }
    matched.add(identity);
    const storedQuantity = toDecimal(row[POSITION_COLS.quantity]) ?? 0;
    const sizeAgrees = withinTolerance(
      position.quantity,
      storedQuantity,
      audit.tolerances.quantity,
      audit.tolerances.relative,
    );
    if (!sizeAgrees) {
      drifted.push(`${identity} size ${position.quantity} vs stored ${storedQuantity}`);
      continue;
    }
    // Entry price is compared relatively, not absolutely: it is a weighted average the
    // provider recomputes as the position is added to, and an absolute bound that suits
    // a 60,000 BTC price is meaningless on a 0.4 forex quote. It is only compared where
    // both sides report one — a null entry is "not reported", not zero.
    const liveEntry = position.entryPrice;
    const storedEntry = toDecimal(row[POSITION_COLS.entryPrice]);
    if (liveEntry !== null && storedEntry !== null) {
      const entryAgrees = withinTolerance(liveEntry, storedEntry, 0, audit.tolerances.price);
      if (!entryAgrees) {
        drifted.push(`${identity} entry ${liveEntry} vs stored ${storedEntry}`);
      }
    }
  }

  const stale = [...stored.keys()].filter((identity) => !matched.has(identity));
  const problems = absent.length + drifted.length + stale.length;

  if (problems > 0) {
    const parts: string[] = [];
    if (absent.length > 0)
      parts.push(`${absent.length} open at the provider but not stored (${nameSome(absent)})`);
    if (stale.length > 0)
      parts.push(`${stale.length} stored but not open at the provider (${nameSome(stale)})`);
    if (drifted.length > 0)
      parts.push(`${drifted.length} disagreeing on size or entry (${nameSome(drifted)})`);
    return mismatch(
      name,
      `Account ${external} position state disagrees with the provider: ${parts.join("; ")}. Expected ${live.length} open position(s) matching ours; ${matched.size - drifted.length} agree. Positions are a snapshot and are overwritten on every sync, so a resync corrects this — but a stored position the provider does not hold means the account is being shown exposure it does not have.`,
      live.length,
      matched.size - drifted.length,
    );
  }
  return ok(
    name,
    live.length === 0
      ? `Account ${external} has no open positions at the provider, and none stored.`
      : `All ${live.length} open position(s) for account ${external} match on market, side, size and entry.`,
    live.length,
    matched.size,
  );
}

/* ------------------------------------------------------------------ */
/* 5. Balance discrepancies — per asset, within a tolerance            */
/* ------------------------------------------------------------------ */

/**
 * Stored balances against the provider's, one finding per asset that disagrees.
 *
 * WHY THIS RETURNS SEVERAL CHECKS RATHER THAN ONE
 * `ReconciliationCheck` carries an optional `asset` precisely so a balance finding can
 * name the asset it is about, and that field is the difference between a report an
 * operator can act on and one they cannot. "Balances do not match" sends someone to
 * compare thirty assets by hand; "USDT: provider 12,004.51, stored 11,998.02" is the
 * answer. So a mismatching asset gets its own check with its own expected and actual,
 * and one summary line above them says how many were compared.
 *
 * WHY `total` IS THE FIELD COMPARED
 * `core/types.ts` is explicit that `total` is read from the provider rather than
 * computed as `free + locked`, because on several venues it is not that sum —
 * unrealised futures profit, cross-margin collateral and pending withdrawals land in a
 * wallet total without appearing in either component. Comparing a computed sum would
 * disagree with the figure on the exchange's own screen, and the exchange would be
 * right.
 *
 * An asset held at the provider but absent locally is reported; an asset stored as a
 * genuine zero that the provider has stopped listing is not, because exchanges drop
 * empty wallets from the response and flagging that would put a permanent finding on
 * every account that ever held a dust balance.
 */
async function checkBalances(audit: Audit): Promise<ReconciliationCheck[]> {
  const name = CHECK_NAMES.balances;
  const external = audit.input.account.externalId;
  const { adapter, account, repo } = audit.input;
  const fetchBalances = adapter.fetchBalances;

  if (!canServe(adapter, "balances") || typeof fetchBalances !== "function") {
    return [skipped(name, "balances", "this provider does not report per-asset balances")];
  }

  let live: Balance[];
  try {
    await audit.input.limiter.acquire();
    live = await fetchBalances.call(adapter, account);
  } catch (thrown) {
    return [
      warning(
        name,
        `Could not compare balances for account ${external}: ${describeFailure(thrown)}`,
      ),
    ];
  }

  const stored = new Map<string, number | null>();
  for (const row of await repo.select(TABLES.balances, audit.scope)) {
    const asset = text(row[BALANCE_COLS.asset]);
    if (asset === null) continue;
    stored.set(asset.toUpperCase(), toDecimal(row[BALANCE_COLS.total]));
  }

  const findings: ReconciliationCheck[] = [];
  let agreed = 0;

  for (const balance of live) {
    const asset = balance.asset.toUpperCase();
    const ours = stored.get(asset);
    if (ours === undefined || ours === null) {
      // Absent locally. Not a finding when the provider's own figure is dust or zero:
      // an exchange listing a 0.00000001 residue we never wrote is noise, and a report
      // full of noise is a report nobody opens.
      if (withinTolerance(balance.total, 0, audit.tolerances.balance, audit.tolerances.relative)) {
        agreed += 1;
        continue;
      }
      findings.push({
        name,
        status: "mismatch",
        detail: `Account ${external} holds no stored balance for ${asset}, but the provider reports ${balance.total}. Expected a stored row for every asset the provider reports with a non-zero total.`,
        expected: balance.total,
        actual: null,
        asset,
      });
      continue;
    }
    if (withinTolerance(balance.total, ours, audit.tolerances.balance, audit.tolerances.relative)) {
      agreed += 1;
      continue;
    }
    findings.push({
      name,
      status: "mismatch",
      detail: `Account ${external} balance for ${asset} disagrees with the provider beyond the ${audit.tolerances.balance} tolerance: provider reports ${balance.total}, we hold ${ours}, a difference of ${Math.abs(balance.total - ours)}. A balance that does not reconcile usually means a transaction — a funding payment, a fee, a transfer — was never synced.`,
      expected: balance.total,
      actual: ours,
      asset,
    });
  }

  /**
   * Assets we hold that the provider no longer lists at all.
   *
   * The loop above only walks the provider's response, so without this pass a stored
   * balance the exchange has stopped reporting is never compared against anything and
   * never reported — we go on showing a trader money the exchange does not say they
   * have. That is the mirror of the stale-position case in check 4 and dangerous for the
   * same reason, and it was the direction this check was silent in.
   *
   * The zero tolerance is what keeps it quiet: the reason exchanges drop an asset from
   * the response is that the wallet is empty, so a stored figure that is zero — or dust
   * within the balance tolerance of zero — is exactly the expected case and is not a
   * finding. Anything above that bound is a real disagreement about real money.
   *
   * `expected` is null rather than 0, because the provider did not report zero, it
   * reported nothing, and those are different claims. The `expected`-is-the-provider
   * convention holds.
   */
  const listed = new Set(live.map((balance) => balance.asset.toUpperCase()));
  for (const [asset, total] of stored) {
    if (listed.has(asset)) continue;
    // Both of these count towards `agreed`, so that the summary's `expected` and `actual`
    // stay equal on a clean run. A green check whose two figures disagree is a card that
    // invites the reader to go looking for a discrepancy that was never found.
    if (total === null) {
      agreed += 1;
      continue;
    }
    if (withinTolerance(total, 0, audit.tolerances.balance, audit.tolerances.relative)) {
      agreed += 1;
      continue;
    }
    findings.push({
      name,
      status: "mismatch",
      detail: `Account ${external} holds a stored balance of ${total} ${asset}, but the provider does not report ${asset} at all. Expected the provider to list every asset we hold with a non-zero total. An exchange drops an asset from the response when the wallet is empty, so either the balance was spent and the sync that would have zeroed it never landed, or the asset moved to a wallet type this connection cannot see — in both cases the figure shown is not the trader's.`,
      expected: null,
      actual: total,
      asset,
    });
  }

  /** Every asset either side named, which is what the summary counted over. */
  const compared = new Set([...listed, ...stored.keys()]).size;

  const summary =
    findings.length === 0
      ? ok(
          name,
          `All ${compared} asset balance(s) for account ${external} match the provider within tolerance.`,
          compared,
          agreed,
        )
      : mismatch(
          name,
          `${findings.length} of ${compared} asset balance(s) for account ${external} disagree with the provider. Each is listed separately below with its own figures.`,
          compared,
          agreed,
        );
  return [summary, ...findings];
}

/* ------------------------------------------------------------------ */
/* 6. Partially completed synchronisation                              */
/* ------------------------------------------------------------------ */

/**
 * The capabilities that leave a cursor behind, and are therefore the ones whose
 * progress can be audited.
 *
 * Only the paged historical reads are here. Positions and balances are snapshots — they
 * are overwritten wholesale on every sync and have no notion of partial progress, so a
 * missing cursor for them means nothing and asserting on one would produce a permanent
 * finding on every account. The four transaction capabilities are listed separately
 * because `CAPABILITY_METHOD` maps all of them onto `fetchTransactions` and an adapter
 * that reads only deposits declares only `deposits` — so each is checked on its own,
 * and one being absent says nothing about the others.
 */
const CURSORED_CAPABILITIES: readonly Capability[] = [
  "orders",
  "executions",
  "transactions",
  "deposits",
  "withdrawals",
  "fundingPayments",
];

/** Job statuses, taken from the frozen union rather than spelled as bare literals. */
const RUNNING: JobStatus = "running";
const QUEUED: JobStatus = "queued";
const FAILED: JobStatus = "failed";

/**
 * What the job queue says about this account's recent sync attempts.
 *
 * The queue is the other half of the evidence for check 6, and it is what separates the
 * two readings of an unfinished backfill. A cursor with no `completed_at` and a job
 * still holding a live lease is a sync in progress, which is not a problem and must not
 * be reported as one. The same cursor with no job behind it is a sync that stopped, and
 * nothing will ever resume it unless someone is told.
 *
 * An expired lease counts as abandoned rather than running. `sync/jobs.ts` leases work
 * for `LEASE_MS` precisely because an Edge Function killed by its wall-clock limit never
 * gets to write a status; a `running` row whose lease has lapsed is that corpse, not a
 * worker.
 *
 * WHY `failed` IS NOT ABANDONED, WHICH IS THE WHOLE POINT OF THE ATTEMPTS TEST
 * A retryable failure and a dead letter are the same status distinguished only by the
 * other columns — `sync/jobs.ts` says so where it writes them. A retry leaves `attempts`
 * below the cap, pushes `locked_until` out by the backoff delay and leaves `finished_at`
 * NULL; a dead letter raises `attempts` to the cap and sets `finished_at`.
 *
 * So the obvious predicate is wrong in both directions at once. "Started and never
 * recorded an end" matches every job sitting in its backoff window — which is what a
 * Binance 503 thirty seconds ago looks like, the most ordinary state in the queue — and
 * turns the healthy retry ladder into a red report claiming a job died mid-window. And it
 * misses the dead letter, which *did* record an end and is the one state `claimJobs` will
 * never reclaim: the only job row that genuinely means this window stopped and nothing
 * will resume it. The cap is read from `JOB_BACKOFF` rather than restated, so the
 * reconciler follows the queue if the ladder is ever retuned.
 */
interface JobEvidence {
  /** A job is holding or scheduled to hold this account, so progress is still coming. */
  inFlight: boolean;
  /** Jobs that stopped mid-window and will not resume without someone intervening. */
  abandoned: string[];
}

async function readJobEvidence(audit: Audit, nowMs: number): Promise<JobEvidence> {
  const rows = await audit.input.repo.select(TABLES.jobs, {
    [JOB_COLUMNS.userId]: audit.input.repo.owner,
    [JOB_COLUMNS.accountId]: audit.input.accountId,
  });
  const evidence: JobEvidence = { inFlight: false, abandoned: [] };
  for (const row of rows) {
    const status = text(row[JOB_COLUMNS.status]);
    const id = text(row[JOB_COLUMNS.id]) ?? "(unidentified job)";
    const startedAt = instantMs(row[JOB_COLUMNS.startedAt]);
    const finishedAt = instantMs(row[JOB_COLUMNS.finishedAt]);
    const lockedUntil = instantMs(row[JOB_COLUMNS.lockedUntil]);
    const leaseLive = lockedUntil !== null && lockedUntil > nowMs;
    const attempts = toDecimal(row[JOB_COLUMNS.attempts]) ?? 0;

    // The dead letter is tested first, because it is the one shape whose `attempts` matter
    // and the one the clauses below would otherwise wave through as in flight.
    if (status === FAILED && attempts >= JOB_BACKOFF.maxAttempts) {
      evidence.abandoned.push(id);
      continue;
    }
    // Three healthy shapes: a queued job (fresh, or scheduled to start later), a running
    // job whose lease is still live, and a `failed` job with retries left — the ladder owns
    // that one whether its delay has elapsed yet or not, and an audit landing in the gap
    // before the next tick claims it must not call it lost.
    if (status === QUEUED || status === FAILED || (status === RUNNING && leaseLive)) {
      evidence.inFlight = true;
      continue;
    }
    if (startedAt !== null && finishedAt === null) evidence.abandoned.push(id);
  }
  return evidence;
}

/**
 * Whether synchronisation actually finished, or only claims to have.
 *
 * Three distinct kinds of evidence, all of them from `sync/cursor.ts`'s own
 * vocabulary rather than reimplemented here:
 *
 *  - A capability in scope with no cursor row at all has never been synced. That is a
 *    warning and not a mismatch: a connection whose first sync is queued is in exactly
 *    this state and nothing is wrong with it.
 *
 *  - A cursor with a null `completed_at` is a backfill that has not reached its horizon.
 *    `CURSOR_COLUMNS` exists to make this detectable — without it a half-finished
 *    backfill reports itself complete and the missing history is never fetched. In
 *    flight it is a warning; with no job behind it, it is a mismatch, because nothing
 *    will resume it.
 *
 *  - A cursor whose window covers the audited period while `rows_written` is zero, when
 *    the provider does have rows in that period, is the worst case in the file: progress
 *    recorded for a window whose rows never landed. Every future window is measured from
 *    that cursor, so no later run will ever look there again. This is the failure the
 *    write-then-commit ordering in `cursor.ts` exists to prevent, and finding one means
 *    the ordering was broken somewhere.
 */
async function checkPartialSync(
  audit: Audit,
  fills: ProviderFills,
  nowMs: number,
): Promise<ReconciliationCheck> {
  const name = CHECK_NAMES.partialSync;
  const external = audit.input.account.externalId;
  const inScope = CURSORED_CAPABILITIES.filter((capability) =>
    canServe(audit.input.adapter, capability),
  );

  if (inScope.length === 0) {
    return skipped(
      name,
      "historicalBackfill",
      "this provider serves no paged history, so there is no sync progress to audit",
    );
  }

  const cursors = await readCursors(audit.input.repo, audit.input.accountId);
  const evidence = await readJobEvidence(audit, nowMs);

  const never: string[] = [];
  const unfinished: string[] = [];
  const overreaching: string[] = [];
  let complete = 0;

  for (const capability of inScope) {
    const state: CursorState | undefined = cursors.get(capability);
    if (state === undefined) {
      never.push(capability);
      continue;
    }
    if (state.completedAt === null) {
      unfinished.push(capability);
    } else {
      complete += 1;
    }
    // Progress claimed over ground whose rows are absent. Only assertable where the
    // provider told us what the window really held, which is why this leans on the
    // same read check 1 used rather than issuing another.
    //
    // THE LIMIT OF THIS TEST, STATED RATHER THAN LEFT TO BE DISCOVERED
    // It runs for `executions` only, and that is a bound rather than an oversight. The
    // claim being made is "the cursor moved past rows that were never written", and it
    // needs independent evidence that the window *had* rows. This audit buys that
    // evidence exactly once, for fills, and shares it with check 1. An `orders` cursor
    // in the identical state is indistinguishable, from anything this function holds,
    // from an account that placed no orders that week — and the same goes for the four
    // transaction capabilities. Widening it would cost either five more paginated
    // provider walks per audit, against the rate-limit discipline the rest of this file
    // is built on, or an inference from fills to orders that is simply wrong on any
    // venue whose order history is keyed on placement rather than update, which would
    // manufacture a false positive on the most severe finding in the report. A false
    // "your rows never landed" is worse than a narrower true one.
    //
    // What check 6 still catches for every capability in `inScope`: the cursor that was
    // never written, the backfill short of its horizon, and the job that stopped and
    // will not resume. Only the rows-never-landed test is executions-only, and
    // `tests/reconcile/reconcile.test.ts` asserts that bound so it cannot drift silently.
    const claimedTo = instantMs(state.windowTo);
    const coversWindow = claimedTo !== null && claimedTo >= audit.windowToMs;
    const providerHadRows = fills.state === "read" && fills.items.length > 0;
    if (coversWindow && state.rows === 0 && providerHadRows && capability === "executions") {
      overreaching.push(
        `${capability} (cursor reached ${state.windowTo ?? "?"} with 0 rows written, provider has ${fills.items.length})`,
      );
    }
  }

  const parts: string[] = [];
  if (overreaching.length > 0)
    parts.push(
      `progress recorded past a window whose rows never landed: ${nameSome(overreaching)}`,
    );
  if (evidence.abandoned.length > 0)
    parts.push(
      `${evidence.abandoned.length} sync job(s) stopped mid-window and will not resume on their own: ${nameSome(evidence.abandoned)}`,
    );
  if (unfinished.length > 0)
    parts.push(`backfill not yet at its horizon for ${nameSome(unfinished)}`);
  if (never.length > 0) parts.push(`never synced: ${nameSome(never)}`);

  if (parts.length === 0) {
    return ok(
      name,
      `All ${inScope.length} synchronised capability(ies) for account ${external} have been backfilled to their horizon, and no sync job ended mid-window.`,
      inScope.length,
      complete,
    );
  }

  const detail = `Account ${external} synchronisation is incomplete: ${parts.join("; ")}. Expected all ${inScope.length} capability(ies) backfilled to the horizon; ${complete} are.`;
  const settled = overreaching.length > 0 || evidence.abandoned.length > 0;
  if (settled) return mismatch(name, detail, inScope.length, complete);
  // Nothing has been lost yet: a backfill still walking, or a first sync not yet run.
  // Only when there is no job behind it does an unfinished backfill become a mismatch,
  // because then nothing is going to finish it.
  const stalled = unfinished.length > 0 && !evidence.inFlight;
  return stalled
    ? mismatch(
        name,
        `${detail} No sync job is holding this account, so nothing is going to resume it.`,
        inScope.length,
        complete,
      )
    : warning(name, detail, inScope.length, complete);
}

/* ------------------------------------------------------------------ */
/* The report                                                          */
/* ------------------------------------------------------------------ */

/**
 * One sentence over the top of the checks, for the card that shows the report.
 *
 * It counts skips out loud. A report of six checks where four were skipped is not a
 * healthy account, and a summary reading "all checks passed" over it would be the most
 * misleading string in the product: the trader would take it as verification of data
 * that was never looked at.
 */
export function summarise(checks: readonly ReconciliationCheck[]): string {
  const count = (status: ReconciliationCheck["status"]): number =>
    checks.filter((check) => check.status === status).length;
  const mismatches = count("mismatch");
  const warnings = count("warning");
  const skips = count("skipped");
  const passes = count("ok");

  const tail =
    skips > 0
      ? ` ${skips} check(s) could not run because the provider does not expose the data.`
      : "";
  if (mismatches > 0) {
    return `${mismatches} discrepancy(ies) found between stored data and the provider${warnings > 0 ? `, plus ${warnings} thing(s) worth a look` : ""}. Nothing has been changed — re-syncing this window is the usual fix.${tail}`;
  }
  if (warnings > 0) {
    return `No discrepancies, but ${warnings} check(s) came back inconclusive or worth a look.${tail}`;
  }
  return `Stored data matches the provider on all ${passes} check(s) that could be made.${tail}`;
}

/**
 * Audit one account and report. Reads only; changes nothing.
 *
 * WHY THE ADAPTER'S OWN `reconcile()` IS ADDED TO THESE AND DOES NOT REPLACE THEM
 * `ProviderAdapter.reconcile` is optional, and an adapter that has a genuine statement
 * of record to compare against — a broker that will serve an account statement, say —
 * can say things the six generic checks cannot. Its checks are therefore appended.
 * They are not allowed to *replace* the six, because then the guarantee this file
 * offers would vary by provider: the one place where provider differences must not
 * reach is the audit that judges all providers by the same standard.
 *
 * WHY THE CHECKS DO NOT SHARE A TRY BLOCK
 * Each check absorbs its own provider failure into a `warning`. A positions endpoint
 * that is rate-limited must not cost the balance comparison, because the six checks are
 * independent questions and answering five of them is five-sixths of the value. The only
 * failures that escape are ones that mean the audit could not start at all.
 */
export async function reconcileAccount(input: ReconcileInput): Promise<ReconciliationReport> {
  if (input.accountId === "" || input.account.externalId === "") {
    throw badRequest(
      "Reconciliation needs both our account id and the provider's id for it, and one of them was empty.",
    );
  }

  const log = input.log ?? silentLogger;
  const windowFromMs = Date.parse(input.window.from);
  const windowToMs = Date.parse(input.window.to);
  const audit: Audit = {
    input,
    log,
    tolerances: { ...DEFAULT_TOLERANCES, ...input.tolerances },
    scope: {
      [SCOPE.userId]: input.repo.owner,
      [SCOPE.accountId]: input.accountId,
    },
    // An unreadable window bound becomes the widest possible one rather than NaN, which
    // would silently exclude every row from every comparison and report a clean account.
    windowFromMs: Number.isFinite(windowFromMs) ? windowFromMs : Number.NEGATIVE_INFINITY,
    windowToMs: Number.isFinite(windowToMs) ? windowToMs : Number.POSITIVE_INFINITY,
  };

  log.info("reconcile.start", logContext(audit));

  // The provider fills are read once and used by two checks. Asking twice would double
  // the rate-limit cost of an audit for no extra information.
  const fills = await readProviderFills(audit);
  // Each table is read once and narrowed in memory, because the three checks below want
  // three different scopes of the same rows and a second `select` would buy none of them
  // anything. `accountExecutions` is every fill we hold; `windowExecutions` is the part
  // the audited period covers; `windowOrders` is every order the period touched, by
  // placement *or* by update — see `inWindow` for why one column is not enough.
  const accountExecutions = await storedForAccount(audit, TABLES.executions);
  const windowExecutions = inWindow(audit, accountExecutions, [EXEC_COLS.executedAt]);
  const windowOrders = inWindow(audit, await storedForAccount(audit, TABLES.orders), [
    ORDER_COLS.placedAt,
    ORDER_COLS.updatedAt,
  ]);

  const checks: ReconciliationCheck[] = [
    checkMissingTrades(audit, fills, windowExecutions),
    checkDuplicateTrades(audit, accountExecutions),
    checkMissingFills(audit, windowOrders, accountExecutions),
    await checkPositionState(audit),
    ...(await checkBalances(audit)),
    await checkPartialSync(audit, fills, input.clock.now()),
  ];

  // Anything the adapter itself can say, on top of the six. Wrapped, because an
  // adapter-specific audit failing is not a reason to lose the six generic ones.
  const adapterReconcile = input.adapter.reconcile;
  if (typeof adapterReconcile === "function") {
    try {
      await input.limiter.acquire();
      const extra = await adapterReconcile.call(input.adapter, input.account, input.window);
      checks.push(...extra.checks);
    } catch (thrown) {
      checks.push(
        warning(
          "provider-reconciliation",
          `This provider's own reconciliation could not be completed for account ${input.account.externalId}: ${describeFailure(thrown)}. The six generic checks above were unaffected.`,
        ),
      );
    }
  }

  // `ok` is false only for a mismatch. `core/types.ts` is explicit that warnings do not
  // fail a report, and that is the right line: a truncated walk or a rate-limited
  // endpoint is a reason to look again, not a reason to tell a trader their history is
  // wrong. A skip does not fail a report either — it is counted in the summary instead.
  const report: ReconciliationReport = {
    accountExternalId: input.account.externalId,
    generatedAt: input.clock.iso(),
    window: input.window,
    checks,
    ok: !checks.some((check) => check.status === "mismatch"),
    summary: summarise(checks),
  };

  log.info("reconcile.done", {
    ...logContext(audit),
    ok: report.ok,
    mismatches: checks.filter((check) => check.status === "mismatch").map((check) => check.name),
    skipped: checks.filter((check) => check.status === "skipped").map((check) => check.name),
  });
  return report;
}
