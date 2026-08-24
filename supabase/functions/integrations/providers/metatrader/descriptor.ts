/**
 * What MetaTrader 4 and MetaTrader 5 can be asked for, declared as two providers.
 *
 * TWO DESCRIPTORS AND NOT ONE, WITH A SHARED CLIENT
 * MetaApi serves both platforms through one API and one token, so it would be less code
 * to declare one `metatrader` provider and branch inside it. That is rejected here for a
 * reason that outlives the code: `ProviderDescriptor.id` is persisted on every row and
 * "may never change", and the two platforms differ in what they can be asked for. MT5
 * reaches exchange-executed futures and stop-limit orders; MT4 has neither, and has no
 * positions collection in the MT5 sense. A single descriptor would have to advertise the
 * union of both platforms' capabilities to every account, which means telling an MT4
 * trader that FortaFlow reads their futures positions. Two ids, honestly scoped, cost one
 * extra object literal and are correct for the life of the schema.
 *
 * Everything the two share is a named constant below, so the platform differences are
 * the only things spelled out twice.
 */

import type {
  AuthSpec,
  AuthField,
  Capability,
  ProviderDescriptor,
  RateLimitProfile,
} from "../../core/capabilities.ts";

/**
 * One account-wide bearer token, held on the server, with no read-only variant.
 *
 * `kind: "bridge"` rather than `"bearer"` because the distinction is load-bearing for
 * the UI: a bearer provider asks the *trader* for a token, and MetaTrader does not have
 * one to give. FortaFlow holds a single subscription token; what the trader supplies is
 * their broker login, password and server name, which FortaFlow forwards to MetaApi so
 * MetaApi can run a terminal on their behalf. That is a bridge, and the connect form has
 * to say so — a trader typing their broker password into a third party deserves to know
 * a third party is involved.
 *
 * `serverSecrets` names `METAAPI_TOKEN` so the registry can report a provider as
 * unconfigured without the token ever being read here. `METAAPI_REGION` is deliberately
 * absent: it has a working default and a missing region is not a misconfiguration.
 *
 * `requiredScopes` carries the investor password rather than a scope string, because
 * MetaApi publishes no scopes at all and the field's purpose — what the trader must tick
 * for this to work read-only — is served exactly by naming it.
 */
const AUTH: AuthSpec = {
  kind: "bridge",
  serverSecrets: ["METAAPI_TOKEN"],
  // There is no key to create. A trader's login and passwords come from their broker,
  // and MetaQuotes publishes no page FortaFlow could send them to that would be right
  // for every broker.
  createKeyUrl: null,
  requiredScopes: ["Investor (read-only) password"],
};

/**
 * The three things only the trader knows, and the sentence that keeps them safe.
 *
 * The password field's help text is the single most consequential string in this file.
 * MetaTrader issues two passwords per account: a master password, and an investor
 * password that opens the terminal read-only. MetaApi accepts either — its provisioning
 * documentation states the password "can be either investor password for read-only access
 * or master password to enable trading features" — so the trader gets to choose whether
 * the credential they hand over is capable of trading at all. FortaFlow never trades, but
 * a credential that *cannot* trade is a guarantee that survives a bug in FortaFlow, and
 * that is worth more than a promise. Hence the wording: not "you may use", but "use".
 *
 * `server` is a free-text field rather than a select. MetaApi's provisioning API does
 * offer a broker-server lookup, but there are thousands of MetaTrader servers and the
 * name the trader needs is printed in their own terminal's title bar — asking them to
 * copy it is more reliable than asking them to find their broker in a list where four
 * entries differ only by a suffix.
 */
const FIELDS: AuthField[] = [
  {
    name: "login",
    label: "Account number",
    type: "text",
    required: true,
    help: "The numeric login your broker issued, shown in your terminal's Navigator panel.",
    placeholder: "5128834",
  },
  {
    name: "password",
    label: "Investor (read-only) password",
    type: "password",
    required: true,
    // Never rendered back, never logged, never returned by the API.
    secret: true,
    help:
      "Use your investor password, not your master password. MetaTrader gives every " +
      "account a second, read-only password that can view trades but cannot place them — " +
      "look for “Investor password” or “Read-only password” in your broker's client " +
      "portal. FortaFlow only ever reads your history, and the investor password makes " +
      "that impossible to get wrong. If your broker does not offer one, your master " +
      "password will work and FortaFlow will flag the connection as trade-capable.",
  },
  {
    name: "server",
    label: "Server name",
    type: "text",
    required: true,
    help:
      "Exactly as it appears in your terminal's title bar or login dialog, including the " +
      "suffix — “ICMarketsSC-Live04” and “ICMarketsSC-Live” are different servers.",
    placeholder: "ICMarketsSC-Live04",
  },
];

/**
 * MetaApi meters CPU credits, not requests, and it meters them in four windows at once.
 *
 * The documented per-application budget is 1,000 credits per second, 6,000 per minute,
 * 18,000 per hour and 43,200 per six hours — and every one of those figures is multiplied
 * by the number of accounts deployed to MetaApi. Four simultaneous windows cannot be
 * expressed in one `RateLimitProfile`, so this declares the per-minute bucket, which is
 * the one a burst of requests hits first, and the notes carry the rest. The hourly and
 * six-hourly buckets are far tighter per unit time (43,200 per six hours is 2 credits a
 * second, against 1,000 a second in the short window) and they are a scheduling
 * constraint rather than a request-pacing one: no limiter placed in front of a single
 * sync can honour them, because honouring them means choosing how often to sync at all.
 * `docs/integrations/metatrader.md` works that arithmetic through.
 *
 * `defaultCost: 50` is not a guess. It is the documented cost of `accountInformation`,
 * `positions`, `orders`, and a symbol `specification` — every flat-priced read this
 * adapter makes. The two that are not flat-priced are the history endpoints, at
 * `75 + rows * 0.65`, so a full 1,000-row page costs 725 credits and not 50: fourteen
 * times the default, and the single largest consumer in a backfill. `client.ts` prices
 * those explicitly against the limiter rather than letting the default under-count them.
 *
 * `usageHeader` is null because MetaApi publishes no remaining-credit header. What it
 * publishes instead is a 429 body containing `total`, `available`, `needed` and
 * `recommendedRetryTime` — an absolute ISO timestamp, not a seconds offset, which is the
 * trap in that payload and is handled in `client.ts`.
 */
const RATE_LIMIT: RateLimitProfile = {
  style: "weight",
  limit: 6000,
  windowMs: 60_000,
  defaultCost: 50,
  usageHeader: null,
  notes:
    "CPU credits, not request counts. Per application: 1,000/second, 6,000/minute, " +
    "18,000/hour, 43,200/6 hours — each multiplied by the number of accounts deployed " +
    "to MetaApi, so quota grows with the fleet and the smallest fleets are the most " +
    "constrained. Separate per-account and per-front-end-server budgets apply on top; " +
    "the server one is escaped by varying the client-id header. Flat reads cost 50 " +
    "credits, a history time-range page costs 75 + 0.65 per row, and enumerating all " +
    "symbols costs 500. Historical market data has its own independent budget.",
};

/**
 * Everything both platforms can be asked for.
 *
 * Four capabilities are deliberately absent from both lists, and each absence is a
 * decision rather than an oversight.
 *
 * `realtime` — MetaApi does have a streaming API, and its own rate-limit documentation
 * recommends it over RPC for exactly the scale FortaFlow is aiming at. It is still not
 * declared: streaming means a persistent socket, and an Edge Function is a request-scoped
 * process that cannot hold one. Declaring it would advertise something the runtime forbids.
 * This is the single biggest architectural tradeoff in the MetaTrader integration and
 * `docs/integrations/metatrader.md` is mostly about it.
 *
 * `margin` — means a venue with a distinct margin wallet or segment, the way Binance has
 * one alongside spot. Every MetaTrader account is leveraged; there is no second segment to
 * sync. `forex` and `cfd` already say what the markets are.
 *
 * `options` — MT5 has exchange option symbols and a calc mode for them, but no retail
 * forex broker offers them and FortaFlow has never seen one. Declaring an asset class on
 * the strength of a schema field would put a filter in the UI that returns nothing.
 *
 * `permissionIntrospection` — the interesting one, and the one it would be easiest to
 * over-claim. `account-information.investorMode` does report whether the trader's own
 * password is read-only, which is genuinely useful and is mapped in `map/accounts.ts`. But
 * it is documented as g2-infrastructure only, it is absent on an account that has not
 * finished deploying, and — decisively — it describes the *trader's MT password* and not
 * the `METAAPI_TOKEN` that actually authorises every call this adapter makes. That token
 * has no scopes, no roles and no read-only variant to introspect. A capability flag is a
 * static promise to the UI; what MetaApi supports is a per-account maybe. So the flag
 * stays off and `KeyPermissions.introspected` carries the per-account truth at runtime,
 * which is strictly more honest than a claim made once at registration.
 */
const SHARED: Capability[] = [
  "forex",
  "cfd",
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
];

/**
 * Ten years, which is a statement about MetaApi and not about any broker.
 *
 * The history endpoints take an arbitrary ISO start and end with no documented cap, so
 * MetaApi imposes no horizon at all — the real limit is how much history the broker's
 * server keeps and has synchronised into MetaApi's terminal, which varies by broker and is
 * not discoverable through any endpoint. Ten years is long enough not to truncate a real
 * trading record and short enough that a backfill loop has a termination condition.
 */
const HORIZON_DAYS = 3650;

/** Limitations true of both platforms, written for a trader to read. */
const SHARED_LIMITATIONS: string[] = [
  "Quantities are in lots, exactly as your terminal shows them. One lot is a different " +
    "number of units for every symbol, so FortaFlow syncs each symbol's contract size " +
    "alongside your trades to convert when it needs a notional.",
  "How far back your history goes is set by your broker, not by FortaFlow. Brokers " +
    "archive old deals off the trading server, and once they have, nothing can read them.",
  "Swap is recorded as a separate financing entry rather than folded into commission, " +
    "because they are different costs and a carry trade lives or dies on the difference.",
  "Floating profit is read at sync time, so an open position's unrealised figure is a " +
    "snapshot rather than a live quote.",
  "FortaFlow connects through MetaApi, which runs a MetaTrader terminal in the cloud on " +
    "your behalf. Your login and password are sent to MetaApi to make that possible.",
  "MetaApi publishes no read-only API token, so FortaFlow's own credential is held on " +
    "the server, is never sent to your browser, and is never written to a log. Only " +
    "read endpoints are implemented, which an automated test enforces on every commit.",
];

/**
 * MetaTrader 5.
 *
 * The platform the schema was designed for: positions are first-class objects with their
 * own tickets, deals carry the position id that makes a round turn reconstructible, and
 * exchange-executed futures are reachable through brokers that offer them. Everything in
 * this adapter's mapping layer is a direct read on MT5; the fallbacks exist for MT4.
 */
export const MT5_DESCRIPTOR: ProviderDescriptor = {
  id: "metatrader5",
  name: "MetaTrader 5",
  kind: "broker",
  // `futures` is the one asset class MT5 has and MT4 does not: MT5 can be connected to an
  // exchange for genuine futures execution, where MT4 brokers only ever offered CFDs over
  // them. It is declared here and omitted from MT4 for that reason and no other.
  capabilities: [...SHARED, "futures"],
  auth: AUTH,
  authFields: FIELDS,
  rateLimit: RATE_LIMIT,
  pagination: "offset",
  historyHorizonDays: HORIZON_DAYS,
  readOnly: true,
  limitations: [
    ...SHARED_LIMITATIONS,
    "On a hedging account, two opposite trades on the same symbol stay as two separate " +
      "positions. On a netting account they cancel out into one. FortaFlow records which " +
      "mode your account uses, because the same trade history means different things " +
      "under each.",
    "A partly closed position's profit column in your terminal includes swap and " +
      "commission on the closed part but not on the open part. FortaFlow stores the two " +
      "components separately, so its unrealised and realised figures will not add up to " +
      "the single number your terminal shows.",
  ],
};

/**
 * MetaTrader 4.
 *
 * Not a subset of MT5 with fewer features — a different data model wearing the same API.
 * MT4 has no position objects: an open market order *is* the position, one ticket
 * identifies both, and closing it closes the order. MetaApi presents a uniform schema over
 * both platforms, which means the MT4 responses arrive in MT5's shape without a promise
 * that every field is populated. The adapter's MT4 behaviour is therefore all fallback
 * behaviour, triggered by what a response actually contains: a missing `positionId` on a
 * deal, an empty positions collection on an account with open trades.
 *
 * `positions` is still declared. The capability answers "can FortaFlow show this trader
 * their open exposure", and it can — from the open market orders when the positions
 * collection is empty. What is lost in that path is the floating P&L, which is stated in
 * the limitations rather than hidden behind a capability the trader would read as "no open
 * positions supported".
 */
export const MT4_DESCRIPTOR: ProviderDescriptor = {
  id: "metatrader4",
  name: "MetaTrader 4",
  kind: "broker",
  capabilities: [...SHARED],
  auth: AUTH,
  authFields: FIELDS,
  rateLimit: RATE_LIMIT,
  pagination: "offset",
  historyHorizonDays: HORIZON_DAYS,
  readOnly: true,
  limitations: [
    ...SHARED_LIMITATIONS,
    "MetaTrader 4 has no separate position records — an open order is the position. " +
      "FortaFlow reconstructs your open positions from your open orders when it has to, " +
      "which gives the correct symbol, size, direction and entry price but leaves " +
      "floating profit blank rather than guessing it.",
    "MetaTrader 4 always nets: a buy and a sell on the same symbol reduce each other " +
      "rather than sitting side by side.",
    "MetaTrader 4 has no stop-limit orders and no filling modes, so those columns stay " +
      "empty rather than being filled with a plausible default.",
  ],
};

/** Both, for the registry. MT5 first because it is the far more common connection. */
export const METATRADER_DESCRIPTORS: ProviderDescriptor[] = [MT5_DESCRIPTOR, MT4_DESCRIPTOR];
