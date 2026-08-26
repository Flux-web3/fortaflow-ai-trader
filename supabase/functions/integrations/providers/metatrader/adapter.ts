/**
 * The MetaTrader adapter: a registered provider with nothing to call.
 *
 * WHY THIS FILE IS ALMOST EMPTY, AND WHY THAT IS THE DESIGN
 * Every other adapter in this directory is a client: it holds a credential, calls a venue
 * and maps the reply. MetaTrader no longer works that way. A connector the trader installs
 * on their own Windows machine reads their own terminal through the official `MetaTrader5`
 * Python package and POSTs batches to `supabase/functions/connector/ingest.ts`, which writes
 * `provider_positions`, `provider_orders` and `provider_executions` itself — plus a
 * `provider_sync_jobs` row, so a connector push shows up in the existing sync UI as a run
 * like any other. The data is already normalised and already stored by the time anything
 * here could have been asked for it.
 *
 * So this adapter has no vendor, no base URL, no token and no HTTP. What it has is the two
 * things the platform genuinely needs from a provider: a descriptor, so the UI knows what
 * MetaTrader is and what it can show, and a `verify()` that lets a connection be created.
 * Everything else refuses.
 *
 * WHY THE FETCH METHODS EXIST AT ALL IF THEY ONLY REFUSE
 * `ProviderAdapter` marks every `fetchX` optional, which looks like permission to simply
 * omit them. It is not, for two separate reasons that point the same way.
 *
 * The first is mechanical: `providers/index.ts` proves at boot that every capability a
 * descriptor declares has a method behind it, and refuses to build the registry otherwise.
 * `MT5_DESCRIPTOR` declares `orders`, `openOrders`, `executions`, `positions`, `balances`,
 * `transactions`, `deposits`, `withdrawals`, `fundingPayments`, `instruments` and
 * `serverTime`. Dropping the methods would mean dropping those declarations, and the
 * declarations are what tell the UI that FortaFlow can show a MetaTrader trader their
 * orders — which it can. The capabilities are true. Only the transport changed.
 *
 * The second is about what a wrong answer costs. The tempting alternative is to return `[]`,
 * which would make a stray pull job succeed quietly. That is the worst option available: an
 * empty array is indistinguishable from "this trader has no open positions", so a pull
 * against a push provider would render a real trader an empty portfolio and call it fact.
 * Refusing is louder and cannot be misread.
 *
 * A refusal here is also not expected traffic. Nothing schedules pull jobs for MetaTrader —
 * the jobs come from `ingest.ts` already complete — so one of these throwing means something
 * asked the wrong layer, and that is worth a visible error rather than a silent empty page.
 *
 * WHAT WENT AWAY WITH METAAPI, AND WHY IT MATTERS MORE THAN THE LINE COUNT
 * The version of this file that talked to MetaApi carried a function called
 * `matchesConnection`, and the comment above it recorded that MetaApi issues exactly one
 * token for FortaFlow's whole subscription, so `GET /users/current/accounts` returned every
 * trader's broker, server and login — meaning every read had to be filtered against the
 * connection being served, and "a bug in that filter is a data breach rather than a wrong
 * number". That filter is gone because the thing it defended against is gone. Each connector
 * holds a credential for one device, pushes only what that device's terminal shows, and
 * there is no global account list for a filter to get wrong. The cross-tenant risk class was
 * removed by the architecture rather than guarded against in code.
 *
 * THE READ-ONLY CLAIM, STATED AT ITS REAL STRENGTH
 * `readOnly: true` on the descriptor is typed as the literal `true`, and this adapter could
 * not place an order even if it wanted to: it makes no outbound call of any kind. The
 * enforcement that matters, though, is not here — it is in the connector, which calls a
 * fixed list of read-only terminal functions with `order_send` deliberately absent, and it
 * is in the direction of travel: the connector talks to FortaFlow and FortaFlow never talks
 * to the connector, so there is no channel down which an instruction could be sent.
 */

import type {
  AccountRef,
  AdapterContext,
  ProviderAdapter,
  ProviderModule,
} from "../../core/adapter.ts";
import type { Capability, ProviderDescriptor } from "../../core/capabilities.ts";
import { IntegrationError } from "../../core/errors.ts";
import type {
  Balance,
  Execution,
  Instrument,
  Order,
  Page,
  Position,
  ProviderAccount,
  SyncWindow,
  Transaction,
  VerifyResult,
} from "../../core/types.ts";
import { MT4_DESCRIPTOR, MT5_DESCRIPTOR } from "./descriptor.ts";
import { mapPermissions } from "./map/accounts.ts";

/**
 * Which of the two platforms an adapter instance was built for.
 *
 * Declared here rather than in `payloads.ts`, where it used to live, and the move is the
 * point: it was a property of MetaApi's wire format, which named the platform on every
 * provisioned account because one vendor served both. It is now a property of nothing but
 * this constructor — the connector reads whichever terminal it is installed beside and never
 * says which kind it is, because the `MetaTrader5` package only speaks to one of them.
 */
export type MetaTraderPlatform = "mt4" | "mt5";

/**
 * The sentence a refusal carries.
 *
 * Built directly rather than through `notSupported`, whose wording is "does not offer X, so
 * there is nothing to sync for it". That is false here and actively misleading: MetaTrader
 * does offer these, the descriptor declares them, and anyone reading that message would go
 * looking for the missing capability instead of the push that already delivered the data.
 * The kind stays `notSupported` — it is the right kind, and it is non-retryable, which is
 * correct because retrying a pull against a push provider will never start working.
 */
const refusalMessage = (providerName: string): string =>
  `${providerName} data is pushed to FortaFlow by the connector running on the trader's own ` +
  "machine, which writes it directly. There is nothing for this adapter to pull, so a " +
  "request for it here means a pull was scheduled against a push provider.";

export class MetaTraderAdapter implements ProviderAdapter {
  readonly descriptor: ProviderDescriptor;

  /**
   * `context` is kept unread on purpose, and typed rather than dropped.
   *
   * `AdapterFactory` supplies it to every provider and the signature is shared, so removing
   * the parameter would make this adapter the one that cannot be built like the others. It
   * carries a logger, a fetch and a credential bag — none of which this adapter has any use
   * for, which is the point worth being able to see at a glance.
   */
  constructor(
    private readonly context: AdapterContext,
    platform: MetaTraderPlatform,
  ) {
    this.descriptor = platform === "mt4" ? MT4_DESCRIPTOR : MT5_DESCRIPTOR;
    void this.context;
  }

  /** The refusal every read shares. One function so they cannot drift apart. */
  private refuse(capability: Capability): never {
    throw new IntegrationError("notSupported", refusalMessage(this.descriptor.name), {
      capability,
      providerId: this.descriptor.id,
    });
  }

  /* ---------------------------------------------------------------- */
  /* Connect and verify                                               */
  /* ---------------------------------------------------------------- */

  /**
   * Whether this connection can be created. It always can, and that is not a shortcut.
   *
   * There is no credential to check. The trader supplies nothing — no login, no password, no
   * server name — because the connector runs inside a terminal session they opened
   * themselves. So there is no wrong input for this method to catch, and the honest answer to
   * "does this verify" is yes, with a warning saying what still has to happen.
   *
   * WHY `ok` IS TRUE AND NOT FALSE
   * `ok: false` was the tempting answer — nothing has paired yet, so nothing can be read
   * yet. It is the wrong one, because `ok` does not mean what it would need to mean here.
   * Neither caller reads it: `connectAction` answers a hardcoded `verified: true` and stores
   * the row as `connected` — `persist` inserts `pending`, seals the credential, writes the
   * accounts and promotes the row at the end, and this provider reaches that promotion having
   * written no accounts at all — and the `verify` action writes `status: "connected"` whenever
   * this method returns without throwing. So `ok: false` would not have shown the trader
   * anything — it would have been a field nobody consults, dressed as a state.
   *
   * The state it wanted to express is real, and it lives somewhere else. Whether a connector
   * is paired, running and reporting is device liveness, it changes without anyone
   * re-verifying anything, and it is read from `connector_devices` by `repo/connector.ts` —
   * a layer an adapter has no access to by design. That is what drives the three states the
   * UI shows (connected, connector offline, terminal offline). Verification is a one-shot
   * question about a credential; this provider has no credential and needs a continuous
   * answer instead. Conflating them would put a stale snapshot behind a live badge.
   *
   * WHY IT MUST NOT THROW
   * Throwing is how an adapter reports a credential it rejects, and the `verify` action turns
   * a throw into `status: "error"` with the message stored on the row. An unpaired connection
   * is the normal first moment of every MetaTrader connection — it is what the pairing code
   * on the next screen is for — so throwing would make the only path to connecting a
   * connector an error state the trader has to clear.
   */
  verify(): Promise<VerifyResult> {
    return Promise.resolve({
      ok: true,
      // Empty, and explicitly a supported case: `writeAccounts` in `actions/connections.ts`
      // returns early on an empty list, with a comment saying a credential that verified and
      // listed nothing is stored rather than refused. Accounts appear when the connector
      // pushes one, created by `connector/ingest.ts` rather than by this path.
      accounts: [],
      warnings: [
        `${this.descriptor.name} is connected, but no data will arrive until you install ` +
          "the FortaFlow connector on the computer your terminal runs on and pair it with " +
          "the code on the next screen.",
      ],
      // `null` because there is no account to read permissions from yet. `mapPermissions`
      // takes a nullable argument for exactly this case and answers a read-only shape with
      // `introspected: false`, which is the truth: nothing has been observed yet. It is not
      // a claim that trading is disabled — see the descriptor's read-only limitation.
      permissions: mapPermissions(null),
      // The broker's name is the terminal's to report, and no terminal has reported.
      providerName: null,
      // No clock was consulted, so there is no skew. Zero would be a measurement.
      serverTimeSkewMs: null,
    });
  }

  /**
   * The accounts this connection exposes: none, until a connector pushes one.
   *
   * Not a refusal, because "there are no accounts yet" is a true and useful answer, and
   * because the engine calls this to decide what to sync — where an empty list correctly
   * means "nothing to do" rather than "something is broken". This is the one place an empty
   * array is right, and it is right because the alternative reading ("this account has no
   * data") does not exist for a list of accounts the way it does for a list of positions.
   */
  listAccounts(): Promise<ProviderAccount[]> {
    return Promise.resolve([]);
  }

  /* ---------------------------------------------------------------- */
  /* Reads — all of them refuse, all for the same reason              */
  /* ---------------------------------------------------------------- */

  /**
   * The terminal's clock, which only the connector can see.
   *
   * `serverTime` is declared as a capability because the connector does read the terminal's
   * time and sends it, so FortaFlow does know it. It cannot be asked for from here: the
   * clock belongs to a machine on the other side of a one-way push.
   */
  serverTime(): Promise<number> {
    return this.refuse("serverTime");
  }

  fetchInstruments(_account: AccountRef): Promise<Instrument[]> {
    return this.refuse("instruments");
  }

  fetchBalances(_account: AccountRef): Promise<Balance[]> {
    return this.refuse("balances");
  }

  fetchPositions(_account: AccountRef): Promise<Position[]> {
    return this.refuse("positions");
  }

  fetchOpenOrders(_account: AccountRef): Promise<Order[]> {
    return this.refuse("openOrders");
  }

  fetchOrders(_account: AccountRef, _window: SyncWindow): Promise<Page<Order>> {
    return this.refuse("orders");
  }

  fetchExecutions(_account: AccountRef, _window: SyncWindow): Promise<Page<Execution>> {
    return this.refuse("executions");
  }

  /**
   * Deposits, withdrawals, swap and commission — one method for the whole union.
   *
   * Reported as `transactions` rather than picking one of the four capabilities that oblige
   * this method, because the caller asked for a slice of one union and naming a narrower
   * kind would imply the others were available.
   */
  fetchTransactions(_account: AccountRef, _window: SyncWindow): Promise<Page<Transaction>> {
    return this.refuse("transactions");
  }
}

/* ------------------------------------------------------------------ */
/* Modules                                                             */
/* ------------------------------------------------------------------ */

/**
 * MT5, the one that is registered.
 *
 * The factory is synchronous and touches neither the network nor a credential, which is what
 * `validateModule` relies on when it constructs one against an inert context to check the
 * descriptor's capabilities against the methods. That was already true when this adapter had
 * a client to build lazily; it is now true because there is nothing to build.
 */
export const mt5Module: ProviderModule = {
  descriptor: MT5_DESCRIPTOR,
  create: (context: AdapterContext) => new MetaTraderAdapter(context, "mt5"),
};

/**
 * MT4 — constructible, and deliberately not in `MODULES`.
 *
 * The `MetaTrader5` Python package the connector is built on does not speak to an MT4
 * terminal, so there is no connector behind this and registering it would offer a trader a
 * connection that can never receive data. It is left exported for one narrow reason: it is
 * what keeps `MT4_DESCRIPTOR` reachable and honest, and that descriptor is the written
 * specification MT4 support will be rebuilt from — MT4 has no position objects, an open
 * order *is* the position, and those differences are recorded there rather than rediscovered.
 *
 * Registering it is a one-line change, which is the risk worth naming: the line to add is in
 * `providers/index.ts`, and adding it without first building an MT4 path would produce a
 * provider that verifies, connects, and then never reports anything. The plan's order is
 * MT5 connector, then the provider abstraction, then a read-only MQL4 EA for MT4.
 */
export const mt4Module: ProviderModule = {
  descriptor: MT4_DESCRIPTOR,
  create: (context: AdapterContext) => new MetaTraderAdapter(context, "mt4"),
};
