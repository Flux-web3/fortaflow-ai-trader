/** What the function believes of the witness: signed checkpoints, and the notes since (witness.ts). */
import { describe, expect, test } from "bun:test";
import { custodian } from "../../../scripts/e2e/test-witness.ts";
import { chainOf } from "../../../supabase/functions/account-data/history.ts";
import {
  Conflict,
  markerName,
  markerOf,
  recordOf,
  type RecordStore,
} from "../../../supabase/functions/account-data/records.ts";
import {
  checkWitness,
  readSeal,
  readSeals,
  sha256,
  Unproven,
  witnessFrom,
  type Seal,
  type SealedHistory,
} from "../../../supabase/functions/account-data/witness.ts";

const PROJECT = "p.test";
const HOUR = 3_600_000;

function memory(name: string) {
  const files = new Map<string, string>();
  const state = { up: true };
  const store: RecordStore = {
    name,
    read: async (file) => {
      if (!state.up) throw new Error("down");
      return files.get(file) ?? null;
    },
    save: async (file, text) => {
      if (!state.up) throw new Error("down");
      if (files.has(file) && files.get(file) !== text) throw new Conflict(`${file} differs`);
      files.set(file, text);
    },
  };
  return { files, state, store };
}

/** `count` deletions in the database, both stores and the witness, and a seal of the first `sealed`. */
async function world(count = 3, sealed = 2) {
  const by = custodian(PROJECT);
  const rows: Record<string, unknown>[] = [];
  let before: string | null = null;
  for (let no = 1; no <= count; no += 1) {
    const row: Record<string, unknown> = {
      id: `r${no}`,
      subject_digest: String(no).repeat(64),
      status: "completed",
      deletion_no: no,
      deleting_at: "2026-01-01T00:00:00.000Z",
      previous_chain: before,
    };
    row["chain"] = await chainOf(recordOf(row));
    before = row["chain"] as string;
    rows.push(row);
  }
  const [one, two, witness] = [memory("one"), memory("two"), memory("witness")];
  for (const row of rows)
    for (const place of [one, two, witness])
      place.files.set(markerName(Number(row["deletion_no"])), markerOf(recordOf(row)));
  const lastOf = (no: number) => (no === 0 ? null : { no, chain: String(rows[no - 1]!["chain"]) });
  const seal = (change: Partial<Seal> = {}) =>
    by.seal({ deletions: sealed, last: lastOf(sealed), ...change });
  witness.files.set(...seal());
  const state = { problems: 0, seen: null as { no: number; fingerprint: string } | null };
  const history: SealedHistory = {
    numbered: async (no) => rows.find((r) => r["deletion_no"] === no) ?? null,
    last: async () => Math.max(0, ...rows.map((r) => Number(r["deletion_no"]))),
    settled: () => true,
    confirmed: async () => {},
    sealSeen: async () => state.seen,
    sawSeal: async (_key, { no }, fingerprint) => {
      state.seen = { no, fingerprint };
    },
    countTo: async (no) => rows.filter((r) => Number(r["deletion_no"]) <= no).length,
    problems: async () => state.problems,
  };
  const check = (now = Date.now(), key = by.key) =>
    checkWitness(
      history,
      { store: witness.store, key, project: PROJECT, maxAgeHours: 24 },
      [one.store, two.store],
      now,
    );
  return { by, rows, one, two, witness, state, seal, check, lastOf };
}
const outcome = (what: Promise<unknown>) =>
  what.then(
    () => "confirmed",
    (error: unknown) =>
      error instanceof Conflict ? "conflict" : error instanceof Unproven ? "unproven" : "failed",
  );

describe("the witness", () => {
  test("confirms a history that fits, and remembers the checkpoint", async () => {
    const w = await world();
    expect(await outcome(w.check())).toBe("confirmed");
    expect(w.state.seen).toEqual({
      no: 1,
      fingerprint: await sha256(w.witness.files.get("seal-1.json")!),
    });
    expect(await outcome(w.check())).toBe("confirmed");
    const empty = await world(0, 0);
    expect(await outcome(empty.check())).toBe("confirmed");
  });

  type World = Awaited<ReturnType<typeof world>>;
  const chained = async (w: World, count: number, change: Partial<Seal> = {}) => {
    for (let no = 2; no <= count; no += 1) {
      const previous = await sha256(w.witness.files.get(`seal-${no - 1}.json`)!);
      w.witness.files.set(...w.seal({ no, previous, ...(no === count ? change : {}) }));
    }
  };
  const cases: [string, (w: World) => unknown, string][] = [
    ["no checkpoint at all", (w) => w.witness.files.delete("seal-1.json"), "unproven"],
    ["twenty-five checkpoints in a row", (w) => chained(w, 25), "confirmed"],
    [
      "one in the middle missing",
      async (w) => {
        await chained(w, 25);
        w.witness.files.delete("seal-12.json");
      },
      "conflict",
    ],
    [
      "the first ones missing",
      async (w) => {
        await chained(w, 3);
        w.witness.files.delete("seal-1.json");
      },
      "conflict",
    ],
    [
      "one that names another before it",
      (w) => chained(w, 2, { previous: "0".repeat(64) }),
      "conflict",
    ],
    [
      "an earlier one exchanged for another that is signed too",
      async (w) => {
        await chained(w, 3);
        w.witness.files.set(...w.seal({ checkpoint: "e".repeat(64) }));
      },
      "conflict",
    ],
    [
      "for another database",
      (w) => w.witness.files.set(...w.seal({ project: "q.test" })),
      "conflict",
    ],
    [
      "signed by somebody else",
      (w) => w.witness.files.set(...custodian(PROJECT).seal({ deletions: 2, last: w.lastOf(2) })),
      "conflict",
    ],
    ["damaged", (w) => w.witness.files.set("seal-1.json", "{"), "failed"],
    ["witness down", (w) => (w.witness.state.up = false), "failed"],
    [
      "the last deletion lost everywhere since",
      (w) => {
        w.rows.pop();
        for (const place of [w.one, w.two]) place.files.delete("no-3.json");
      },
      "conflict",
    ],
    [
      "a signed deletion lost everywhere, notes too",
      (w) => {
        w.rows.length = 1;
        for (const place of [w.one, w.two, w.witness])
          for (const no of [2, 3]) place.files.delete(`no-${no}.json`);
      },
      "conflict",
    ],
    [
      "all of them lost everywhere",
      (w) => {
        w.rows.length = 0;
        for (const place of [w.one, w.two, w.witness])
          for (const no of [1, 2, 3]) place.files.delete(`no-${no}.json`);
      },
      "conflict",
    ],
    ["an early one lost from the database", (w) => w.rows.shift(), "conflict"],
    ["a signed one rewritten", (w) => (w.rows[1]!["chain"] = "f".repeat(64)), "conflict"],
    ["a store without the signed one", (w) => w.two.files.delete("no-2.json"), "conflict"],
    ["a store that is down", (w) => (w.two.state.up = false), "confirmed"],
    ["the database's own links do not fit", (w) => (w.state.problems = 1), "conflict"],
    [
      "the witness has a deletion that nobody else has",
      (w) => w.witness.files.set("no-4.json", w.witness.files.get("no-3.json")!),
      "conflict",
    ],
    [
      "an older checkpoint than one seen before",
      (w) => (w.state.seen = { no: 2, fingerprint: "a".repeat(64) }),
      "conflict",
    ],
    [
      "another first checkpoint than the one seen before",
      (w) => (w.state.seen = { no: 1, fingerprint: "a".repeat(64) }),
      "conflict",
    ],
  ];
  test.each(cases)("%s", async (_what, change, expected) => {
    const w = await world();
    await change(w);
    expect(await outcome(w.check())).toBe(expected);
    if (expected !== "confirmed")
      expect(w.state.seen?.fingerprint).not.toBe(
        await sha256(w.witness.files.get("seal-1.json") ?? ""),
      );
  });

  test("the age counts from when the checkpoint was read, to the limit and no further", async () => {
    const w = await world();
    const made = Date.parse(
      readSeal("seal-1.json", w.witness.files.get("seal-1.json")!).seal.made_at,
    );
    expect(await outcome(w.check(made + 24 * HOUR))).toBe("confirmed");
    expect(await outcome(w.check(made + 24 * HOUR + 1))).toBe("unproven");
    expect(await outcome(w.check(made - 5 * 60_000))).toBe("confirmed");
    expect(await outcome(w.check(made - 5 * 60_000 - 1))).toBe("unproven");
    // Old and wrong: the worse news.
    w.rows.shift();
    expect(await outcome(w.check(made + 999 * HOUR))).toBe("conflict");
  });

  test("a new key covers what the old one signed", async () => {
    const w = await world();
    const next = custodian(PROJECT);
    const previous = await sha256(w.witness.files.get("seal-1.json")!);
    w.witness.files.set(...next.seal({ no: 2, previous, deletions: 3, last: w.lastOf(3) }));
    expect(await outcome(w.check())).toBe("conflict");
    expect(await outcome(w.check(Date.now(), next.key))).toBe("confirmed");
  });

  test("a place that has an answer to everything is not believed", async () => {
    const { by } = await world();
    const all: RecordStore = { name: "x", read: async () => by.seal()[1], save: async () => {} };
    expect(readSeals(all)).rejects.toThrow("an answer to everything");
  });
});

test("a seal is read in one spelling only", async () => {
  const { witness } = await world();
  const text = witness.files.get("seal-1.json")!;
  expect(readSeal("seal-1.json", text).seal.deletions).toBe(2);
  for (const other of [
    ` ${text}`,
    text.replace('"version":1', '"version":2'),
    text.replace('"no":1', '"no":1.0'),
    text.replace('{"seal":{', '{"seal":{"more":1,'),
    text.replace('"previous":null', `"previous":"${"a".repeat(64)}"`),
    text.replace('"deletions":2', '"deletions":-2.5'),
    text.replace(/"last":\{[^}]*\}/, '"last":null'),
    text.replace(/"signature":"./, '"signature":"'),
  ])
    expect(() => readSeal("seal-1.json", other)).toThrow();
  expect(() => readSeal("seal-2.json", text)).toThrow();
});

describe("the settings", () => {
  const place = (n: number) => ({
    url: `https://${n}.test`,
    token: `token-${n}-`.padEnd(32, "x"),
    provider: `p${n}`,
    administrator: `a${n}`,
    location: `l${n}`,
  });
  const key = custodian(PROJECT).key;
  const read = (witness: unknown, hours: string | undefined = "168") =>
    witnessFrom(
      {
        stores: JSON.stringify([place(1), place(2)]),
        witness: witness === undefined ? undefined : JSON.stringify(witness),
        hours,
      },
      "https://p.test",
      "service",
    );
  test("whole and apart from every store", () => {
    expect(read({ ...place(3), key })).toMatchObject({ key, project: "p.test", maxAgeHours: 168 });
    for (const same of ["url", "token", "provider", "administrator", "location"] as const)
      expect(() => read({ ...place(3), key, [same]: place(2)[same] })).toThrow();
    for (const wrong of [
      undefined,
      null,
      [],
      {},
      place(3),
      { ...place(3), key: "x" },
      { ...place(3), key, url: "https://p.test" },
    ])
      expect(() => read(wrong)).toThrow();
  });
  test("no limit is assumed", () => {
    for (const hours of [undefined, "", "0", "745", "1.5", "-1", "24h", "1e2", " 24"])
      expect(() =>
        witnessFrom(
          {
            stores: JSON.stringify([place(1), place(2)]),
            witness: JSON.stringify({ ...place(3), key }),
            hours,
          },
          "https://p.test",
          "service",
        ),
      ).toThrow("must be a whole number");
  });
});
