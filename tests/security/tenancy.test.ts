/**
 * §11, tested rather than argued: "A user must never be able to access another user's
 * connections, accounts, trades, balances, positions, credentials, synchronization data."
 *
 * TWO LAYERS, BECAUSE EITHER ONE ALONE IS A BREACH
 *
 * Layer one is RLS, which protects requests carrying the publishable key — every read the
 * browser makes. It is declared in `supabase/migrations/0008_integrations.sql` and asserted
 * here by reading that file, because a policy is a fact about the database rather than
 * about any TypeScript module, and Docker is not installed on the development machine so
 * the policies cannot be executed locally. `tests/sql/rls.sql` executes them against
 * staging; this file is what runs on every commit. The two are complementary: SQL proves
 * the policies behave, this proves they exist on every table and only where intended.
 *
 * Layer two is the service role, which bypasses RLS entirely. An Edge Function holding the
 * secret key has no policy standing between it and every trader's rows, so the only guard
 * is an explicit `user_id` filter on every query. That is what `ScopedRepo` exists to make
 * unforgettable, and what the second half of this file exercises.
 *
 * WHY EVERY TABLE IS LISTED OUT
 *
 * The value of these tests is catching the one table where somebody forgot a policy. A
 * representative sample cannot do that by construction: the table that was forgotten is
 * precisely the one not in the sample. So every table is named, and the list is asserted to
 * be complete against the migration rather than trusted.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { inMemoryRepo, seedTwoTenants } from "../support/repo.ts";

/** The migration is the source of truth for layer one. Read once. */
const MIGRATION = readFileSync(
  new URL("../../supabase/migrations/0008_integrations.sql", import.meta.url),
  "utf8",
);

/**
 * Each thing §11 names, and the tables that hold it.
 *
 * Written as the specification's own words on the left so that a reviewer can check the
 * mapping against the sentence rather than against a schema. "Trades" is three tables
 * because a trade is an order, its fills, and the money that moved — leaving any one of
 * them unprotected leaks the trade.
 */
const SECTION_11 = {
  connections: ["provider_connections"],
  accounts: ["provider_accounts"],
  trades: ["provider_orders", "provider_executions", "provider_transactions"],
  balances: ["provider_balances"],
  positions: ["provider_positions"],
  credentials: ["provider_credentials"],
  "synchronization data": ["provider_sync_jobs", "provider_sync_cursors"],
} as const;

/**
 * `provider_instruments` is not named by §11 but is covered anyway.
 *
 * It carries the symbols an account actually traded, which is a position disclosure by
 * another route: knowing that a trader holds instruments in a niche market is most of
 * knowing their book. It is user-scoped in the schema, so it is tested like the rest.
 */
const ALSO_SCOPED = ["provider_instruments"] as const;

const ALL_TABLES: readonly string[] = [
  ...Object.values(SECTION_11).flat(),
  ...ALSO_SCOPED,
];

/** The one table no client role may reach at all, by policy and by design. */
const DENY_ALL = "provider_credentials";

/** Every table a client may read its own rows from — that is, all of them but one. */
const CLIENT_READABLE = ALL_TABLES.filter((table) => table !== DENY_ALL);

/* ------------------------------------------------------------------ */
/* Layer one: what the migration declares                              */
/* ------------------------------------------------------------------ */

/**
 * The migration with its comments removed, quote-aware.
 *
 * Necessary rather than fussy. The file explains each policy in prose above it, and a
 * sentence like "-- there is no insert policy here" would otherwise be read by the
 * assertions below as an insert policy. Stripping naively would be the opposite mistake:
 * `--` can appear inside a quoted string, and cutting there would truncate a real
 * statement. Comment characters are blanked rather than deleted so offsets do not move.
 */
const stripSqlComments = (text: string): string => {
  const out = text.split("");
  let quote: string | null = null;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] as string;
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    if (char === "-" && text[i + 1] === "-") {
      while (i < text.length && text[i] !== "\n") {
        out[i] = " ";
        i += 1;
      }
    }
  }
  return out.join("");
};

const SQL = stripSqlComments(MIGRATION);

interface Policy {
  readonly name: string;
  readonly command: string;
  readonly body: string;
}

const policiesFor = (table: string): Policy[] => {
  const pattern = new RegExp(
    `create\\s+policy\\s+"([^"]+)"\\s+on\\s+public\\.${table}\\s+for\\s+(\\w+)([^;]*);`,
    "gi",
  );
  const found: Policy[] = [];
  for (const match of SQL.matchAll(pattern)) {
    found.push({
      name: match[1] ?? "",
      command: (match[2] ?? "").toLowerCase(),
      body: match[3] ?? "",
    });
  }
  return found;
};

const rlsEnabledTables = (): string[] =>
  [...SQL.matchAll(/alter\s+table\s+public\.(\w+)\s+enable\s+row\s+level\s+security/gi)]
    .map((match) => match[1] ?? "");

describe("§11 layer one: row-level security, as the migration declares it", () => {
  test("the list of tables this file guards is the whole set the schema protects", () => {
    // The completeness assertion, and the reason the rest can be trusted. A twelfth
    // user-scoped table added next month is invisible to every per-table test below,
    // because those iterate over this file's own list. This one iterates over the
    // migration instead, so the new table shows up here as a name nobody guarded.
    expect([...rlsEnabledTables()].sort()).toEqual([...ALL_TABLES].sort());
  });

  for (const [thing, tables] of Object.entries(SECTION_11)) {
    for (const table of tables) {
      test(`${thing}: ${table} has row-level security enabled`, () => {
        // Enabling RLS is the load-bearing step; policies are refinements of it. A table
        // with policies and RLS never enabled is world-readable, and no policy audit
        // catches it because the policies all look correct.
        expect(rlsEnabledTables()).toContain(table);
      });
    }
  }

  for (const table of ALSO_SCOPED) {
    test(`${table} has row-level security enabled`, () => {
      expect(rlsEnabledTables()).toContain(table);
    });
  }

  for (const table of CLIENT_READABLE) {
    test(`${table} lets a client read only rows where user_id is its own`, () => {
      const policies = policiesFor(table);
      expect(policies.map((policy) => policy.command)).toEqual(["select"]);

      // The comparison itself, not merely that some `using` clause exists. `using (true)`
      // is a policy, satisfies "has a policy", and protects nothing.
      const body = policies[0]?.body.replace(/\s+/g, " ") ?? "";
      expect(body).toContain("auth.uid()");
      expect(body).toContain("user_id");
    });

    test(`${table} gives the client no write of any kind`, () => {
      // Every row in these tables is written by the sync engine under the service role
      // from what the provider reported. A client write could only ever be fiction, and
      // an `insert` policy without a `with check` would let that fiction carry another
      // trader's user_id.
      const writes = policiesFor(table)
        .filter((policy) => policy.command !== "select")
        .map((policy) => `${policy.command} ("${policy.name}")`);
      expect(writes).toEqual([]);
    });
  }
});

describe("§11 layer one: credentials are unreachable by any client role", () => {
  test("provider_credentials has row-level security enabled and not one policy", () => {
    // Deny-all is expressed as RLS on with nothing permitted, which is easy to mistake for
    // an oversight — "this table has no policies, let me add one" is a well-meaning fix that
    // hands every sealed credential to any request bearing the publishable key. This test is
    // what should fail when somebody tries, which is why it asserts the absence rather than
    // trusting it. The service role bypasses RLS and is how `connect` and the sync worker
    // reach the row; nothing else needs to.
    expect(rlsEnabledTables()).toContain(DENY_ALL);
    expect(policiesFor(DENY_ALL)).toEqual([]);
  });

  test("key_version is stored, constrained, and has no default", () => {
    // The rotation design lives or dies on this column. A default would let a row be
    // written without saying which key sealed it, and `open()` would then have to try every
    // key in the ring on every read — which is the decryption-oracle shape rotation exists
    // to avoid, and would also make "how many rows still hold the outgoing key" unanswerable
    // and so rotation uncompletable. The check matches `fingerprint()` in `core/crypto.ts`
    // exactly: twelve lowercase hex characters.
    const column = /key_version\s+text\s+not\s+null([^,]*)/i.exec(SQL)?.[1] ?? "";
    expect(column).not.toContain("default");
    expect(column.replace(/\s+/g, " ")).toContain("[0-9a-f]{12}");
  });
});

describe("§11 layer one: provider_connections is readable but not writable", () => {
  // The regression test for a narrowing that already happened. The policy was `for all
  // using (auth.uid() = user_id)`, which let the browser create its own connection rows:
  // ownership was correct, so nothing leaked, but a client could write a row with
  // `status = 'connected'` that never went through `connect`. No credential was ever sealed,
  // the sync worker then claims jobs for a connection it cannot open, and the trader sees a
  // venue they never linked. Narrowed to `for select`; 0008 documents why at line 964.
  for (const command of ["insert", "update", "delete", "all"]) {
    test(`a client-role ${command.toUpperCase()} on provider_connections is refused`, () => {
      const offenders = policiesFor("provider_connections")
        .filter((policy) => policy.command === command)
        .map((policy) => `"${policy.name}"`);
      expect(offenders).toEqual([]);
    });
  }

  test("a client-role SELECT of its own rows is still permitted", () => {
    // The over-block direction. A table nobody can read is not secure, it is broken, and it
    // would be found by a trader whose connection list renders empty.
    expect(policiesFor("provider_connections").map((policy) => policy.command)).toEqual([
      "select",
    ]);
  });
});

/* ------------------------------------------------------------------ */
/* Layer two: the service role, where RLS is not there to help         */
/* ------------------------------------------------------------------ */

/**
 * One row per tenant in every table, which is what makes the three outcomes
 * distinguishable: 1 is correct, 2 is a leak, 0 is an over-block. A test that seeded only
 * the other tenant's row would read a leak and a correct result identically.
 */
const seedEveryTable = (repo: ReturnType<typeof inMemoryRepo>) => {
  const ids = seedTwoTenants(repo);
  for (const table of ALL_TABLES) {
    if (table === "provider_connections") continue; // seedTwoTenants already did this one
    repo.seed(table, [
      { id: `${table}-a`, user_id: ids.alice, connection_id: ids.aliceConnection, marker: "alice" },
      { id: `${table}-b`, user_id: ids.bob, connection_id: ids.bobConnection, marker: "bob" },
    ]);
  }
  return ids;
};

describe("§11 layer two: a scoped handle cannot reach another user's rows", () => {
  for (const [thing, tables] of Object.entries(SECTION_11)) {
    for (const table of tables) {
      test(`${thing}: ${table} shows alice hers and bob his, and never the other's`, async () => {
        const repo = inMemoryRepo();
        const ids = seedEveryTable(repo);

        const hers = await repo.scoped(ids.alice).select(table);
        expect(hers).toHaveLength(1);
        expect(hers[0]?.["user_id"]).toBe(ids.alice);

        const his = await repo.scoped(ids.bob).select(table);
        expect(his).toHaveLength(1);
        expect(his[0]?.["user_id"]).toBe(ids.bob);

        // The count is asserted separately from the select because it is a separate query
        // against the real database — `select("*", { count: "exact", head: true })` — and a
        // scope missing from one of the two is a leak in whichever the reconciler uses.
        expect(await repo.scoped(ids.alice).count(table)).toBe(1);

        // Nothing above needed the service role. A request path that reaches for it has
        // stepped outside RLS, and this is the assertion that notices.
        expect(repo.serviceCalls).toBe(0);
      });
    }
  }

  for (const table of ALSO_SCOPED) {
    test(`${table} shows alice hers and bob his, and never the other's`, async () => {
      const repo = inMemoryRepo();
      const ids = seedEveryTable(repo);
      expect(await repo.scoped(ids.alice).select(table)).toHaveLength(1);
      expect(await repo.scoped(ids.bob).count(table)).toBe(1);
      expect(repo.serviceCalls).toBe(0);
    });
  }
});

describe("§11 layer two: a scoped handle cannot write another user's rows", () => {
  for (const table of ALL_TABLES) {
    test(`${table}: an unfiltered update or delete reaches only the caller's own row`, async () => {
      const repo = inMemoryRepo();
      const ids = seedEveryTable(repo);

      // No `where` at all, which is the shape a handler takes when it means "all of them".
      // Under the service role that sentence means every trader on the platform.
      expect(await repo.scoped(ids.alice).update(table, {}, { marker: "touched" })).toBe(1);
      expect(repo.count(table, { marker: "touched" })).toBe(1);
      expect(repo.count(table, { user_id: ids.bob, marker: "touched" })).toBe(0);

      expect(await repo.scoped(ids.alice).delete(table, {})).toBe(1);
      expect(repo.count(table)).toBe(1);
      expect(repo.count(table, { user_id: ids.bob })).toBe(1);

      expect(repo.serviceCalls).toBe(0);
    });

    test(`${table}: a filter naming another user is refused, not obeyed`, async () => {
      const repo = inMemoryRepo();
      const ids = seedEveryTable(repo);
      const alice = repo.scoped(ids.alice);

      // The breach this replaced was one spread operator: the scope was merged first and the
      // caller's `where` second, so a `user_id` in the caller's filter overrode the tenancy
      // filter and the handle whose whole job is to make this impossible permitted it. A
      // handler builds a filter like this when it reads an id out of the request body.
      await expect(alice.select(table, { user_id: ids.bob })).rejects.toThrow(/user/);
      await expect(alice.count(table, { user_id: ids.bob })).rejects.toThrow(/user/);
      await expect(alice.update(table, { user_id: ids.bob }, { marker: "x" })).rejects.toThrow();
      await expect(alice.delete(table, { user_id: ids.bob })).rejects.toThrow();

      // Refused means refused: nothing moved.
      expect(repo.count(table, { user_id: ids.bob })).toBe(1);
      expect(repo.count(table, { marker: "x" })).toBe(0);
      expect(repo.count(table)).toBe(2);
    });

    test(`${table}: a row body cannot claim another user's id`, async () => {
      const repo = inMemoryRepo();
      const ids = seedEveryTable(repo);
      const alice = repo.scoped(ids.alice);

      // An untrusted request body reaching straight through the seam. Planting a row on
      // another trader is a breach even though nothing was read: their dashboard shows a
      // position they never held, and the sync engine will try to reconcile it.
      await expect(alice.insert(table, { user_id: ids.bob, marker: "planted" })).rejects.toThrow();
      await expect(
        alice.upsert(table, [{ id: "planted", user_id: ids.bob }], ["id"]),
      ).rejects.toThrow();

      // Giving a row away is the same breach in the other direction, and it leaves no trace
      // in the filter — only in the patch.
      await expect(alice.update(table, {}, { user_id: ids.bob })).rejects.toThrow();

      expect(repo.count(table, { marker: "planted" })).toBe(0);
      expect(repo.count(table, { user_id: ids.bob })).toBe(1);
    });
  }
});

describe("§11 layer two: the escape hatch is visible when it is used", () => {
  test("an empty user id is refused rather than treated as a scope", async () => {
    const repo = inMemoryRepo();
    seedEveryTable(repo);
    // The empty string is what a handler ends up with when it reads the id from an absent
    // header or an unverified body. Left unchecked it produces a filter of `user_id = ''`,
    // which matches nothing — a silent empty dashboard rather than an error, and the bug
    // then gets "fixed" by removing the filter.
    expect(() => repo.scoped("")).toThrow(/verified JWT/);
  });

  test("the service handle sees every tenant, which is why it must be asked for by name", async () => {
    const repo = inMemoryRepo();
    seedEveryTable(repo);

    // Not a defect — the worker tick has to claim jobs across users, and RLS is bypassed by
    // the secret key whether or not anybody planned for it. What matters is that reaching
    // for it is deliberate, recorded, and countable, so a request-path test can assert
    // `serviceCalls === 0` and a review can see every place the tenancy filter is absent.
    expect(() => repo.service("")).toThrow(/reason/);

    const worker = repo.service("the cross-user queue tick");
    expect(await worker.count("provider_orders")).toBe(2);
    expect(repo.serviceCalls).toBe(1);
    expect(repo.operations).toContain("service(the cross-user queue tick)");
  });

  test("the service handle applies no scope, so an unfiltered delete is unbounded", async () => {
    const repo = inMemoryRepo();
    seedEveryTable(repo);
    // Pinned deliberately. This is the blast radius of one forgotten `.eq("user_id", …)` in
    // a service-role handler: every trader's rows, in one statement, with no error. It is
    // also why `withScope` throws on a mismatch only for scoped handles — the service handle
    // has no tenant to compare against, so nothing here can be checked automatically and the
    // filter has to come from the caller.
    expect(await repo.service("proving the hazard").delete("provider_orders", {})).toBe(2);
  });
});
