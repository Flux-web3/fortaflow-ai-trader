/**
 * What FortaFlow knows about Kraken that is not code.
 *
 * WHAT IS DECLARED HERE IS WHAT THE ENGINE WILL CALL. `providers/index.ts` checks every
 * capability against `CAPABILITY_METHOD` at boot, so a claim in this file that `adapter.ts`
 * does not honour breaks the function on startup rather than three quarters of the way
 * through a trader's first backfill. The reverse is just as deliberate: a method that
 * exists but is not declared is never called, so the absences below are the real contract.
 *
 * THE FOUR CAPABILITIES DELIBERATELY ABSENT, AND WHY
 *
 *  `futures` — Kraken Futures is a different product on a different host
 *  (`futures.kraken.com`) with its own API keys and its own signing scheme. A Spot key
 *  cannot read it. Declaring `futures` would make the engine call `fetchPositions` and
 *  receive spot margin positions, which a trader would read as their futures book.
 *
 *  `options` — Kraken lists no options market.
 *
 *  `realtime` — Kraken's streaming is a separate WebSocket API and nothing in this
 *  integration layer consumes streams.
 *
 *  `permissionIntrospection` — and this is the one worth dwelling on, because the platform
 *  would rather refuse a key that can withdraw than trust one. Kraken publishes no
 *  endpoint that reports a key's permissions: there is no equivalent of Binance's
 *  `apiRestrictions` or Bybit's key info. So `verify()` cannot prove a key is read-only,
 *  and `KeyPermissions.introspected` is false with `trade`, `withdraw` and `transfer` all
 *  null — "we cannot tell", not "no". The mitigation is the connect form: `authFields`
 *  spells out the four boxes to tick and `limitations` says what to leave unticked, and
 *  the adapter warns rather than pretending to have checked.
 *
 * `fundingPayments` is absent for a simpler reason: it is a perpetual-swap concept, and
 * Kraken Spot has no perpetuals. Margin borrowing cost arrives as a `rollover` ledger entry
 * and is reported as an `interest` transaction, which is what it is.
 */

import type { ProviderDescriptor } from "../../core/capabilities.ts";

/**
 * `margin` is declared and `futures` is not, which is not a contradiction.
 *
 * Kraken's leveraged trading happens on the spot exchange against the spot wallet — that is
 * what `OpenPositions` returns and what `TradeBalance` computes a margin level for. It is
 * genuinely margin and genuinely not futures.
 *
 * `deposits` and `withdrawals` are declared alongside `transactions` because all three map
 * to `fetchTransactions` and the `Ledgers` endpoint does report both kinds. What it does not
 * report is the blockchain hash or the network, which is a field-level gap recorded in
 * `limitations` rather than a reason to withhold the capability — a trader wants the
 * movement in their ledger far more than they want its txid.
 */
const CAPABILITIES = [
  "spot",
  "margin",
  "orders",
  "openOrders",
  "executions",
  "positions",
  "balances",
  "transactions",
  "deposits",
  "withdrawals",
  "instruments",
  "historicalBackfill",
  "incrementalSync",
  "serverTime",
] as const;

/**
 * The decaying counter, expressed as a budget per window.
 *
 * Kraken meters private calls with a counter that rises by the cost of each call and decays
 * continuously. On the Starter tier the ceiling is 15 and the decay is one every three
 * seconds, so a full bucket refills in about 45 seconds — which is what `limit` and
 * `windowMs` say here, and what `KRAKEN_BUDGETS` in `client.ts` expresses as a refill rate.
 * The two are the same statement in the two shapes the platform needs.
 *
 * `style: "weight"` rather than `"requests"` because Kraken prices endpoints differently:
 * ledger and trade-history calls cost more than a balance read, so counting calls would
 * either throttle the cheap ones needlessly or overrun on the expensive ones.
 *
 * `usageHeader: null` is a real absence and the reason the tier is assumed pessimistically.
 * Kraken returns no header carrying the current counter value and no endpoint reports which
 * tier a key holds, so the limiter cannot correct itself from the provider's own count the
 * way the Binance one does — it can only stay inside the slowest published tier.
 */
const RATE_LIMIT = {
  style: "weight",
  limit: 15,
  windowMs: 45_000,
  defaultCost: 1,
  usageHeader: null,
  notes:
    "Private calls share a decaying counter, per API key. The Starter tier allows a " +
    "maximum of 15 with one point decaying every 3 seconds; Intermediate and Pro allow " +
    "20 and 20 with faster decay. Ledger and trade-history calls cost 2 rather than 1. " +
    "Public endpoints are limited separately, by IP. Nothing in the API reports which " +
    "tier a key belongs to, so FortaFlow assumes Starter.",
} as const;

/**
 * The connect form, and the four boxes that must be ticked on Kraken's own screen.
 *
 * The scope strings are Kraken's exact labels, copied from the API key screen, because the
 * help text is read side by side with it and a paraphrase costs the trader the one thing
 * this list is for. Nothing here asks for "Create & Modify Orders", "Cancel/Close Orders",
 * "Deposit Funds", "Withdraw Funds" or "Access WebSockets API" — the first four because this
 * platform never acts on an account, the last because nothing here consumes a stream.
 *
 * THE THIRD FIELD IS NOT A ONE-TIME CODE, DESPITE THE NAME. Kraken can put a second factor
 * on an individual API key, and it offers two forms: a *static* password, or a rotating
 * authenticator code. Only the static form can work for a background sync — a rotating code
 * is stale seconds after it is pasted, and storing one would produce a connection that
 * verified once and failed forever after. The help text says so rather than leaving a trader
 * to discover it, and the field stays optional because most keys have no second factor.
 */
const FIELDS = [
  {
    name: "apiKey",
    label: "API key",
    type: "text" as const,
    required: true,
    help:
      "The public part of the key pair, from Kraken's API settings. It is safe to store " +
      "and is shown again whenever you revisit the page.",
    placeholder: "A1bC2dE3fG4hI5jK6lM7nO8pQ9rS0tU1vW2xY3z",
  },
  {
    name: "apiSecret",
    label: "Private key",
    type: "password" as const,
    required: true,
    secret: true,
    help:
      "Kraken shows the private key once, when the key is created, and calls it the " +
      "private key rather than the secret. Copy the whole string including any trailing " +
      "'=' characters — it is base64, and a truncated one produces a signature error " +
      "rather than a clear message.",
  },
  {
    name: "otp",
    label: "API key password (optional)",
    type: "password" as const,
    required: false,
    secret: true,
    help:
      "Only if you set a second factor on this API key, and only if you chose the static " +
      "password option. A rotating authenticator code cannot be used here: it would " +
      "expire within seconds and every later sync would fail. Leave blank if unsure.",
  },
];

const AUTH = {
  kind: "hmac" as const,
  serverSecrets: [],
  createKeyUrl: "https://www.kraken.com/u/security/api",
  requiredScopes: [
    "Query Funds",
    "Query Open Orders & Trades",
    "Query Closed Orders & Trades",
    "Query Ledger Entries",
  ],
};

/**
 * Kraken publishes no cut-off for trade or ledger history, so this is a practical bound
 * rather than a quoted one: ten years reaches past the founding of every retail Kraken
 * account, and `TradesHistory` and `Ledgers` page backwards through everything an account
 * holds via `ofs`. The engine clamps a first sync to this, so a number that is too small
 * would silently truncate a long-lived account — which is why it is generous.
 */
const HORIZON_DAYS = 3650;

export const KRAKEN_DESCRIPTOR: ProviderDescriptor = {
  id: "kraken",
  name: "Kraken",
  kind: "exchange",
  capabilities: [...CAPABILITIES],
  auth: AUTH,
  authFields: FIELDS,
  rateLimit: RATE_LIMIT,
  pagination: "offset",
  historyHorizonDays: HORIZON_DAYS,
  readOnly: true,
  limitations: [
    "Kraken cannot tell us what a key is allowed to do. Every other exchange FortaFlow " +
      "connects to can be asked whether a key may trade or withdraw, and FortaFlow refuses " +
      "the dangerous ones. Kraken has no such endpoint, so please tick only the four query " +
      "permissions listed above — FortaFlow will never place, cancel or withdraw anything, " +
      "but on Kraken it cannot prove your key could not.",
    "Kraken Futures is a separate exchange with its own API keys. A Spot key cannot read " +
      "it, so futures positions and fills will not appear. Kraken's leveraged spot trading " +
      "does appear, as margin positions.",
    "This connection is only ever Kraken Spot, and Kraken Spot has no test environment: " +
      "there is no sandbox or demo host for its REST API, so a connection is always against " +
      "your live account. That is safe here only because every call FortaFlow makes to " +
      "Kraken is a read. Kraken Futures does have a demo environment, and it is not " +
      "reachable from here either — it belongs to the separate futures API.",
    "Deposits and withdrawals are read from your ledger, which records the amount, the " +
      "asset and the time but not the blockchain network or transaction hash. Those columns " +
      "stay empty rather than being filled with Kraken's internal reference, which looks " +
      "like a transaction id but resolves to nothing on a block explorer.",
    "Kraken uses its own names for some assets — XBT for bitcoin, and older spellings like " +
      "XXBT and ZUSD. FortaFlow stores both Kraken's spelling and the ordinary one, so a " +
      "figure you check against Kraken's website will match.",
    "Assets held in Kraken Rewards appear separately, with a .F or .S suffix, exactly as " +
      "Kraken reports them. They are not merged into the ordinary balance, because Kraken " +
      "treats them as different holdings and merging them would hide what is earning.",
    "If you set a nonce window on the API key, FortaFlow's syncs are more robust. Kraken " +
      "requires each request to carry a number higher than the last, and two syncs that " +
      "overlap can briefly break that. A window of a few thousand milliseconds, set on the " +
      "key's page, removes the problem entirely.",
    "Kraken's rate limit is a decaying counter rather than a simple call allowance, and " +
      "history calls cost double. A first sync of a long trading history is therefore " +
      "paced deliberately and can take a while; it resumes where it left off.",
    "Named wallets and institutional subaccounts are not supported. FortaFlow reads the " +
      "wallet your API key belongs to.",
  ],
};
