/**
 * OKX, as the registry and the connect form see it.
 *
 * WHICH OKX THIS IS
 * The V5 REST API on `www.okx.com/api/v5`, authenticated with an HMAC API key. There is one
 * V5 API across spot, margin, swaps and futures — unlike Binance, OKX does not split them
 * across hosts — and one API key reads one account. See `map/accounts.ts` for why that means
 * a connection has exactly one account row.
 *
 * WHY THERE ARE THREE CREDENTIAL FIELDS
 * OKX requires a **passphrase** alongside the key and secret. It is not a password, not
 * derivable from either other value, and not recoverable: it is a string the trader typed
 * when they created the key, and OKX never shows it again. This is the single most common
 * OKX connect failure and the reason `authFields` is per-provider data rather than a shared
 * `apiKey`/`apiSecret` shape — the form renders three inputs, with this help text, without a
 * single OKX conditional in the frontend.
 *
 * WHY THERE IS NO ENVIRONMENT FIELD
 * OKX's demo trading runs on the *same host* behind an `x-simulated-trading` header rather
 * than on a separate domain. The environment is therefore a property of the connection, which
 * the connect flow already carries, and not a credential field. There is no sandbox; a
 * connection is live or demo, and `client.ts` refuses the third value rather than guessing.
 */

import type {
  AuthField,
  AuthSpec,
  ProviderDescriptor,
  RateLimitProfile,
} from "../../core/capabilities.ts";
import { HISTORY_HORIZON_DAYS, LIMITER_BUDGET_PER_WINDOW, LIMITER_WINDOW_MS } from "./endpoints.ts";

export const PROVIDER_ID = "okx";

/** The credential field names, exported so `client.ts` and the form cannot drift apart. */
export const API_KEY_CREDENTIAL = "apiKey";
export const API_SECRET_CREDENTIAL = "apiSecret";
export const PASSPHRASE_CREDENTIAL = "passphrase";

const AUTH: AuthSpec = {
  kind: "hmac",
  // Nothing server-held. Every credential belongs to the trader.
  serverSecrets: [],
  createKeyUrl: "https://www.okx.com/account/my-api",
  // Read only, which is OKX's own word for it — the permission is spelled `read_only` in the
  // `perm` field this adapter introspects. FortaFlow reads; it never trades and never
  // withdraws. Asking for either would be asking a trader to carry a risk that buys them
  // nothing, and `verify()` warns when a key carries one anyway.
  requiredScopes: ["read_only"],
};

const FIELDS: AuthField[] = [
  {
    name: API_KEY_CREDENTIAL,
    label: "API key",
    type: "text",
    required: true,
    help:
      "From OKX under Account → API. Create the key with the Read permission only — " +
      "FortaFlow never trades and never withdraws.",
    placeholder: "0a1b2c3d-4e5f-6789-abcd-ef0123456789",
  },
  {
    name: API_SECRET_CREDENTIAL,
    label: "Secret key",
    type: "password",
    required: true,
    help: "Shown by OKX once, when the key is created. It cannot be retrieved afterwards.",
    secret: true,
  },
  {
    name: PASSPHRASE_CREDENTIAL,
    label: "Passphrase",
    type: "password",
    required: true,
    // The field OKX users most often get wrong, so the help text says what it is *not*.
    help:
      "The phrase you chose yourself when you created the API key — not your OKX account " +
      "password and not your withdrawal password. OKX does not show it again, so if you did " +
      "not note it down you will need to delete the key and create a new one.",
    secret: true,
  },
];

/**
 * OKX meters per endpoint, and this is the tightest endpoint a backfill leans on.
 *
 * THE FIGURES, AND WHERE THEY COME FROM. Each of these is stated in the V5 documentation
 * beside the endpoint it belongs to, and each is recorded in `endpoints.ts` next to the path
 * it prices: `/account/balance` 10 per 2s, `/account/positions` 10 per 2s,
 * `/trade/fills-history` 10 per 2s, `/account/config` 5 per 2s, `/account/bills-archive` 5
 * per 2s, `/trade/orders-pending` 60 per 2s, `/trade/orders-history-archive` 20 per 2s,
 * `/asset/deposit-history` and `/asset/withdrawal-history` 6 per second,
 * `/public/instruments` 20 per 2s, `/public/time` 10 per 2s.
 *
 * WHY ONE NUMBER STANDS FOR ALL OF THEM. `RateLimitProfile` is a single budget and OKX is a
 * per-endpoint meter, so no single figure describes every path. The budget declared here is
 * the tightest limit a backfill actually depends on — 10 per 2 seconds, which is where
 * balances, positions and fills all sit — and `endpoints.ts` prices every other path
 * *relative* to it as `ceil(10 / itsOwn2sLimit)`. A 5-per-2s endpoint costs 2 units of this
 * budget and a 60-per-2s endpoint costs 1. That is conservative on the generous endpoints and
 * exactly right on the tight ones, which is the correct direction to be wrong in: OKX answers
 * a breach with `50011`, and the alternative is a backfill that trips it repeatedly.
 *
 * `style: "requests"` AND NOT `"weight"`. OKX counts requests per endpoint. It publishes no
 * per-call weight the way Binance does, so a weight profile would invent a unit that does not
 * exist. The relative costs above are this adapter's own arithmetic over published request
 * counts, not an OKX weight, and the notes say so.
 *
 * `usageHeader: null` IS A CONFIRMED FACT, NOT AN OMISSION. There is no
 * `X-RateLimit-Remaining` and no `Retry-After` anywhere in the V5 REST responses; the
 * documentation states the limit per endpoint and says a breach returns `50011`. So the local
 * count is all there is, and `penalise()` on a `50011` is the only correction available.
 */
const RATE_LIMIT: RateLimitProfile = {
  style: "requests",
  limit: LIMITER_BUDGET_PER_WINDOW,
  windowMs: LIMITER_WINDOW_MS,
  usageHeader: null,
  notes:
    "OKX documents a separate limit per endpoint rather than one account-wide budget. This " +
    "profile declares the tightest limit a sync depends on — 10 requests per 2 seconds, " +
    "which is what /account/balance, /account/positions and /trade/fills-history each " +
    "allow — and endpoints.ts charges every other path a cost relative to it, so the " +
    "5-per-2-second endpoints (/account/config, /account/bills-archive) spend two units and " +
    "the 60-per-2-second one (/trade/orders-pending) spends one. OKX publishes no usage " +
    "header and no Retry-After; a breach is reported as code 50011 with an HTTP 200.",
};

/**
 * How far back a first sync can reach: three months, and not a day more.
 *
 * `/trade/fills-history` serves the last three months and it is the binding constraint. It is
 * not the most generous number OKX offers — `orders-history-archive` reaches further and the
 * deposit and withdrawal endpoints have no documented horizon at all — but an order without
 * its fills cannot produce a P&L, so the shortest of them is the honest figure. Declaring the
 * most generous one would have the engine schedule a backfill it can only half-satisfy and
 * then report a complete history with a hole in the middle of it.
 *
 * OKX DOES SERVE MORE HISTORY, BEHIND AN ENDPOINT THIS ADAPTER DOES NOT IMPLEMENT. Older
 * fills and bills are available through a separate archive flow: the caller *requests* a
 * download file and then fetches a link to it. The request step is a POST, which puts it
 * outside a strictly read-only adapter's surface, and it is asynchronous — the file is not
 * ready when the call returns — which does not fit the paged-read contract in
 * `core/adapter.ts` either. So the horizon here is the short one, deliberately, and this
 * comment is the reason. Extending it means implementing that flow, not raising this number.
 */
const HORIZON_DAYS = HISTORY_HORIZON_DAYS;

/**
 * The claim, and it is checked. `providers/index.ts` constructs the adapter at boot and fails
 * the function if a declared capability has no method behind it, so every entry below is
 * something `adapter.ts` implements — not something OKX merely offers.
 */
export const OKX_DESCRIPTOR: ProviderDescriptor = {
  id: PROVIDER_ID,
  name: "OKX",
  kind: "exchange",
  capabilities: [
    // Asset classes. `options` is absent on purpose: OKX lists them, but an option's
    // identity is a strike and a call/put leg and `SymbolParts` has no field for either, so
    // an option would be stored as a market whose identity is a guess. See `symbols.ts`.
    "spot",
    "margin",
    "futures",
    // Entities, each with a method behind it.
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
    // Properties of the read methods above rather than methods of their own.
    "historicalBackfill",
    "incrementalSync",
    "serverTime",
    "permissionIntrospection",
  ],
  auth: AUTH,
  authFields: FIELDS,
  rateLimit: RATE_LIMIT,
  // OKX's `after`/`before` move a boundary rather than returning an opaque token: `after` is
  // read as "give me rows earlier than this one". On the history endpoints the boundary is an
  // id and on the asset endpoints it is a timestamp, but the shape of the loop is the same in
  // both — re-ask with the boundary moved — which is what `timeWindow` names.
  pagination: "timeWindow",
  historyHorizonDays: HORIZON_DAYS,
  readOnly: true,
  limitations: [
    // Each of these is a thing a trader would otherwise discover as a missing number on a
    // dashboard, or a support ticket somebody has to answer twice.
    "OKX needs a passphrase as well as a key and a secret. It is the phrase you typed when " +
      "you created the API key, not your account password, and OKX will not show it to you " +
      "again — if it is lost, delete the key and create a new one.",
    "Trade history reaches back three months. That is how far OKX's fills endpoint serves; " +
      "older fills exist but are only available as a file you have to request from OKX, " +
      "which FortaFlow does not do because requesting it is a write.",
    "Options are not synced. OKX lists them, but an option position cannot be recorded " +
      "without losing its strike and its call/put leg, and a half-recorded position is worse " +
      "than a visibly absent one.",
    "Deposits and withdrawals are read from OKX's funding wallet, which a sub-account API " +
      "key is not always permitted to see. On a sub-account connection those movements may " +
      "be missing even though trades and balances sync normally — connect the main account " +
      "if you need the full ledger.",
    "Funding payments are reported as amounts, not rates. OKX's ledger records what was paid " +
      "or received on a perpetual but not the rate that produced it, so funding cost is " +
      "accurate while the rate behind it is not shown.",
    "OKX has no sandbox. It has live and demo trading, and a demo API key cannot read a live " +
      "account or the reverse — if a valid-looking key is rejected, check which of the two " +
      "it was created in.",
    "If you set an IP allowlist when creating the key, FortaFlow's servers will be blocked " +
      "by it. Create the key without an IP restriction; it is read-only, so it cannot move " +
      "funds even if it is exposed.",
  ],
};
