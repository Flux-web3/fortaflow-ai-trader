/**
 * The capability vocabulary: what a provider is allowed to claim, and what happens
 * when it claims nothing.
 *
 * The module exists so that adding a seventh provider does not mean editing core
 * logic, and so that a provider which cannot do something says so up front instead
 * of failing somewhere in the middle of a sync. Both of those are properties of the
 * *answers* this module gives, so that is what is asserted here:
 *
 *  - an undeclared capability is reported absent, not thrown on, because the engine
 *    asks about capabilities it fully expects a given provider not to have;
 *  - "the account declared nothing" and "the account declared an empty scope" stay
 *    distinguishable, because reconciliation reports a skipped check differently from
 *    a check that passed with no rows;
 *  - an account list can only narrow what the provider was validated as supporting,
 *    never widen it;
 *  - the browser projection leaves out the operational fields on purpose, and copies
 *    what it does include, because Edge Functions reuse an isolate between traders.
 *
 * The capability-to-adapter-method mapping lives in `core/adapter.ts`
 * (`CAPABILITY_METHOD`), not here, so the orphan check belongs with that module.
 */

import { describe, expect, test } from "bun:test";

import {
  accountCapabilities,
  CAPABILITIES,
  has,
  hasAll,
  toPublicDescriptor,
  type AuthField,
  type Capability,
  type ProviderDescriptor,
} from "../../supabase/functions/integrations/core/capabilities.ts";

/**
 * A descriptor shaped like a real one, with a narrow capability list.
 *
 * Narrow on purpose: most of what is worth testing is what happens for the
 * capabilities a provider does *not* declare, and a fixture that declares everything
 * cannot exercise any of it. The values otherwise mirror an exchange descriptor,
 * including the fields the public projection is supposed to drop.
 */
const descriptorFixture = (): ProviderDescriptor => ({
  id: "testex",
  name: "TestEx",
  kind: "exchange",
  capabilities: ["spot", "futures", "executions", "balances", "instruments", "incrementalSync"],
  auth: {
    kind: "hmac",
    serverSecrets: ["TESTEX_ENCRYPTION_KEY"],
    createKeyUrl: "https://testex.example/api-keys",
    requiredScopes: ["Read Info"],
  },
  authFields: [
    { name: "apiKey", label: "API key", type: "text", required: true, help: "From the key page." },
    {
      name: "apiSecret",
      label: "API secret",
      type: "password",
      required: true,
      help: "Shown once when the key is created.",
      secret: true,
    },
    {
      name: "accountType",
      label: "Account type",
      type: "select",
      required: true,
      help: "Which wallet to read.",
      options: [
        { value: "spot", label: "Spot" },
        { value: "futures", label: "Futures" },
      ],
    },
  ],
  rateLimit: {
    style: "weight",
    limit: 6_000,
    windowMs: 60_000,
    defaultCost: 5,
    usageHeader: "x-mbx-used-weight-1m",
    notes: "6000 weight a minute per IP.",
  },
  pagination: "idAfter",
  historyHorizonDays: 90,
  readOnly: true,
  limitations: ["Spot fills are read symbol by symbol.", "Funding older than 90 days is gone."],
});

describe("asking whether a provider can do something", () => {
  const descriptor = descriptorFixture();

  test("a declared capability is present", () => {
    expect(has(descriptor, "executions")).toBe(true);
    expect(has(descriptor, "spot")).toBe(true);
  });

  test("an undeclared capability is absent, not an error", () => {
    // The engine asks about every capability in a requested scope, including ones it
    // expects this provider not to have. A throw here would turn a provider that
    // simply does not offer funding payments into a failed sync.
    expect(has(descriptor, "fundingPayments")).toBe(false);
    expect(has(descriptor, "options")).toBe(false);
    expect(has(descriptor, "permissionIntrospection")).toBe(false);
    expect(() => has(descriptor, "withdrawals")).not.toThrow();
  });

  test("a provider that declares nothing answers false to everything", () => {
    // A descriptor mid-registration, or a bridge provider whose capabilities are
    // resolved per account. Either way the answer is "no", never a crash.
    const empty: ProviderDescriptor = { ...descriptorFixture(), capabilities: [] };
    for (const capability of CAPABILITIES) {
      expect(has(empty, capability)).toBe(false);
    }
  });

  test("a scope is satisfied only when every capability in it is declared", () => {
    // `hasAll` backs the sync engine's `scope` argument, which is a list the trader
    // picked. One undeclared member has to fail the whole scope, or the engine starts
    // a job it cannot finish and reports a partial sync as complete.
    expect(hasAll(descriptor, ["executions", "balances"])).toBe(true);
    expect(hasAll(descriptor, ["executions", "fundingPayments"])).toBe(false);
    expect(hasAll(descriptor, CAPABILITIES)).toBe(false);
  });

  test("an empty scope is satisfied, because there is nothing in it that is missing", () => {
    // Vacuously true, and worth pinning: the alternative reading — "no capabilities
    // means unsupported" — would block a sync whose scope defaulted to empty.
    expect(hasAll(descriptor, [])).toBe(true);
  });

  test("an unknown capability string is not accepted at runtime either", () => {
    // The union closes the vocabulary at compile time. This is the other half: a
    // string arriving from a request body, cast on the way in, must not be treated as
    // a capability just because nothing rejected it.
    const smuggled = "moonPhase" as Capability;
    expect(has(descriptor, smuggled)).toBe(false);
    expect(CAPABILITIES.includes(smuggled)).toBe(false);
    expect(hasAll(descriptor, [smuggled])).toBe(false);
    // A capability-shaped near-miss must not match either.
    expect(has(descriptor, "Executions" as Capability)).toBe(false);
    expect(has(descriptor, "execution" as Capability)).toBe(false);
  });
});

describe("the vocabulary itself", () => {
  test("the value list has no duplicates and no empty entries", () => {
    // `CAPABILITIES` is what the registry iterates when it validates every provider,
    // so a duplicate silently double-counts a check and a stray entry adds a
    // capability nothing can serve.
    expect(new Set(CAPABILITIES).size).toBe(CAPABILITIES.length);
    for (const capability of CAPABILITIES) {
      expect(capability.length).toBeGreaterThan(0);
      expect(capability.trim()).toBe(capability);
    }
  });

  test("all three groups of the frozen vocabulary are present", () => {
    // Asset classes, entities, mechanics. Named individually rather than by count, so
    // that dropping `fundingPayments` fails here instead of quietly removing it from
    // every provider's validation sweep.
    const required: Capability[] = [
      "spot",
      "margin",
      "futures",
      "options",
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
      "realtime",
      "serverTime",
      "permissionIntrospection",
    ];
    for (const capability of required) {
      expect(CAPABILITIES).toContain(capability);
    }
    // Equal length as well as containment, so an addition has to be considered here
    // rather than arriving unnoticed. Written this way round because `CAPABILITIES` is
    // a readonly tuple and its `length` is the literal type, not `number`.
    expect(required.length).toBe(CAPABILITIES.length);
  });
});

describe("narrowing capabilities to one account", () => {
  const descriptor = descriptorFixture();

  test("an account that declares nothing inherits the provider's list", () => {
    // The common case: one API key with the provider's full surface. `undefined` here
    // means "not narrowed", which is not the same as "narrowed to nothing".
    expect(accountCapabilities(descriptor, {})).toEqual(descriptor.capabilities);
  });

  test("an account narrowed to nothing is not the same as an account that said nothing", () => {
    // This distinction is what lets reconciliation report a skipped check differently
    // from a passed one: an empty list is an account deliberately scoped to no reads,
    // and inheriting the descriptor instead would sync data the trader excluded. An
    // implementation testing `.length` rather than presence gets this backwards.
    expect(accountCapabilities(descriptor, { capabilities: [] })).toEqual([]);
    expect(accountCapabilities(descriptor, {})).not.toEqual([]);
  });

  test("an account list is intersected with the descriptor and cannot widen it", () => {
    // The registry validated the descriptor against the adapter's methods. An account
    // claiming a capability the provider was never checked for would reach a method
    // that does not exist, so the claim is dropped rather than trusted.
    const narrowed = accountCapabilities(descriptor, {
      capabilities: ["balances", "withdrawals", "options"],
    });
    expect(narrowed).toEqual(["balances"]);
    expect(narrowed).not.toContain("withdrawals");
  });

  test("the returned list is a copy, so a caller cannot edit the registered descriptor", () => {
    // Edge Functions reuse an isolate across invocations. A caller that sorts or
    // splices this list in place would change the descriptor for every later trader.
    const before = [...descriptor.capabilities];
    const inherited = accountCapabilities(descriptor, {});
    inherited.push("withdrawals");
    inherited.sort();
    expect(descriptor.capabilities).toEqual(before);
    expect(has(descriptor, "withdrawals")).toBe(false);
  });

  test("order is the account's own when it narrows, and the provider's when it does not", () => {
    // Worth pinning because the UI renders this list: a sync scope the trader listed
    // as "balances then executions" should not come back reordered.
    expect(accountCapabilities(descriptor, { capabilities: ["balances", "executions"] })).toEqual([
      "balances",
      "executions",
    ]);
  });
});

describe("the browser's view of a descriptor", () => {
  test("operational detail is dropped, including the names of this deployment's secrets", () => {
    // A variable name is not itself a secret, but publishing the list tells anyone
    // reading the bundle exactly which environment variables to go looking for. The
    // rate-limit profile likewise describes how hard this server can be pushed.
    const descriptor = descriptorFixture();
    const publicView = toPublicDescriptor(descriptor, true);
    const serialised = JSON.stringify(publicView);
    expect(serialised).not.toContain("TESTEX_ENCRYPTION_KEY");
    expect(serialised).not.toContain("serverSecrets");
    expect(serialised).not.toContain("x-mbx-used-weight-1m");
    expect(Object.keys(publicView).sort()).toEqual([
      "authFields",
      "authKind",
      "capabilities",
      "configured",
      "createKeyUrl",
      "historyHorizonDays",
      "id",
      "kind",
      "name",
      "notes",
      "readOnly",
    ]);
  });

  test("what the connect card needs is carried through, including the read-only promise", () => {
    const descriptor = descriptorFixture();
    const publicView = toPublicDescriptor(descriptor, false);
    expect(publicView.id).toBe("testex");
    expect(publicView.authKind).toBe("hmac");
    expect(publicView.createKeyUrl).toBe("https://testex.example/api-keys");
    expect(publicView.historyHorizonDays).toBe(90);
    expect(publicView.readOnly).toBe(true);
    // `configured` is a fact about the deployment, not the provider, so it is passed
    // in rather than read off the descriptor.
    expect(publicView.configured).toBe(false);
    expect(toPublicDescriptor(descriptor, true).configured).toBe(true);
  });

  test("limitations become one paragraph, and an absence of them becomes an empty string", () => {
    // Rendered, not logged. A provider with nothing to warn about must not produce the
    // string "undefined" on its card.
    expect(toPublicDescriptor(descriptorFixture(), true).notes).toBe(
      "Spot fills are read symbol by symbol. Funding older than 90 days is gone.",
    );
    const quiet: ProviderDescriptor = { ...descriptorFixture(), limitations: [] };
    expect(toPublicDescriptor(quiet, true).notes).toBe("");
  });

  test("a caller mutating the response cannot reach back into the registered descriptor", () => {
    // The isolate is reused between invocations, so a mutation through a shared
    // reference persists between traders. This is why the projection copies rather
    // than passing the descriptor's own arrays out.
    const descriptor = descriptorFixture();
    const publicView = toPublicDescriptor(descriptor, true);

    publicView.capabilities.push("withdrawals");
    publicView.authFields.push({
      name: "injected",
      label: "Injected",
      type: "text",
      required: false,
      help: "Should not survive.",
    });

    expect(descriptor.capabilities).not.toContain("withdrawals");
    expect(descriptor.authFields).toHaveLength(3);
    expect(has(descriptor, "withdrawals")).toBe(false);
  });

  test("editing a copied auth field, or one of its options, leaves the descriptor alone", () => {
    // The nested `options` array is the one that a shallow spread would still share,
    // and a select whose options were mutated once renders wrongly for everyone after.
    const descriptor = descriptorFixture();
    const publicView = toPublicDescriptor(descriptor, true);

    const field = publicView.authFields[2];
    if (!field) throw new Error("fixture has no third auth field");
    field.label = "Renamed";
    field.secret = true;
    const option = field.options?.[0];
    if (!option) throw new Error("fixture select has no options");
    option.label = "Renamed too";

    const source: AuthField | undefined = descriptor.authFields[2];
    expect(source?.label).toBe("Account type");
    expect(source?.secret).toBeUndefined();
    expect(source?.options?.[0]?.label).toBe("Spot");
  });

  test("a field with no options does not gain an empty options array", () => {
    // `options` is for selects only and absent otherwise; adding an empty array would
    // make the form renderer treat a text input as a dropdown with nothing in it.
    const publicView = toPublicDescriptor(descriptorFixture(), true);
    const text = publicView.authFields[0];
    expect(text?.name).toBe("apiKey");
    expect(text && "options" in text).toBe(false);
  });

  test("the projection reports the capabilities the provider declared, unchanged", () => {
    const descriptor = descriptorFixture();
    expect(toPublicDescriptor(descriptor, true).capabilities).toEqual(descriptor.capabilities);
  });
});
