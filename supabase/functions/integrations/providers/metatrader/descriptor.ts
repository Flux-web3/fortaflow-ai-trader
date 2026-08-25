/**
 * What MetaTrader 4 and MetaTrader 5 can be asked for, declared as two providers.
 *
 * TWO DESCRIPTORS AND NOT ONE, WITH A SHARED SHAPE
 * It would be less code to declare one `metatrader` provider and branch inside it. That is
 * rejected here for a reason that outlives the code: `ProviderDescriptor.id` is persisted on
 * every row and "may never change", and the two platforms differ in what they can be asked
 * for. MT5 reaches exchange-executed futures and stop-limit orders; MT4 has neither, and has
 * no positions collection in the MT5 sense. A single descriptor would have to advertise the
 * union of both platforms' capabilities to every account, which means telling an MT4 trader
 * that FortaFlow reads their futures positions. Two ids, honestly scoped, cost one extra
 * object literal and are correct for the life of the schema.
 *
 * ONLY MT5 IS REGISTERED
 * Data now arrives from a connector the trader runs on their own Windows machine, which reads
 * their own terminal through the official `MetaTrader5` Python package. That package has no
 * MT4 support, so `MT4_DESCRIPTOR` below is a declaration with nothing behind it: it is kept
 * because it is imported by the adapter and re-exported by this directory's `index.ts`, and it
 * is deliberately absent from `MODULES` in `providers/index.ts`, which is the list that decides
 * what can actually be connected. See the note there for how MT4 comes back.
 *
 * Everything the two share is a named constant below, so the platform differences are the only
 * things spelled out twice.
 */

import type {
  AuthSpec,
  AuthField,
  Capability,
  ProviderDescriptor,
  RateLimitProfile,
} from "../../core/capabilities.ts";

/**
 * No credential, in either direction.
 *
 * `kind: "connector"` is the whole authentication story, and the reason it is a kind of its own
 * is that both lists below are empty and that is the *finished* state rather than a missing one.
 * The trader installs software on the machine their terminal already runs on and logs into that
 * terminal themselves, exactly as they would to trade; the connector reads the open session and
 * pushes what it finds to us. Nothing calls out to a vendor, so there is no vendor credential
 * for this deployment to hold, and nothing asks the trader for their broker login, password or
 * server name, because the software is already inside the session those would have opened.
 *
 * `serverSecrets: []` therefore makes `isConfigured` in `config.ts` true by vacuous truth —
 * `[].every(...)` has nothing to fail on — which is correct and not a loophole: there is no
 * environment variable an operator could forget to set that would stop MetaTrader working.
 *
 * `requiredScopes: []` for the same reason. There is no longer a password the trader picks
 * between, so there is nothing to tell them to tick; what read-only means here is described in
 * `SHARED_LIMITATIONS` in the terms that are actually true.
 */
const AUTH: AuthSpec = {
  kind: "connector",
  serverSecrets: [],
  // Still nothing to create. What the trader needs is the connector itself, and where that is
  // downloaded from is the connect screen's business, not a provider credential page.
  createKeyUrl: null,
  requiredScopes: [],
};

/**
 * An empty form, on purpose.
 *
 * The connect flow for this provider is "install and run the connector", not "type three
 * things", so there is no input to generate. Kept as a named constant rather than an inline
 * `[]` at each descriptor so that the absence is a documented decision in one place — a field
 * reappearing here would mean the connector had started needing something from the browser,
 * which is a change worth noticing in a diff.
 */
const FIELDS: AuthField[] = [];

/**
 * Nothing meters us any more, and this profile says so rather than modelling a budget.
 *
 * The adapter makes no outbound call to a vendor: the connector reads a local terminal over the
 * MetaTrader5 package's own IPC and pushes batches to us. There is no published quota to honour,
 * no cost per call and no header reporting consumption — the only real pacing constraint is the
 * trader's own machine, which is on the other side of the push and cannot be scheduled from here.
 *
 * The field is still required by `ProviderDescriptor`, and `budgetsFor()` in `runtime.ts` turns
 * it into a token bucket of `capacity: limit` refilling at `limit / windowMs`, so a zero would
 * stall a limiter rather than express "unlimited". These figures are a floor generous enough
 * never to be reached by an adapter that issues no requests; they are explicitly not a quota
 * anybody publishes, and no code should read them as one.
 */
const RATE_LIMIT: RateLimitProfile = {
  style: "requests",
  limit: 120,
  windowMs: 60_000,
  usageHeader: null,
  notes:
    "Not metered. Data is pushed to FortaFlow by a connector running on the trader's own " +
    "machine, so there is no third-party quota, no per-call cost and no usage header. The " +
    "figures here exist only because the type requires a bucket; the practical limit is how " +
    "often the connector chooses to read the terminal and push.",
};

/**
 * Everything both platforms can be asked for.
 *
 * Four capabilities are deliberately absent from both lists, and each absence is a decision
 * rather than an oversight.
 *
 * `realtime` — a connector sitting next to a terminal could watch it continuously, and it is
 * still not declared, because the half of the round trip that would have to hold a subscription
 * is ours: an Edge Function is a request-scoped process and cannot keep a socket open waiting
 * for ticks. What the architecture delivers is batches at whatever interval the connector
 * pushes on, which is fresher than a polled vendor API and is not a stream. Declaring the
 * capability would advertise tick-level liveness the runtime cannot hold.
 *
 * `margin` — means a venue with a distinct margin wallet or segment, the way Binance has one
 * alongside spot. Every MetaTrader account is leveraged; there is no second segment to sync.
 * `forex` and `cfd` already say what the markets are.
 *
 * `options` — MT5 has exchange option symbols and a calc mode for them, but no retail forex
 * broker offers them and FortaFlow has never seen one. Declaring an asset class on the strength
 * of a schema field would put a filter in the UI that returns nothing.
 *
 * `permissionIntrospection` — the interesting one, and the one it would be easiest to
 * over-claim. There is no longer a credential to introspect at all: the trader hands us no
 * password, and we hold no vendor token that could have scopes. What can be observed is whether
 * the terminal the connector attached to permits trading, and that is a fact about the trader's
 * live session — it can change when they log in again, and it says nothing about what FortaFlow
 * is permitted to do, since FortaFlow does not hold the session. A capability flag is a static
 * promise to the UI, so the flag stays off and anything the connector reports on this travels as
 * per-connection runtime truth on `KeyPermissions.introspected` instead.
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
 * Ten years, which is a statement about the schema's termination condition and not about any
 * broker.
 *
 * The terminal's history calls take a start and end datetime with no cap of their own, so
 * nothing in the reading path imposes a horizon. The real limit is how much history the broker's
 * server still keeps and has synchronised into the terminal, which varies by broker and is not
 * discoverable before asking. Ten years is long enough not to truncate a real trading record and
 * short enough that a backfill loop has a stopping point.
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
  "FortaFlow reads your trading history from your own MetaTrader terminal, through a small " +
    "connector you install on the same computer. Your broker login and password never leave " +
    "that machine and are never sent to FortaFlow or to anyone else.",
  "Your history updates while the connector is running. When that computer is asleep or " +
    "switched off, nothing new arrives, and FortaFlow catches up from where it left off the " +
    "next time the connector reports in.",
  // The read-only claim, stated at exactly the strength the architecture supports. The old
  // wording said the broker's own server refused writes on an investor password; that was true
  // of a forwarded credential and is not true of a terminal the trader logged into themselves,
  // where the session is fully trade-capable and no broker-side refusal exists.
  // `docs/integrations/metatrader.md:118-120` names this weaker state as "it is our code
  // policing our code", and the code must not claim more than that.
  "FortaFlow only ever reads. The connector calls a fixed list of read-only terminal " +
    "functions — the order-placing one is not on that list — and FortaFlow has no way to " +
    "send it an instruction, because the connector talks to FortaFlow and never the other " +
    "way round. That is enforced by the software on your machine and by an automated test on " +
    "every commit, not by your broker: a terminal you are logged into can place orders, so " +
    "what stops it is code you can read rather than a refusal from the trading server.",
];

/**
 * MetaTrader 5.
 *
 * The platform the schema was designed for: positions are first-class objects with their own
 * tickets, deals carry the position id that makes a round turn reconstructible, and
 * exchange-executed futures are reachable through brokers that offer them. Everything in this
 * adapter's mapping layer is a direct read on MT5; the fallbacks exist for MT4.
 *
 * `id` stays `"metatrader5"`. It is persisted in `provider_connections.provider_id`, and reusing
 * it is the only choice that is safe whether or not live rows exist: a new id beside a deleted
 * old one would leave real connections pointing at a provider the registry does not have.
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
 * MetaTrader 4 — declared, and not registered.
 *
 * Not a subset of MT5 with fewer features — a different data model wearing the same name. MT4
 * has no position objects: an open market order *is* the position, one ticket identifies both,
 * and closing it closes the order. The adapter's MT4 behaviour is therefore all fallback
 * behaviour, triggered by what a payload actually contains: a missing `positionId` on a deal, an
 * empty positions collection on an account with open trades.
 *
 * None of that is reachable today. The `MetaTrader5` Python package the connector is built on
 * does not speak to an MT4 terminal, so this descriptor is left out of `MODULES` in
 * `providers/index.ts` and `providers.get("metatrader4")` answers `notSupported`. The object
 * survives because the adapter still constructs against it and this directory re-exports it, and
 * because the platform differences recorded here are the specification MT4 support will be
 * rebuilt from — not because anything can be connected to it.
 *
 * `positions` is still declared, for when it returns. The capability answers "can FortaFlow show
 * this trader their open exposure", and it can — from the open market orders when the positions
 * collection is empty. What is lost in that path is the floating P&L, which is stated in the
 * limitations rather than hidden behind a capability the trader would read as "no open positions
 * supported".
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

/**
 * Both descriptors this directory declares, MT5 first because it is the far more common
 * connection.
 *
 * This is not a registration list and never was — `MODULES` in `providers/index.ts` is, and MT5
 * is the only MetaTrader entry in it. Anything that treats this array as "what to register"
 * would silently bring MT4 back with no connector behind it.
 */
export const METATRADER_DESCRIPTORS: ProviderDescriptor[] = [MT5_DESCRIPTOR, MT4_DESCRIPTOR];
