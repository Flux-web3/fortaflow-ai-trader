/**
 * The provider registry: the only file that knows which providers exist.
 *
 * Everything above this line in the architecture — the sync engine, the Edge
 * Function's routing, the connect form, the analytics — is written against
 * `ProviderAdapter` and `Capability`. Nothing there contains the string "binance" in
 * a conditional. That property is what makes the sixth provider cost a directory and
 * one line here instead of a change to the trading logic, and this file is where it
 * is kept honest.
 *
 * ADDING A PROVIDER IS FIVE STEPS AND NONE OF THEM IS IN `core/` OR `sync/`
 *   1. `providers/<id>/descriptor.ts` — declare capabilities, auth fields, limits.
 *   2. `providers/<id>/adapter.ts`    — implement `ProviderAdapter` over the context.
 *   3. auth and mappings beside it    — signing, and provider JSON to normalised types.
 *   4. one entry in `MODULES` below.
 *   5. tests, against `tests/support`'s doubles.
 * If a sixth step is ever needed, something above the adapter seam has learned a
 * provider's name and should be changed back.
 *
 * WHY REGISTRATION VALIDATES
 * A descriptor is a claim: a list of capabilities written by hand in a file next to
 * the adapter that is supposed to honour them. The two drift — a capability is added
 * in anticipation, a method is renamed during a refactor — and the failure mode is
 * the worst available: the engine reads the descriptor, schedules a job for
 * `positions`, and discovers three quarters of the way through a trader's first
 * backfill that the method is not there. `validateModule` compares the claim against
 * the object at boot, so that mistake is a startup failure with a provider id and a
 * method name in it.
 */

import type { Capability, ProviderDescriptor, PublicDescriptor } from "../core/capabilities.ts";
import { CAPABILITIES, toPublicDescriptor } from "../core/capabilities.ts";
import type { AdapterContext, ProviderAdapter, ProviderModule } from "../core/adapter.ts";
import { methodFor } from "../core/adapter.ts";
import { badRequest, IntegrationError } from "../core/errors.ts";
import { silentLogger, systemClock } from "../sync/ports.ts";
import { mt5Module } from "./metatrader/adapter.ts";
import { binanceModule } from "./binance/adapter.ts";
import { bybitModule } from "./bybit/adapter.ts";
import { coinbaseModule } from "./coinbase/adapter.ts";
import { krakenModule } from "./kraken/adapter.ts";
import { okxModule } from "./okx/adapter.ts";

/* ------------------------------------------------------------------ */
/* The list                                                            */
/* ------------------------------------------------------------------ */

/**
 * Every provider this deployment can talk to.
 *
 * Import the module and add it. The array is the whole registration mechanism: there
 * is no decorator, no side-effecting `register()` call at import time, and no
 * directory scan. All three of those alternatives make the set of providers depend on
 * which modules happened to be loaded, which is untestable in one process and
 * unreviewable in a diff.
 */
const MODULES: readonly ProviderModule[] = [
  // MetaTrader is two descriptors and one adapter, and only MT5 is registered. The platforms
  // differ in what they can be asked for — MT5 reaches exchange futures and has real position
  // objects, MT4 has neither — and `descriptor.id` is persisted on every row, so a single
  // `metatrader` id could never be split later without a migration.
  //
  // `mt4Module` exists and is deliberately absent. Data now arrives from a connector the
  // trader installs beside their own terminal, built on the official `MetaTrader5` Python
  // package, and that package does not speak to an MT4 terminal. Registering MT4 would offer
  // a connection that verifies, stores, and then never receives a single row — which is worse
  // than not offering it, because the trader would have no way to tell it apart from a
  // connector they had misconfigured. `providers.get("metatrader4")` answers `notSupported`
  // instead, which is true. It comes back when there is an MQL4 path behind it.
  mt5Module,
  // One entry for the whole exchange: spot, linear and inverse are accounts inside a single
  // connection, selected by `AccountRef.externalId`, not separate provider ids.
  bybitModule,
  // Advanced Trade only, authenticated with a CDP key and a self-signed JWT. One entry: a
  // Coinbase portfolio is an account inside this connection, not a provider of its own.
  coinbaseModule,
  // Spot and USD-M futures behind one connection. The three hosts (api, fapi, dapi) are an
  // implementation detail of the adapter's client, not three providers: a trader hands over
  // one key and its permissions decide which of them answer.
  binanceModule,
  // Unified account. `instType` selects spot, swap, futures or margin within one connection,
  // which is why this is one entry and not four.
  okxModule,
  // Spot and spot-margin only. Kraken Futures is a separate platform with its own hosts and
  // its own key format; `providers/kraken/descriptor.ts` records in `limitations` that it is
  // out of reach, rather than this entry implying otherwise.
  krakenModule,
];

/* ------------------------------------------------------------------ */
/* Validation                                                          */
/* ------------------------------------------------------------------ */

/**
 * Check one module's claim against the adapter that made it.
 *
 * Builds an adapter with empty credentials to inspect its methods, which is safe
 * because `AdapterFactory` is synchronous and an adapter may not validate credentials
 * in its constructor — a rule this function is the reason for. Anything an adapter
 * needs before it can answer is fetched inside the method that needs it.
 */
export function validateModule(module: ProviderModule): string[] {
  const problems: string[] = [];
  const { descriptor } = module;

  if (!/^[a-z0-9][a-z0-9-]*$/.test(descriptor.id)) {
    problems.push(
      `id "${descriptor.id}" must be lower-case, url-safe and start with a letter or digit: it is persisted on every row.`,
    );
  }
  if (descriptor.readOnly !== true) {
    problems.push(`${descriptor.id} does not declare readOnly: true, which is not optional.`);
  }
  if (descriptor.capabilities.length === 0) {
    problems.push(`${descriptor.id} declares no capabilities, so there is nothing it could sync.`);
  }
  for (const capability of descriptor.capabilities) {
    if (!(CAPABILITIES as readonly string[]).includes(capability)) {
      problems.push(`${descriptor.id} declares unknown capability "${capability}".`);
    }
  }

  let adapter: ProviderAdapter;
  try {
    adapter = module.create(inertContext());
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    problems.push(
      `${descriptor.id}'s factory threw when constructed: ${detail}. A factory must not ` +
        `validate credentials or reach the network — do that in the method that needs it.`,
    );
    return problems;
  }

  if (adapter.descriptor.id !== descriptor.id) {
    problems.push(
      `${descriptor.id}'s adapter reports descriptor id "${adapter.descriptor.id}", so one of the two is wrong.`,
    );
  }

  const methods = adapter as unknown as Record<string, unknown>;
  for (const capability of descriptor.capabilities) {
    const method = methodFor(capability);
    if (!method) continue;
    if (typeof methods[method] !== "function") {
      problems.push(
        `${descriptor.id} declares "${capability}" but implements no ${method}(). Either ` +
          `implement it or remove the capability — the engine trusts the descriptor.`,
      );
    }
  }

  return problems;
}

/**
 * A context that satisfies the type and works for nothing.
 *
 * Used only by `validateModule`, to construct an adapter for inspection. Every port
 * either throws or does nothing, so a factory that tries to use one at construction
 * time fails inside the validator — with a message saying so — rather than silently
 * issuing an unauthenticated request while the function boots.
 */
function inertContext(): AdapterContext {
  return {
    transport: () => {
      throw badRequest("A provider factory must not make a request while being constructed.");
    },
    clock: systemClock,
    limiter: { acquire: () => Promise.resolve(), penalise: () => {} },
    log: silentLogger,
    credentials: {},
  };
}

/* ------------------------------------------------------------------ */
/* The registry                                                        */
/* ------------------------------------------------------------------ */

export interface ProviderRegistry {
  /** Every registered id, sorted, for a listing. */
  ids(): string[];
  /** Whether this deployment knows the provider at all. */
  has(id: string): boolean;
  /** The module, or undefined. For callers that have a fallback. */
  get(id: string): ProviderModule | undefined;
  /**
   * The descriptor, or a `notSupported` error naming what the trader asked for.
   *
   * The error rather than `undefined` because every caller that reaches this point
   * has a provider id from a request body, and the honest answer to an id we do not
   * have is a 4xx with a sentence, not a null that becomes a 500 two frames later.
   */
  descriptor(id: string): ProviderDescriptor;
  /** Every descriptor, sorted by name, for the connect screen. */
  descriptors(): ProviderDescriptor[];
  /**
   * Build an adapter for a provider over a context.
   *
   * The one place an adapter is constructed in production. Going through here rather
   * than importing a module directly is what guarantees the descriptor was validated
   * against it.
   */
  create(id: string, context: AdapterContext): ProviderAdapter;
  /**
   * The browser's view: no rate limits, no internal notes, plus whether this
   * deployment holds any server-side secret the provider needs.
   */
  publicDescriptors(isConfigured?: (descriptor: ProviderDescriptor) => boolean): PublicDescriptor[];
  /** Which providers declare a capability, for "who can give us funding rows". */
  supporting(capability: Capability): ProviderDescriptor[];
}

/**
 * Build a registry from a list of modules, validating as it goes.
 *
 * Takes the modules as an argument, with `MODULES` as the default, so a test can
 * register one fake provider and exercise routing, capability lookup and the public
 * projection without six real adapters — and so the validation itself is testable by
 * handing it a module that lies about its capabilities.
 *
 * Throws on a duplicate id or a broken claim. Refusing to boot is the point: a
 * registry that skipped the bad entry would leave a provider missing from the connect
 * screen with no indication why, which is a harder problem to find than a stack trace
 * at startup.
 */
export function createRegistry(modules: readonly ProviderModule[] = MODULES): ProviderRegistry {
  const byId = new Map<string, ProviderModule>();
  const problems: string[] = [];

  for (const module of modules) {
    if (byId.has(module.descriptor.id)) {
      problems.push(`Two providers are registered as "${module.descriptor.id}".`);
      continue;
    }
    problems.push(...validateModule(module));
    byId.set(module.descriptor.id, module);
  }

  if (problems.length) {
    throw new Error(
      `The provider registry is inconsistent, so the function will not start:\n  ${problems.join("\n  ")}`,
    );
  }

  const moduleFor = (id: string): ProviderModule => {
    const module = byId.get(id);
    if (module) return module;
    throw new IntegrationError(
      "notSupported",
      `FortaFlow does not support a provider called "${id}". If it was connected by an ` +
        `older version, that connection needs to be removed.`,
      { providerId: id, retryable: false },
    );
  };

  return {
    ids: () => [...byId.keys()].sort(),
    has: (id) => byId.has(id),
    get: (id) => byId.get(id),
    descriptor: (id) => moduleFor(id).descriptor,
    descriptors: () =>
      [...byId.values()]
        .map((module) => module.descriptor)
        .sort((left, right) => left.name.localeCompare(right.name)),
    create: (id, context) => moduleFor(id).create(context),
    publicDescriptors: (isConfigured) =>
      [...byId.values()]
        .map((module) =>
          toPublicDescriptor(module.descriptor, isConfigured?.(module.descriptor) ?? true),
        )
        .sort((left, right) => left.name.localeCompare(right.name)),
    supporting: (capability) =>
      [...byId.values()]
        .map((module) => module.descriptor)
        .filter((descriptor) => descriptor.capabilities.includes(capability)),
  };
}

/**
 * The registry this deployment uses.
 *
 * A module-level constant, and deliberately not an injected port: it holds pure
 * declarations and factory functions, no credentials, no clock, no connection. The
 * ports rule exists so that an adapter can be tested without a network or a database,
 * and a frozen table of descriptors is neither. Anything that wants a different set
 * calls `createRegistry` with its own list.
 */
export const providers: ProviderRegistry = createRegistry();
