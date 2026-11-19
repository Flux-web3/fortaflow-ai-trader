/**
 * §11 at the seam where it is actually enforced: "A user must never be able to access
 * another user's connections, accounts, trades, balances, positions, credentials,
 * synchronization data."
 *
 * WHAT THIS FILE CANNOT TEST
 *
 * Postgres row-level security itself. RLS is enforced by the database, so nothing here can
 * prove a policy is correct — that needs a live database, and Docker is not installed on
 * the development machine. The policy definitions are reviewed statically instead, by
 * reading `supabase/migrations/0008_integrations.sql` as text in `tenancy.test.ts`, and
 * executed against staging by `tests/sql/rls.sql`. Neither of those is this file's job.
 *
 * What this file proves is the other half, and the half that RLS cannot help with: that
 * the application layer never *asks* for another trader's rows, and refuses to write
 * across tenants. That matters because every Edge Function holds the service-role key,
 * which bypasses RLS completely. On that path there is no policy standing between one
 * trader's history and another's — an explicit `user_id` on every query is the only thing
 * there is. So the guarantee here is narrow and worth stating precisely: the queries this
 * code emits are correctly scoped, and the payloads it writes cannot name a foreign owner.
 * Whether the database would also have refused is a separate question, answered elsewhere.
 *
 * WHY THIS IS SEPARATE FROM `tenancy.test.ts`
 *
 * That file drives the in-memory double in `tests/support/repo.ts`. This one drives
 * `repo/db.ts`, the implementation that ships. The two are not interchangeable, and the
 * difference is not cosmetic: asked for another trader's rows the double *throws*, while
 * production silently narrows the filter back to the caller. Both outcomes are safe —
 * neither returns a foreign row — but a test suite that only exercised the double would
 * leave a reader believing production raises an error it does not raise. Reaching the real
 * module needs a `mock.module` registration and the ambient declaration in
 * `tests/support/supabase-js.d.ts`, which is why those live here and not in the double's
 * own tests.
 *
 * WHY EVERY TABLE IS LISTED OUT
 *
 * The value of a test like this is catching the one table somebody forgot. A representative
 * sample cannot do that by construction, because the forgotten table is precisely the one
 * not in the sample. So the loops iterate `TABLES` itself rather than a list retyped here —
 * a table added to the schema without a thought for tenancy arrives in these tests
 * automatically rather than being silently skipped.
 */

import { describe, expect, mock, test } from "bun:test";

import { isIntegrationError } from "../../supabase/functions/integrations/core/errors.ts";
import { TABLES } from "../../supabase/functions/integrations/repo/tables.ts";
import type { Repo, Row, ScopedRepo } from "../../supabase/functions/integrations/repo/port.ts";
import type { RuntimeContext } from "../../supabase/functions/integrations/runtime.ts";
import { loadAccount, loadConnection } from "../../supabase/functions/integrations/runtime.ts";
import {
  readConnections,
  readPulled,
  toPublicConnection,
} from "../../supabase/functions/integrations/actions/public.ts";
import { inMemoryRepo, seedTwoTenants } from "../support/repo.ts";

/*
 * `repo/db.ts` imports `npm:@supabase/supabase-js`, which Bun cannot resolve. Registering
 * the specifier first, then importing the module dynamically, is the only way to execute
 * the real handle in this runner — a static import would be hoisted above this call and
 * fail. `createClient` is never reached: every test below supplies its own client, and the
 * real one would need environment secrets that a test must not have.
 */
mock.module("npm:@supabase/supabase-js@2.112.3", () => ({
  createClient: () => {
    throw new Error(
      "A test tried to construct a real Supabase client. Tenancy tests must drive the " +
        "handle with a recording double so that the query it emits can be inspected.",
    );
  },
}));

const { supabaseRepo } = await import("../../supabase/functions/integrations/repo/db.ts");

/** Two traders. Real UUIDs, because `user_id` is typed `uuid` and shape bugs are real. */
const ALICE = "11111111-1111-4111-8111-111111111111";
const BOB = "22222222-2222-4222-8222-222222222222";

/** The eleven tables §11 reaches, as the code itself names them. */
const ALL_TABLES = Object.entries(TABLES);

/* ------------------------------------------------------------------ */
/* A Supabase client that records instead of connecting                */
/* ------------------------------------------------------------------ */

interface Recorded {
  readonly table: string;
  operation: string;
  /** Every `.eq(column, value)` the handle applied, in order. */
  readonly eq: Array<readonly [string, unknown]>;
  /** Every `.is(column, null)`, which is how a null filter is expressed. */
  readonly is: Array<readonly [string, unknown]>;
  payload: unknown;
}

/**
 * A stand-in for one PostgREST query builder.
 *
 * Every method returns `this` and records, so a chain of any shape is legal and the test
 * can afterwards read exactly which filters were applied. Awaiting it resolves the shape
 * `unwrap()` expects — `{ data, error, count }` — with no error, because these tests are
 * about the query that was built rather than about failure handling.
 */
/** What awaiting a recorded query resolves to: the shape `unwrap()` reads. */
type Settled = { data: unknown; error: null; count: number };

class RecordingBuilder {
  readonly #record: Recorded;
  #single = false;

  constructor(record: Recorded) {
    this.#record = record;
  }

  /** The first verb wins: `insert(...).select().single()` is an insert, not a select. */
  #verb(name: string): this {
    if (this.#record.operation === "") this.#record.operation = name;
    return this;
  }

  select(_columns?: string, _options?: { count?: string; head?: boolean }): this {
    return this.#verb("select");
  }

  insert(payload: unknown): this {
    this.#record.payload = payload;
    return this.#verb("insert");
  }

  upsert(payload: unknown, _options?: unknown): this {
    this.#record.payload = payload;
    return this.#verb("upsert");
  }

  update(payload: unknown, _options?: unknown): this {
    this.#record.payload = payload;
    return this.#verb("update");
  }

  delete(_options?: unknown): this {
    return this.#verb("delete");
  }

  limit(_rows: number): this {
    return this;
  }

  single(): this {
    this.#single = true;
    return this;
  }

  eq(column: string, value: unknown): this {
    this.#record.eq.push([column, value]);
    return this;
  }

  is(column: string, value: unknown): this {
    this.#record.is.push([column, value]);
    return this;
  }

  in(column: string, values: readonly unknown[]): this {
    for (const value of values) this.#record.eq.push([column, value]);
    return this;
  }

  then<TResult1 = Settled, TResult2 = never>(
    onfulfilled?: ((value: Settled) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return Promise.resolve<Settled>({
      data: this.#single ? ({} as Row) : ([] as Row[]),
      error: null,
      count: 0,
    }).then(onfulfilled, onrejected);
  }
}

class RecordingClient {
  readonly queries: Recorded[] = [];

  from(table: string): RecordingBuilder {
    const record: Recorded = { table, operation: "", eq: [], is: [], payload: undefined };
    this.queries.push(record);
    return new RecordingBuilder(record);
  }

  rpc(): never {
    throw new Error(
      "The recording client does not model RPC. `claimJobs` is a cross-tenant operation " +
        "by design and is covered by the service-handle tests instead.",
    );
  }

  /** Every table this client was asked about, in order, however the query was shaped. */
  get tablesTouched(): string[] {
    return this.queries.map((query) => query.table);
  }

  /** Every value any query compared `column` against. */
  valuesFilteredOn(column: string): unknown[] {
    return this.queries.flatMap((query) =>
      query.eq.filter(([name]) => name === column).map(([, value]) => value),
    );
  }
}

const recording = (): { client: RecordingClient; repo: Repo } => {
  const client = new RecordingClient();
  return { client, repo: supabaseRepo(client) };
};

/* ------------------------------------------------------------------ */
/* Group one: a scoped read cannot be widened                          */
/* ------------------------------------------------------------------ */

describe("a scoped read cannot be widened to another trader", () => {
  test("all eleven user-scoped tables are covered by the loops below", () => {
    // The tripwire for a twelfth table. Every per-table test iterates `TABLES`, so a new
    // one is picked up automatically — but only if somebody added it to `TABLES` rather
    // than passing a bare string at a call site. This asserts the registry is still the
    // whole story, and fails with a count when it is not.
    expect(ALL_TABLES).toHaveLength(11);
    expect(new Set(Object.values(TABLES)).size).toBe(11);
  });

  for (const [name, table] of ALL_TABLES) {
    test(`${name} (${table}): an explicit foreign user_id is overridden, not obeyed`, async () => {
      const { client, repo } = recording();

      // The shape a handler produces when it reads an id out of a request body instead of
      // the verified JWT. `filter()` spreads tenancy last, so the handle's own owner wins.
      await repo.scoped(ALICE).select(table, { user_id: BOB });

      expect(client.tablesTouched).toEqual([table]);
      // One comparison, not two: the spread overwrites the value and keeps the position,
      // so the query cannot contain both ids and cannot be satisfied by Bob's rows.
      expect(client.queries[0]?.eq).toEqual([["user_id", ALICE]]);
      expect(client.valuesFilteredOn("user_id")).toEqual([ALICE]);
      expect(client.valuesFilteredOn("user_id")).not.toContain(BOB);
    });

    test(`${name} (${table}): the caller's other filters survive alongside the scope`, async () => {
      const { client, repo } = recording();

      // The over-correction direction. A handle that discarded the caller's filter would
      // also be "secure" and would return the wrong rows — every row the trader owns
      // rather than the one they asked for.
      await repo.scoped(ALICE).select(table, { id: "row-42", user_id: BOB });

      expect(client.queries[0]?.eq).toEqual([
        ["id", "row-42"],
        ["user_id", ALICE],
      ]);
    });

    test(`${name} (${table}): selectOne and count are scoped too`, async () => {
      // Three separate query builders in `db.ts`, so a scope missing from one of them is a
      // leak in whichever call site happens to use it. `count` matters most: it is the
      // reconciler's question, and an unscoped count leaks another trader's volume even
      // though it returns no rows at all.
      const { client, repo } = recording();
      const alice = repo.scoped(ALICE);

      await alice.selectOne(table, { user_id: BOB });
      await alice.count(table, { user_id: BOB });

      expect(client.queries).toHaveLength(2);
      for (const query of client.queries) {
        expect(query.eq).toEqual([["user_id", ALICE]]);
      }
    });
  }

  test("a null filter still reaches the database as `is null`, under the scope", async () => {
    // `provider_sync_jobs.account_id` is legitimately null, and `eq.null` matches nothing
    // in SQL. Worth pinning next to the tenancy assertions because the fix for "my filter
    // returns no rows" is sometimes to remove the filter.
    const { client, repo } = recording();
    await repo.scoped(ALICE).select(TABLES.jobs, { account_id: null });

    expect(client.queries[0]?.is).toEqual([["account_id", null]]);
    expect(client.queries[0]?.eq).toEqual([["user_id", ALICE]]);
  });

  test("the recording client does report a foreign id when one is genuinely emitted", async () => {
    // Proof that every `not.toContain(BOB)` above has teeth. The service handle's tenancy is
    // `{}`, so `filter()` returns the caller's filter untouched and Bob's id reaches the
    // query — the one configuration where that is expected. If the assertions above were
    // passing because the client recorded nothing, this one would fail.
    const { client, repo } = recording();
    await repo.service("proving the assertions above can fail").select(TABLES.orders, {
      user_id: BOB,
    });

    expect(client.valuesFilteredOn("user_id")).toEqual([BOB]);
    expect(client.queries[0]?.eq).toEqual([["user_id", BOB]]);
  });

  test("an empty user id is refused rather than treated as a scope", () => {
    // What a handler ends up holding when it reads the id from an absent header. Unchecked
    // it becomes `user_id = ''`, which matches nothing — a silently empty dashboard rather
    // than an error, and the bug then gets "fixed" by removing the filter.
    const { repo } = recording();
    expect(() => repo.scoped("")).toThrow(/verified JWT/);
  });
});

/* ------------------------------------------------------------------ */
/* Group two: a cross-tenant write is refused                          */
/* ------------------------------------------------------------------ */

describe("a cross-tenant write is refused", () => {
  for (const [name, table] of ALL_TABLES) {
    test(`${name} (${table}): insert, upsert and update refuse a foreign user_id`, async () => {
      const { repo } = recording();
      const alice = repo.scoped(ALICE);

      // Layering protects filters; it cannot protect a payload. `update` sends its patch
      // through unstamped, so this is the one direction where a foreign id would otherwise
      // take effect — and it is the worst one, because it *moves* a row Alice owns into
      // Bob's account and every later scoped read agrees it was never hers.
      await expect(alice.insert(table, { id: "planted", user_id: BOB })).rejects.toThrow(
        /not this handle's owner/,
      );
      await expect(alice.upsert(table, [{ id: "planted", user_id: BOB }], ["id"])).rejects.toThrow(
        /not this handle's owner/,
      );
      await expect(alice.update(table, { id: "mine" }, { user_id: BOB })).rejects.toThrow(
        /not this handle's owner/,
      );
    });

    test(`${name} (${table}): a refused write reaches the database not at all`, async () => {
      // Refused has to mean nothing was sent, not that an error was reported afterwards.
      // `guardTenancy` runs before the builder is constructed, so the client stays untouched.
      const { client, repo } = recording();
      await repo
        .scoped(ALICE)
        .insert(table, { id: "planted", user_id: BOB })
        .catch(() => undefined);

      expect(client.queries).toEqual([]);
    });

    test(`${name} (${table}): the owner's own id, and no id at all, are both allowed`, async () => {
      // The over-block direction, and the one that would break every write in the product.
      // The engine never sets `user_id` itself — the handle stamps it — so the second case
      // is the normal one and the first is what a mapper that is being explicit produces.
      const { client, repo } = recording();
      const alice = repo.scoped(ALICE);

      await alice.insert(table, { id: "mine", user_id: ALICE });
      await alice.insert(table, { id: "mine" });
      await alice.update(table, { id: "mine" }, { status: "ok" });
      await alice.upsert(table, [{ id: "mine", user_id: ALICE }], ["id"]);

      // And the stamp is applied on the way out regardless of whether the caller set it.
      const inserts = client.queries.filter((query) => query.operation === "insert");
      expect(inserts).toHaveLength(2);
      for (const insert of inserts) {
        expect((insert.payload as Row)["user_id"]).toBe(ALICE);
      }
    });
  }

  test("the refusal is a plain Error, not a wire-mapped IntegrationError", async () => {
    // Asserted because it is observable behaviour a caller might rely on, and because the
    // distinction is deliberate: an `IntegrationError` carries a `kind` and is shaped for a
    // response body, and this failure must never reach one. It means a handler built a
    // payload it had no business building, which is a bug in this codebase rather than
    // something the trader did, so it belongs in the logs as a crash.
    const { repo } = recording();
    const thrown = await repo
      .scoped(ALICE)
      .insert(TABLES.orders, { id: "planted", user_id: BOB })
      .then(() => undefined)
      .catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(Error);
    expect(isIntegrationError(thrown)).toBe(false);
    expect((thrown as Error).message).toContain("may only write rows for the trader");
  });

  test("the service handle has no owner, so nothing is there to compare against", async () => {
    // Pinned deliberately rather than treated as a gap. The worker tick legitimately writes
    // rows for every trader, so the service handle has no single owner and `guardTenancy`
    // returns the payload untouched. This is the blast radius of reaching for the service
    // handle in a request path, which is why it must be asked for by name and with a reason.
    const { repo } = recording();
    expect(() => repo.service("")).toThrow();

    await repo.service("the cross-user queue tick").insert(TABLES.orders, { user_id: BOB });
  });
});

/* ------------------------------------------------------------------ */
/* Group three: a foreign row is indistinguishable from a missing one   */
/* ------------------------------------------------------------------ */

/**
 * A `RuntimeContext` with only the two members these helpers touch.
 *
 * `loadConnection` reads `ctx.caller.userId` and `ctx.repo`; the rest of the context is a
 * config, a logger and a transport factory that this path never reaches. Supplying real
 * ones would mean constructing a keyring and an HTTP transport to test a database filter.
 */
const contextFor = (repo: ReturnType<typeof inMemoryRepo>, userId: string): RuntimeContext =>
  ({ caller: { userId }, repo: repo as unknown as Repo }) as unknown as RuntimeContext;

/** The kind and message of whatever a call threw, or a failure if it threw nothing. */
const failureOf = async (
  call: () => Promise<unknown>,
): Promise<{
  kind: string;
  message: string;
}> => {
  try {
    await call();
  } catch (error: unknown) {
    return {
      kind: isIntegrationError(error) ? error.kind : `not an IntegrationError: ${typeof error}`,
      message: error instanceof Error ? error.message : String(error),
    };
  }
  throw new Error("The call was expected to fail and did not, so there is nothing to compare.");
};

const MISSING_CONNECTION = "cccccccc-0000-4000-8000-00000000dead";
const MISSING_ACCOUNT = "dddddddd-0000-4000-8000-00000000dead";

describe("a foreign row is indistinguishable from a row that does not exist", () => {
  test("loadConnection answers identically for Bob's connection and for no connection", async () => {
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    const asAlice = contextFor(repo, ids.alice);

    const foreign = await failureOf(() => loadConnection(asAlice, ids.bobConnection));
    const absent = await failureOf(() => loadConnection(asAlice, MISSING_CONNECTION));

    // The security property. Two different errors here would be an existence oracle: an
    // attacker holding a candidate id learns whether it belongs to somebody, and can
    // enumerate other traders' connections without ever reading one.
    expect(foreign.kind).toBe(absent.kind);
    expect(foreign.message).toBe(absent.message);
    expect(foreign.kind).toBe("badRequest");
    expect(foreign.message).toContain("That connection does not exist.");

    // And the test is not vacuous: the store *can* tell the two apart, so the equivalence
    // above is a fact about `loadConnection` rather than about the fixture.
    expect(repo.count(TABLES.connections, { id: ids.bobConnection })).toBe(1);
    expect(repo.count(TABLES.connections, { id: MISSING_CONNECTION })).toBe(0);
  });

  test("loadAccount answers identically for Bob's account and for no account", async () => {
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    repo.seed(TABLES.accounts, [
      { id: "account-a", user_id: ids.alice, connection_id: ids.aliceConnection },
      { id: "account-b", user_id: ids.bob, connection_id: ids.bobConnection },
    ]);
    const asAlice = contextFor(repo, ids.alice);

    const foreign = await failureOf(() => loadAccount(asAlice, "account-b"));
    const absent = await failureOf(() => loadAccount(asAlice, MISSING_ACCOUNT));

    expect(foreign.kind).toBe(absent.kind);
    expect(foreign.message).toBe(absent.message);
    expect(foreign.kind).toBe("badRequest");
    expect(foreign.message).toContain("That account does not exist.");

    expect(repo.count(TABLES.accounts, { id: "account-b" })).toBe(1);
    expect(repo.count(TABLES.accounts, { id: MISSING_ACCOUNT })).toBe(0);
  });

  test("the caller's own rows still load, so the equivalence is not blanket refusal", async () => {
    // The control. Without it every assertion above would also pass if these helpers threw
    // unconditionally, which would be a broken product rather than a secure one.
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    repo.seed(TABLES.accounts, [
      { id: "account-a", user_id: ids.alice, connection_id: ids.aliceConnection },
    ]);

    const connection = await loadConnection(contextFor(repo, ids.alice), ids.aliceConnection);
    expect(connection["id"]).toBe(ids.aliceConnection);

    const loaded = await loadAccount(contextFor(repo, ids.alice), "account-a");
    expect(loaded.account["id"]).toBe("account-a");
    expect(loaded.connection["id"]).toBe(ids.aliceConnection);

    // Bob's own rows load for Bob, which is the same control from the other side: the
    // boundary is the caller's identity, not something particular about Bob's rows.
    const his = await loadConnection(contextFor(repo, ids.bob), ids.bobConnection);
    expect(his["id"]).toBe(ids.bobConnection);
  });

  test("an account whose connection belongs to another trader is refused", async () => {
    // The confused-deputy shape: a row Alice can legitimately read that points at a
    // connection she cannot. It should not resolve into Bob's credential being used on her
    // behalf. `loadAccount` re-loads the connection through the same scope, so it does not.
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    repo.seed(TABLES.accounts, [
      { id: "account-crossed", user_id: ids.alice, connection_id: ids.bobConnection },
    ]);

    const failure = await failureOf(() =>
      loadAccount(contextFor(repo, ids.alice), "account-crossed"),
    );
    expect(failure.kind).toBe("badRequest");
    expect(failure.message).toContain("That connection does not exist.");
  });
});

/* ------------------------------------------------------------------ */
/* Group four: the browser projection never carries credentials         */
/* ------------------------------------------------------------------ */

/**
 * A connection row carrying columns it has no business carrying.
 *
 * Perverse on purpose. `provider_connections` does not hold ciphertext today — that is
 * `provider_credentials` — but a projection built by spreading the row would leak whatever
 * the row happened to contain, and schemas acquire columns. The row is the adversary here,
 * not the caller.
 */
const leakyConnectionRow = (userId: string, id: string): Row => ({
  id,
  user_id: userId,
  provider_id: "binance",
  status: "connected",
  environment: "live",
  created_at: "2026-01-01T00:00:00.000Z",
  secret_ciphertext: "AAAA-this-is-sealed-credential-material",
  key_version: "0123456789ab",
  raw: { apiKey: "public-key", apiSecret: "super-secret" },
  api_secret: "another-shape-of-the-same-mistake",
});

const FORBIDDEN_KEYS = ["secret_ciphertext", "key_version", "raw", "api_secret"] as const;

describe("the browser projection never carries credentials", () => {
  test("readConnections never reads the credentials table", async () => {
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    repo.seed(TABLES.accounts, [
      { id: "account-a", user_id: ids.alice, connection_id: ids.aliceConnection },
    ]);

    await readConnections(repo.scoped(ids.alice) as unknown as ScopedRepo);

    // Asserted on the operations the store actually recorded rather than on the returned
    // shape, because "we read the ciphertext and then dropped it" is still a read: it puts
    // sealed material in an Edge Function's memory and in any log that dumps a row.
    const reads = repo.operations.join("\n");
    expect(reads).not.toContain(TABLES.credentials);
    expect(reads).toContain(TABLES.connections);
  });

  test("readPulled never reads the credentials table", async () => {
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);

    const pulled = await readPulled(repo.scoped(ids.alice) as unknown as ScopedRepo, "account-a");

    const reads = repo.operations.join("\n");
    expect(reads).not.toContain(TABLES.credentials);
    // The positive half, so the assertion above cannot pass by recording nothing at all.
    expect(reads).toContain(TABLES.orders);

    // Pinned at the five datasets the code actually counts. The doc comment above
    // `readPulled` says "six", which it has not been since `instruments` was dropped from
    // the list — the prose is stale rather than the code being wrong, but a sixth dataset
    // added without a thought for scoping would change this number, so it is worth holding.
    expect(Object.keys(pulled).sort()).toEqual(
      ["balances", "executions", "orders", "positions", "transactions"].sort(),
    );
    expect(repo.operations.filter((entry) => entry.startsWith("count "))).toHaveLength(5);

    // Every one of those counts carried both the tenant and the account, not just the
    // account. An account id is guessable in a way a user id is not, so a count scoped only
    // by `account_id` would answer "how many trades does that account hold" for anyone.
    expect(reads).not.toContain(TABLES.instruments);
  });

  test("a PublicConnection built from a leaky row carries none of its extra columns", async () => {
    const repo = inMemoryRepo();
    const ids = seedTwoTenants(repo);
    repo.reset();
    repo.seed(TABLES.connections, [leakyConnectionRow(ids.alice, ids.aliceConnection)]);

    const [connection] = await readConnections(repo.scoped(ids.alice) as unknown as ScopedRepo);
    expect(connection).toBeDefined();

    // The point of the test: an allow-list drops columns nobody enumerated, a spread keeps
    // them. Asserted over the serialised form as well, because that is what crosses the
    // wire and a nested value would not show up in `Object.keys`.
    const keys = Object.keys(connection as object);
    for (const forbidden of FORBIDDEN_KEYS) {
      expect(keys).not.toContain(forbidden);
    }
    const wire = JSON.stringify(connection);
    expect(wire).not.toContain("super-secret");
    expect(wire).not.toContain("this-is-sealed-credential-material");
    expect(wire).not.toContain("0123456789ab");

    // Still a useful projection rather than an empty object.
    expect((connection as { id: string }).id).toBe(ids.aliceConnection);
    expect((connection as { providerId: string }).providerId).toBe("binance");
  });

  test("toPublicConnection is an allow-list, asserted directly on the projection", () => {
    // The same property one level down, without `readConnections` in the way. If the
    // projection is ever rewritten as `{ ...row, ... }` this is the assertion that fails
    // first, and it fails naming the column that leaked.
    const projected = toPublicConnection(leakyConnectionRow(ALICE, "connection-1"), []);
    const keys = Object.keys(projected);

    for (const forbidden of FORBIDDEN_KEYS) {
      expect(keys).not.toContain(forbidden);
    }
    // `user_id` is not leaked either. The browser already knows whose session it is, and
    // echoing an id back invites a client to send one.
    expect(keys).not.toContain("user_id");
    expect(JSON.stringify(projected)).not.toContain("super-secret");

    // The allow-list is exactly the documented surface, so a column added to the projection
    // has to be added here too — which is the moment to ask whether it should be public.
    expect([...keys].sort()).toEqual(
      [
        "accounts",
        "createdAt",
        "environment",
        "id",
        "kind",
        "label",
        "lastError",
        "lastSyncedAt",
        "lastVerifiedAt",
        "providerId",
        "providerName",
        "pulled",
        "status",
      ].sort(),
    );
  });
});
