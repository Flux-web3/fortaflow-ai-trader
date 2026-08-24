/**
 * Every OKX V5 path this adapter touches, its documented rate limit, and the base
 * URL to send it to. Nothing here is a guess.
 *
 * HOW THIS TABLE WAS BUILT
 * Each path was confirmed two ways before it was written down: read off the V5
 * documentation for its parameters and response fields, and probed live to confirm
 * the path itself exists. The probe is the part worth explaining, because it is
 * cheap and conclusive. An unauthenticated GET to a real private endpoint answers
 * `{"msg":"Request header OK-ACCESS-KEY can not be empty.","code":"50103"}` — the
 * router reached the handler and the handler rejected us. A path that does not exist
 * answers `{"code":404,...,"msg":"Not Found"}` from the router instead. So a `50103`
 * proves existence without holding a credential, which is exactly the guarantee
 * needed here: fabricating a plausible-looking path is the failure mode that
 * silently writes nothing into a trader's history and reports success.
 *
 * WHY THE COSTS ARE RELATIVE AND NOT ABSOLUTE
 * OKX meters per endpoint, not per account-wide budget: `orders-pending` allows 60
 * requests per 2 seconds while `bills-archive` allows 5. `LimiterLike` is one budget
 * with a weight, so a single absolute number cannot describe both. Instead the
 * descriptor declares the budget of the *tightest* endpoint a backfill actually
 * leans on (10 per 2s — balance, positions and `fills-history` all sit there) and
 * every endpoint is priced relative to it: `cost = ceil(10 / itsOwn2sLimit)`. A
 * 5-per-2s endpoint costs 2, a 60-per-2s endpoint costs 1. The result is
 * conservative on the generous endpoints and exactly right on the tight ones, which
 * is the correct direction to be wrong in — OKX answers a breach with `50011` and
 * the alternative is a backfill that trips it repeatedly.
 *
 * There is deliberately no adaptive correction from a response header, because OKX
 * publishes none. The documentation states the limit per endpoint and says a breach
 * returns `50011`; there is no `X-RateLimit-Remaining` and no `Retry-After` anywhere
 * in the V5 REST docs. `usageHeader` on the descriptor is therefore `null` as a
 * confirmed fact rather than as an omission, and `penalise()` is driven by the error
 * code instead — see `errors.ts` in this directory.
 */

/** Requests per 2 seconds that the descriptor's budget is expressed in. */
export const LIMITER_WINDOW_MS = 2_000;
export const LIMITER_BUDGET_PER_WINDOW = 10;

/** `ceil(budget / the endpoint's own per-2s allowance)`, floored at 1. */
const cost = (per2s: number): number =>
  Math.max(1, Math.ceil(LIMITER_BUDGET_PER_WINDOW / per2s));

/** One confirmed endpoint: its path, its limiter cost, and whether it needs signing. */
export interface OkxEndpoint {
  readonly path: string;
  readonly cost: number;
  /** False for the two `/public/` reads, which take no credential at all. */
  readonly signed: boolean;
}

const endpoint = (path: string, per2s: number, signed = true): OkxEndpoint => ({
  path,
  cost: cost(per2s),
  signed,
});

/**
 * The read set. Every entry is a GET; there is not a single mutating verb in this
 * file and there must never be one.
 *
 * That is a hard rule rather than a preference: `providers/` is audited for mutating
 * verbs and an architecture test enforces it. OKX's own API keys carry a permission
 * level — Read, Trade or Withdraw — and this adapter needs **Read only**. Nothing
 * here places, amends or cancels an order, nothing transfers, and no withdrawal
 * endpoint appears even though `/api/v5/asset/withdrawal-history` reads like one: it
 * is the *history* of withdrawals already made, which a ledger has to include or the
 * balance will not reconcile. The endpoint that actually moves money
 * (`/asset/withdrawal`) is a POST and is absent.
 */
export const ENDPOINTS = {
  /** Public. Unsigned, IP-metered, and how clock skew is measured. */
  serverTime: endpoint("/api/v5/public/time", 10, false),
  /** Public instrument list. Needs `instType`; metered per IP + instrument type. */
  publicInstruments: endpoint("/api/v5/public/instruments", 20, false),

  /** `uid`, `acctLv`, `posMode`, `perm` — the account header and its permissions. */
  accountConfig: endpoint("/api/v5/account/config", 5),
  /** Trading-account balances: top-level equity plus a `details[]` per currency. */
  balance: endpoint("/api/v5/account/balance", 10),
  /** Open positions. `pos` is signed in net mode — see `mappers.ts`. */
  positions: endpoint("/api/v5/account/positions", 10),

  /** Live unfilled orders. */
  openOrders: endpoint("/api/v5/trade/orders-pending", 60),
  /** Order history beyond the last 7 days. Paginated on `ordId` via `after`. */
  ordersHistory: endpoint("/api/v5/trade/orders-history-archive", 20),
  /** Fills for the last 3 months. Paginated on `billId` via `after`. */
  fillsHistory: endpoint("/api/v5/trade/fills-history", 10),

  /** Trading-account ledger. Funding payments live here as `subType` 173/174. */
  billsArchive: endpoint("/api/v5/account/bills-archive", 5),
  /** Funding-account deposits. `after`/`before` are timestamps here, not ids. */
  depositHistory: endpoint("/api/v5/asset/deposit-history", 12),
  withdrawalHistory: endpoint("/api/v5/asset/withdrawal-history", 12),
} as const;

/**
 * The host.
 *
 * `https://www.okx.com` rather than the `https://openapi.okx.com` the docs also
 * list, because the former is what answered a live probe on every path in the table
 * above and the latter is documented as unreachable from several regions. Both are
 * described as valid; only one was verified from here, and verified beats documented.
 *
 * DEMO TRADING IS THE SAME HOST. It is selected by the `x-simulated-trading: 1`
 * header, which is why there is no `demo` entry here and why `sign.ts` carries the
 * flag instead. This is the OKX trait most likely to be assumed away — every other
 * exchange in this codebase has a separate testnet domain — and inventing a
 * `testnet.okx.com` would fail in a way that reads as a rejected credential.
 *
 * `sandbox` is not offered. `Environment` has three members because MetaTrader needs
 * a third; OKX has exactly two, so `verify()` refuses `sandbox` rather than quietly
 * treating it as live and sending a credential somewhere the trader did not choose.
 */
export const OKX_BASE_URL = "https://www.okx.com";

/**
 * Documented maximum rows per page: 100 on every paginated endpoint in the table.
 *
 * Clamped to rather than passed through, per `SyncWindow.pageLimit`'s contract that
 * the hint is a hint. OKX silently returns its own default when asked for more,
 * which would make a `pageLimit` of 500 look like a short page — and a short page is
 * how the paging loop decides it has reached the end.
 */
export const MAX_PAGE_LIMIT = 100;

/**
 * How far back the archive endpoints reach, and why the horizon is 90 days.
 *
 * `fills-history` is documented as the last 3 months, and it is the binding
 * constraint: `orders-history-archive` reaches further back but an order without its
 * fills cannot produce a P&L, and `bills-archive` is bounded similarly. Declaring 90
 * rather than the most generous number any one endpoint offers is what stops the
 * engine from scheduling a backfill it can only half-satisfy and then reporting a
 * complete history with a hole in the middle of it.
 */
export const HISTORY_HORIZON_DAYS = 90;
