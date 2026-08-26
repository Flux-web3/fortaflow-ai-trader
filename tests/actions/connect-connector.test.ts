/**
 * `connect`, for the one auth kind that arrives with nothing in its hands.
 *
 * WHY THIS AUTH KIND NEEDED A FILE OF ITS OWN
 * Five of the six registered providers authenticate with a secret the trader pastes into a
 * form, and everything written about `connect` so far has been about that secret: it is
 * checked against the descriptor, it is sealed, it is never echoed back. MetaTrader 5 is the
 * sixth and it inverts the shape. Its `auth.kind` is `connector`, its `authFields` list is
 * empty, and the trader supplies no login, no password and no server name — because the
 * software that will read their account runs inside a terminal session they opened
 * themselves. So the request that connects it carries `credentials: {}`, an object with
 * nothing in it, and every guard on the path has to agree that this is a legitimate
 * connection rather than an empty form somebody submitted by accident.
 *
 * That agreement was unasserted anywhere. `tests/providers/metatrader/` covers the adapter's
 * mapping, `tests/architecture/wire-contract.test.ts` covers the routing table, and neither
 * of them runs `connectAction`. Which left the interesting question open: does the empty
 * credential get through because the descriptor asks for nothing, or because nothing is
 * being checked at all?
 *
 * WHAT THIS FILE PINS
 *  1. A body of `{ providerId: "metatrader5", credentials: {} }` connects, and answers
 *     `verified: true`.
 *  2. `checkCredentials` is a no-op *only* for a descriptor that declares no fields. The
 *     same empty credential against Binance — which declares required ones — is refused as a
 *     `badRequest` naming the field's own label. Without that half, (1) proves nothing: a
 *     `checkCredentials` deleted outright would still pass it.
 *  3. The adapter's `verify()` contributes exactly one warning, and it is the sentence
 *     telling the trader the connection is unfinished until the connector is installed and
 *     paired. One warning, reaching `ConnectResult.warnings`, is what the connect screen
 *     renders — a warning lost between the adapter and the response is a trader who believes
 *     their history is on its way and never sees a row. `verify()`'s own return value is
 *     asserted directly as well, in the last describe below, because `connectAction` never
 *     reads its `ok` field — the `verified: true` in the response is hardcoded — so a connect
 *     that answers `verified` says nothing at all about what the adapter reported.
 *  4. The stored row is `connected`, not `pending`. `persist` inserts `pending`, seals the
 *     credential, writes the accounts and only then promotes the row, and MetaTrader is the
 *     one provider that reaches the promotion having written no accounts at all, through the
 *     early return in `writeAccounts`. A promotion skipped on that path would leave every
 *     MetaTrader connection sitting in the state the UI renders as unfinished.
 *  5. A `provider_credentials` row exists regardless. `persist`'s own doc comment names the
 *     invariant that must never break — "a connection row with no credential behind it" —
 *     and this is the one connect path where skipping the write would be tempting, because
 *     the plaintext being sealed is the two characters `{}`. It is not skipped, and what
 *     lands is real ciphertext rather than those two characters carried through.
 *
 * WHAT IS DELIBERATELY NOT HERE
 * No other provider's happy path, and none of `verify`, `disconnect` or `connections`. The
 * Binance case below is a control for (2) and is deliberately not a Binance connect test: it
 * is refused before an adapter is ever built.
 *
 * WHY THERE IS NO FAKE ADAPTER
 * `connectAction` resolves its descriptor from the real registry and builds the real
 * `MetaTraderAdapter` through `openAdapter`, and MetaTrader's `verify()` returns a constant
 * without touching the network. A double here would have replaced the code under test with a
 * restatement of what it is expected to return. A `fakeTransport` is handed out by
 * `transportFor` anyway and asserted to have recorded nothing — a connector provider that
 * called a vendor in order to connect would be a connector provider with a vendor, which is
 * the arrangement this one exists to have replaced.
 */

import { describe, expect, test } from "bun:test";

import {
  fakeLogger,
  fakeTransport,
  type FakeTransport,
  type InMemoryRepo,
  inMemoryRepo,
  testContext,
} from "../support/index.ts";
import type {
  ActionContext,
  ConnectResult,
} from "../../supabase/functions/integrations/actions/connections.ts";
import { connectAction } from "../../supabase/functions/integrations/actions/connections.ts";
import type { ProviderDescriptor } from "../../supabase/functions/integrations/core/capabilities.ts";
import { isIntegrationError } from "../../supabase/functions/integrations/core/errors.ts";
import { TABLES } from "../../supabase/functions/integrations/repo/tables.ts";
import { BINANCE_DESCRIPTOR } from "../../supabase/functions/integrations/providers/binance/descriptor.ts";
import { mt5Module } from "../../supabase/functions/integrations/providers/metatrader/adapter.ts";
import { MT5_DESCRIPTOR } from "../../supabase/functions/integrations/providers/metatrader/descriptor.ts";

/* ------------------------------------------------------------------ */
/* The one runtime seam this test cannot route around                  */
/* ------------------------------------------------------------------ */

/**
 * A `Deno.env` stand-in, installed before any test runs, because sealing a credential is
 * part of connecting.
 *
 * WHY A SHIM IS NEEDED AT ALL
 * `persist` calls `storeCredential`, which calls `keyring()` in `runtime.ts`, which calls
 * `loadKeyring()` in `config.ts`, which reads `INTEGRATIONS_ENCRYPTION_KEY` out of
 * `Deno.env`. Bun has no `Deno` global. Without this, assertion (5) in the header is not
 * merely unasserted — the action throws before it can be reached at all.
 *
 * WHY SHIMMING IT IS NOT A HOLE IN THE ARCHITECTURE RULE
 * `tests/architecture/testability.test.ts` forbids the `Deno` global everywhere under
 * `integrations/` except `index.ts`, `config.ts` and `repo/db.ts`. `config.ts` is one of the
 * three on purpose: its whole job is turning the untyped outside world into typed values. So
 * the seam standing between this test and a keyring is the seam the architecture nominated,
 * and putting something in front of it exercises the real path rather than avoiding a rule.
 * Nothing else in the module graph this file loads reads an environment variable.
 *
 * WHY THE KEY LOOKS LIKE THIS
 * `core/crypto.ts` refuses key material that is not exactly 32 bytes, and separately refuses
 * material that is all zeroes — a zeroed buffer is the right length, so it would otherwise
 * import cleanly and then open nothing. The bytes 1 through 32 satisfy both without a random
 * value that would make a failure irreproducible.
 *
 * WHY IT IS AT THE TOP OF THE FILE
 * `runtime.ts` memoises the keyring in a module-level promise, so whatever is in place when
 * the first `connectAction` runs is what every later call gets. `loadKeyring` reads `Deno`
 * when it is called rather than when it is imported, so top level here is early enough.
 */
const ENCRYPTION_KEY_BYTES = 32;

const keyMaterial = new Uint8Array(ENCRYPTION_KEY_BYTES);
for (let index = 0; index < ENCRYPTION_KEY_BYTES; index += 1) keyMaterial[index] = index + 1;

const TEST_ENV: Record<string, string> = {
  INTEGRATIONS_ENCRYPTION_KEY: btoa(String.fromCharCode(...Array.from(keyMaterial))),
};

// A cast, and narrow on purpose. `edge-globals.d.ts` declares `Deno` as a namespace, and a
// namespace is not a property of `typeof globalThis`, so there is nothing to assign to without
// asserting a shape first. A global `.d.ts` putting `Deno` on `globalThis` would hand the name
// to every test in the suite, which is the opposite of what the architecture rule is for.
(globalThis as unknown as { Deno: { env: { get(name: string): string | undefined } } }).Deno = {
  env: { get: (name: string): string | undefined => TEST_ENV[name] },
};

/* ------------------------------------------------------------------ */
/* Fixtures                                                            */
/* ------------------------------------------------------------------ */

/** The trader every request below is made by. */
const TRADER = "11111111-1111-4111-8111-111111111111";

/** Registry ids, read off the descriptors so this file and the registry cannot drift apart. */
const MT5 = MT5_DESCRIPTOR.id;
const BINANCE = BINANCE_DESCRIPTOR.id;

/** What `storeCredential` is given to seal when the trader supplied nothing. */
const EMPTY_CREDENTIAL = JSON.stringify({});

/** AES-GCM appends a 128-bit tag, so even a two-byte plaintext seals to eighteen bytes. */
const GCM_TAG_BYTES = 16;

/**
 * An `ActionContext` assembled from the doubles, cast once at the boundary.
 *
 * The same construction `tests/security/tenancy-boundary.test.ts` uses, and cast for the same
 * reason: `RuntimeContext` names a `Repo` and an `IntegrationsConfig`, the double satisfies
 * the first structurally, and this path reads exactly one field of the second. Supplying a
 * whole `IntegrationsConfig` would mean inventing a Supabase URL and a service-role key to
 * test a path that touches neither.
 */
const contextFor = (
  body: Record<string, unknown>,
  parts: { repo: InMemoryRepo; transport: FakeTransport },
): ActionContext =>
  ({
    caller: { userId: TRADER },
    // The only field of the config this path reads. MetaTrader declares `serverSecrets: []`,
    // so `withServerSecrets` returns the trader's fields untouched without looking inside.
    config: { serverSecrets: {} },
    repo: parts.repo,
    log: fakeLogger(),
    transportFor: () => parts.transport,
    body,
  }) as unknown as ActionContext;

interface Connected {
  result: ConnectResult;
  repo: InMemoryRepo;
  transport: FakeTransport;
}

/** One credential-less MetaTrader connect, with the store and the transport it ran against. */
const connectMetaTrader = async (): Promise<Connected> => {
  const repo = inMemoryRepo();
  const transport = fakeTransport();
  const result = await connectAction(
    contextFor({ providerId: MT5, credentials: {} }, { repo, transport }),
  );
  return { result, repo, transport };
};

/** The kind and message of whatever a call threw, or a failure saying it threw nothing. */
const refusalOf = async (
  call: () => Promise<unknown>,
): Promise<{ kind: string; message: string }> => {
  try {
    await call();
  } catch (error: unknown) {
    return {
      kind: isIntegrationError(error) ? error.kind : `not an IntegrationError: ${typeof error}`,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  throw new Error(
    "The call was expected to be refused and was not, so there is nothing to compare.",
  );
};

/**
 * The label of the first field a descriptor insists on.
 *
 * Read off the descriptor rather than retyped here, because what is being pinned is that the
 * refusal names the field the trader has to fill in — not that Binance happens to call it
 * "API key" this month. The fallback is a sentence no error message could contain, so a
 * descriptor that stopped requiring anything fails the assertion instead of quietly
 * satisfying it.
 */
const firstRequiredLabel = (descriptor: ProviderDescriptor): string => {
  const [field] = descriptor.authFields.filter((candidate) => candidate.required);
  return field?.label ?? "this descriptor requires no field, so the contrast proves nothing";
};

/* ------------------------------------------------------------------ */
/* Connecting a provider whose credential is a connector, not a key    */
/* ------------------------------------------------------------------ */

describe("connect, for a provider whose auth kind is a connector", () => {
  test("accepts an empty credential and reports the connection verified", async () => {
    const { result } = await connectMetaTrader();

    expect(result.verified).toBe(true);
    expect(result.connectionId).not.toBe("");
  });

  test("carries the connector's single warning through to the browser", async () => {
    const { result } = await connectMetaTrader();

    // Exactly one, because the count is the assertion: a second warning here would mean the
    // adapter had started reporting something the connect screen has nowhere to put.
    expect(result.warnings).toHaveLength(1);

    // Substrings rather than the whole sentence. The wording is copy and will be edited; what
    // must survive an edit is that the trader is told to install the connector and to pair it
    // with the code they are about to be shown.
    const [warning = ""] = result.warnings;
    expect(warning).toContain("install the FortaFlow connector");
    expect(warning).toContain("pair it with the code on the next screen");
  });

  test("stores the connection as connected, with no account rows behind it", async () => {
    const { result, repo } = await connectMetaTrader();

    const rows = repo.rows(TABLES.connections);
    expect(rows).toHaveLength(1);

    const [connection] = rows;
    expect(connection?.["id"]).toBe(result.connectionId);
    expect(connection?.["provider_id"]).toBe(MT5);
    // `connected`, not `pending`. `persist` inserts `pending` and promotes at the end, and
    // this is the only provider that gets there having written nothing in between.
    expect(connection?.["status"]).toBe("connected");

    // Zero accounts, and that is the supported case rather than a gap: accounts appear when
    // the connector pushes one, which happens through `connector/ingest.ts` and not here.
    expect(repo.count(TABLES.accounts)).toBe(0);
    expect(repo.count(TABLES.accounts, { connection_id: result.connectionId })).toBe(0);
    expect(result.accounts).toEqual([]);
  });

  test("seals a credential row anyway, so no connection is stored without one", async () => {
    const { result, repo } = await connectMetaTrader();

    const rows = repo.rows(TABLES.credentials);
    expect(rows).toHaveLength(1);

    const [credential] = rows;
    expect(credential?.["connection_id"]).toBe(result.connectionId);

    // All three columns, because a row present but unopenable is the same failure as a row
    // missing: the connection reads as connected and every sync fails on `auth`.
    const ciphertext = String(credential?.["ciphertext"] ?? "");
    expect(ciphertext).not.toBe("");
    expect(String(credential?.["iv"] ?? "")).not.toBe("");
    expect(String(credential?.["key_version"] ?? "")).not.toBe("");

    // Decoded, because base64 hides the question being asked. `{}` encodes to `e30=`, which
    // contains neither brace — so a plaintext stored verbatim would pass a check on the
    // encoded form and only fails this one.
    const decoded = atob(ciphertext);
    expect(decoded).not.toContain(EMPTY_CREDENTIAL);
    expect(decoded.length).toBeGreaterThanOrEqual(EMPTY_CREDENTIAL.length + GCM_TAG_BYTES);
  });

  test("calls no vendor in order to connect", async () => {
    const { transport } = await connectMetaTrader();

    expect(transport.callCount).toBe(0);
    expect(transport.requests).toEqual([]);
  });
});

/* ------------------------------------------------------------------ */
/* The control: the empty credential is checked, not waved through     */
/* ------------------------------------------------------------------ */

describe("an empty credential passes because the descriptor asks for nothing", () => {
  test("the two descriptors really do differ in what they demand", () => {
    // The premise of the contrast, asserted rather than assumed. If MetaTrader ever grew a
    // field, or Binance lost its required ones, every assertion below would still pass while
    // proving something else entirely.
    expect(MT5_DESCRIPTOR.authFields).toEqual([]);
    expect(BINANCE_DESCRIPTOR.authFields.some((field) => field.required)).toBe(true);
  });

  test("the same empty credential is refused by a provider that needs fields", async () => {
    const repo = inMemoryRepo();
    const transport = fakeTransport();

    const failure = await refusalOf(() =>
      connectAction(contextFor({ providerId: BINANCE, credentials: {} }, { repo, transport })),
    );

    expect(failure.kind).toBe("badRequest");
    expect(failure.message).toContain(BINANCE_DESCRIPTOR.name);
    expect(failure.message).toContain(firstRequiredLabel(BINANCE_DESCRIPTOR));

    // Refused before anything was written, which is the other half of what `connect`
    // promises: a credential the descriptor rejects means nothing happened.
    expect(repo.rows(TABLES.connections)).toEqual([]);
    expect(repo.rows(TABLES.credentials)).toEqual([]);
    expect(transport.callCount).toBe(0);
  });

  test("a body carrying no credentials key at all is refused, connector or not", async () => {
    // Not the same case as an empty object, and worth keeping distinct: `{}` is a trader who
    // legitimately has nothing to type, while an absent key is a caller who never asked the
    // question. `requireCredentials` separates them and this pins that it still does.
    const failure = await refusalOf(() =>
      connectAction(
        contextFor({ providerId: MT5 }, { repo: inMemoryRepo(), transport: fakeTransport() }),
      ),
    );

    expect(failure.kind).toBe("badRequest");
    expect(failure.message).toContain("credentials");
  });
});

/* ------------------------------------------------------------------ */
/* The adapter under the action, read directly                         */
/* ------------------------------------------------------------------ */

describe("the connector adapter's verify, asserted directly rather than through connect", () => {
  /**
   * Built through `mt5Module.create` — the same factory `providers/index.ts` calls, and the
   * same one `validateModule` constructs against an inert context at boot — and handed the
   * standard doubles, which `AdapterContext` is documented to accept by spread.
   *
   * What is in that context cannot change the answer: the constructor assigns it to a private
   * field and immediately `void`s it, because the shared `AdapterFactory` signature supplies
   * one to every provider and this is the provider with nothing to do with it. Which is
   * exactly why the return value is worth asserting here. It is a constant, and a constant is
   * what gets edited without anything being run — the four tests above would all still pass
   * if `ok` flipped to `false`, if the permissions turned into a plausible-looking default, or
   * if `serverTimeSkewMs` became zero, because `connectAction` reads none of those fields.
   */
  const verifyMetaTrader = () => mt5Module.create(testContext()).verify();

  test("answers ok, with no accounts and exactly one warning", async () => {
    const result = await verifyMetaTrader();

    // `true` for a connection nothing has paired with yet, which the method's own comment
    // argues at length: there is no credential to be wrong, so yes-with-a-warning is the
    // honest answer, and `ok: false` would have been a field no caller consults dressed as a
    // state. Pinned here because `connect` answers a hardcoded `verified: true` either way.
    expect(result.ok).toBe(true);
    expect(result.accounts).toEqual([]);
    expect(result.warnings).toHaveLength(1);
  });

  test("claims no measurement it has not taken", async () => {
    const result = await verifyMetaTrader();

    // Null in both, and not interchangeable with a default. A skew of zero is a measurement
    // asserting the two clocks agree, and a provider name would be a broker nobody has
    // spoken to — both would render as fact in the UI.
    expect(result.providerName).toBe(null);
    expect(result.serverTimeSkewMs).toBe(null);

    // The whole object, not a field of it: `KeyPermissions` has exactly these six members, so
    // a seventh appearing without a decision about what it should say here fails this.
    expect(result.permissions).toEqual({
      // `read: false` with `introspected: false` is one fact stated twice — no terminal has
      // reported, so nothing has been observed.
      read: false,
      // The member that matters, and the reason a whole-object comparison is worth the noise.
      // `null` is "cannot tell", and it must never collapse into the `false` beneath it: the
      // descriptor's read-only limitation is about what FortaFlow will do, not about what the
      // trader's account is permitted to do.
      trade: null,
      // False as a fact rather than an absence of one. A terminal cannot move money, so there
      // is no permission here that pairing could later turn on.
      withdraw: false,
      transfer: false,
      scopes: [],
      introspected: false,
    });
  });

  test("does not throw, which is what keeps a new connection out of the error state", async () => {
    // The `verify` action turns a throw into `status: "error"` with the message stored on the
    // row. Unpaired is the normal first moment of every MetaTrader connection, so throwing
    // would make the only route to connecting one an error the trader has to clear first.
    await expect(verifyMetaTrader()).resolves.toBeDefined();
  });
});
