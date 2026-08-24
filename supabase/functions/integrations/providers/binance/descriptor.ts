/**
 * Binance, as the registry and the connect form see it.
 *
 * WHICH BINANCE THIS IS
 * Binance Global: spot and the wallet on `api.binance.com`, USD-M futures on
 * `fapi.binance.com`, COIN-M futures on `dapi.binance.com`. It is *not* Binance.US
 * (`api.binance.us`, a separate company with a separate key namespace and no futures)
 * and it is not Binance's options or Portfolio Margin surfaces, neither of which this
 * adapter reads. One API key sees all three surfaces, so a Binance connection is one
 * credential and up to three accounts — see `listAccounts()` in `adapter.ts`.
 *
 * EVERY FIELD BELOW IS A CLAIM `providers/index.ts` CHECKS
 * `validateModule()` constructs the adapter at boot and fails the function if a
 * declared capability has no corresponding method. So this file is deliberately
 * narrower than Binance is: there is no `margin` capability because nothing here reads
 * `/sapi/v1/margin/*`, and no `options` because nothing here reads `eapi`.
 *
 * WHY THE REQUIRED SCOPE IS ONLY "Enable Reading"
 * That is the whole of what FortaFlow needs for spot, the wallet and permission
 * introspection. Futures reads additionally need `Enable Futures`, which Binance does
 * *not* offer in a read-only form — the same switch that permits reading `/fapi` also
 * permits placing futures orders. Asking for it here would be asking every trader to
 * carry that risk in order to connect at all, so it is not required: a key with only
 * `Enable Reading` connects, syncs spot, and `verify()` says plainly which accounts it
 * could and could not see. `Enable Withdrawals` is never required, never used, and
 * `verify()` reports a key that carries it so the trader can refuse it.
 */

import type { ProviderDescriptor } from "../../core/capabilities.ts";
import type { AuthField, AuthSpec, RateLimitProfile } from "../../core/capabilities.ts";
import { BINANCE_ID } from "./client.ts";

/** Re-exported from `client.ts` so the descriptor and the error translator cannot disagree. */
export const PROVIDER_ID = BINANCE_ID;

/**
 * The credential field names, exported so `adapter.ts` and the connect form cannot
 * drift apart. `sign.ts` takes the same two values as `apiKey`/`apiSecret`.
 */
export const API_KEY_CREDENTIAL = "apiKey";
export const API_SECRET_CREDENTIAL = "apiSecret";

const AUTH: AuthSpec = {
  // HMAC-SHA256 over the query string, hex, appended as `signature`. Binance also issues
  // Ed25519 keys and they are the better story, but `sign.ts` implements HMAC and the
  // descriptor names what the code does rather than what the venue offers.
  kind: "hmac",
  // Nothing server-held. The trader's own key is the only credential involved.
  serverSecrets: [],
  createKeyUrl: "https://www.binance.com/en/my/settings/api-management",
  // Read-only, in Binance's own wording so it matches the checkbox on the screen the
  // trader is looking at. Deliberately does not include Enable Futures (not read-only,
  // see the header), Enable Spot & Margin Trading, Universal Transfer or Enable
  // Withdrawals — FortaFlow places no orders and moves no funds.
  requiredScopes: ["Enable Reading"],
};

const FIELDS: AuthField[] = [
  {
    name: API_KEY_CREDENTIAL,
    label: "API key",
    type: "text",
    required: true,
    help:
      "The 64-character API Key from Binance's API Management page. Tick Enable Reading " +
      "only — FortaFlow never places an order and never withdraws.",
    placeholder: "64 characters, letters and digits",
  },
  {
    name: API_SECRET_CREDENTIAL,
    label: "Secret key",
    type: "password",
    required: true,
    // The one-time-only warning is here because it is the most common connect failure:
    // Binance shows the secret once, and a trader who navigates away comes back with a
    // key they cannot use and no way to recover it.
    help:
      "The Secret Key shown beside it. Binance displays this once, when the key is " +
      "created — if you have lost it, delete the key and make a new one. Leave the key " +
      "unrestricted by IP: syncs run from Supabase's edge network, whose addresses vary.",
    secret: true,
  },
];

/**
 * Weight per minute, not requests per minute.
 *
 * `style: "weight"` is not a refinement here, it is the only correct shape. Binance
 * prices each endpoint: `/api/v3/time` costs 1, `/api/v3/myTrades` costs 20,
 * `/fapi/v1/income` costs 30, and the unfiltered spot open-order list costs 80. A
 * limiter that counted requests would either crawl at the pace of the heaviest call or
 * spend eighty times the budget it thought it had, and the punishment for the second is
 * an IP ban measured in minutes rather than a rejected request.
 *
 * WHY 2400 AND NOT 6000
 * Binance publishes 6000 REQUEST_WEIGHT per minute per IP on `api.binance.com` and 2400
 * per minute per IP on `fapi`/`dapi` — both readable live from the `rateLimits` array in
 * each surface's `exchangeInfo`. They are three separate budgets on three hosts, and one
 * `LimiterLike` models one budget, so the figure declared has to be the smallest of the
 * three or a futures backfill would spend 2.5x what that host allows. Spot syncs
 * therefore run at 40% of the pace Binance would tolerate, which is the safe direction
 * for the error to point.
 *
 * `defaultCost` is 20 because that is what the common spot reads (`/api/v3/account`,
 * `/api/v3/myTrades`, `/api/v3/allOrders`) cost. Every endpoint the adapter calls prices
 * itself explicitly, so this only ever covers an endpoint added later — and a default
 * that is too high wastes budget while one that is too low earns the ban.
 *
 * `x-mbx-used-weight-1m` is Binance's own running total for the current minute, present
 * on every response from all three hosts. `sync/limiter.ts` believes it over our local
 * count, which is what keeps a second concurrent job on the same IP from being invisible.
 */
const RATE_LIMIT: RateLimitProfile = {
  style: "weight",
  limit: 2400,
  windowMs: 60_000,
  defaultCost: 20,
  usageHeader: "x-mbx-used-weight-1m",
  notes:
    "Binance meters in weight, not requests: 6000 per minute per IP on api.binance.com " +
    "and 2400 per minute per IP on fapi/dapi, both published in each surface's " +
    "exchangeInfo rateLimits array. The smaller figure is declared because one limiter " +
    "covers all three hosts. Endpoint costs used by this adapter: 1 for /time and " +
    "apiRestrictions, 5 for futures balance, positionRisk and userTrades, 20 for " +
    "/api/v3/account, myTrades, allOrders and spot exchangeInfo, 30 for futures income, " +
    "40 for the unfiltered futures open-order list, 80 for the spot one. " +
    "/sapi/v1/capital/withdraw/history is metered on Binance's separate per-UID budget " +
    "rather than this IP weight budget; see the comment on WEIGHT in adapter.ts.",
};

/**
 * Ninety days, and it is the futures income ledger that sets it.
 *
 * `historyHorizonDays` is one number for the whole provider, the UI shows it, and the
 * engine clamps a first sync's window to it — so it has to be the *shortest* thing this
 * descriptor promises, not the longest. The declared capabilities include
 * `fundingPayments` and `transactions`, which are served by `/fapi/v1/income` and
 * `/dapi/v1/income`, and Binance's own note on those endpoints is that income history
 * only covers the last three months. The wallet's deposit and withdrawal history is
 * likewise queried in windows Binance documents as 90 days or less.
 *
 * Spot fills reach further back — `/api/v3/myTrades` publishes no retention cut-off at
 * all — so 90 understates what a spot-only trader can eventually have. Declaring 730 for
 * their benefit would have been the wrong trade: the trader would watch a "complete"
 * first sync finish and then find their funding costs silently truncated at three months,
 * with nothing on the screen admitting it. Under-promising is visible; over-promising is
 * not. The cursor is durable and the `fromId` walk starts at the beginning of each
 * symbol's history, so a spot backfill continues past this horizon over subsequent runs
 * rather than being permanently capped by it.
 */
const HORIZON_DAYS = 90;

export const BINANCE_DESCRIPTOR: ProviderDescriptor = {
  id: PROVIDER_ID,
  name: "Binance",
  kind: "exchange",
  // Each entity capability here is backed by a method on `BinanceAdapter`. Absent on
  // purpose: `margin` and `options` (no /sapi/v1/margin or /eapi reads live here), and
  // `realtime` (no websocket).
  capabilities: [
    "spot",
    "futures",
    "orders",
    "openOrders",
    "executions",
    "positions",
    "balances",
    "transactions",
    "deposits",
    "withdrawals",
    "fundingPayments",
    "instruments",
    "historicalBackfill",
    "incrementalSync",
    "serverTime",
    "permissionIntrospection",
  ],
  auth: AUTH,
  authFields: FIELDS,
  rateLimit: RATE_LIMIT,
  // The `fromId` / `orderId` walk. Binance's time-windowed forms have span caps that
  // differ per endpoint and, more importantly, a fill can be written into a window that
  // has already been read; an ascending-id walk cannot miss it. Orders and executions —
  // the rows the analytics are computed from — page this way. The wallet and income
  // ledgers have no ids to walk and are offset-paged behind the same opaque cursor, which
  // the engine never inspects.
  pagination: "idAfter",
  historyHorizonDays: HORIZON_DAYS,
  readOnly: true,
  limitations: [
    "Binance only serves spot trade history one market at a time — there is no endpoint " +
      "that returns every fill on the account. FortaFlow works out which markets to ask " +
      "about from the assets you currently hold, so a coin you have traded and since " +
      "sold out of completely may be missed. If a market is missing from your history, " +
      "hold a small balance of the asset and resync.",
    "Reading futures history needs the Enable Futures permission, and Binance does not " +
      "offer a read-only version of it: the same switch also allows placing futures " +
      "orders. That is Binance's design, not a FortaFlow requirement — nothing here ever " +
      "sends an order. A key with only Enable Reading connects fine and syncs spot.",
    "Funding payments, realised futures P&L and futures fees come from Binance's income " +
      "ledger, which only covers the last three months. Anything older than that cannot " +
      "be fetched by any API, so funding costs before then are absent from realised-P&L " +
      "figures.",
    "Deposits and withdrawals are account-wide wallet records rather than per-market, and " +
      "Binance serves them in windows of 90 days at a time, so a long history takes " +
      "several passes to fill in.",
    "COIN-M futures quantities are contract counts, not amounts of coin, exactly as they " +
      "appear on Binance's own statements. The coin amount is kept alongside each fill " +
      "but is not what the quantity column shows.",
    "Binance's margin, options and Portfolio Margin accounts are not read. Only spot, " +
      "the wallet, USD-M futures and COIN-M futures are synced.",
    "An API key restricted to specific IP addresses will not work: syncs run from " +
      "Supabase's edge network, whose addresses vary and cannot be allow-listed.",
  ],
};
