/**
 * SPR-08 (FFB-015): CSV source-row identity. The vectors are shared with
 * tests/sql/journal_attribution.sql E0, so the browser and the database hash the same way;
 * the database's value is the one stored. The cases below are the identity claims made in
 * docs/journal/attribution.md §CSV identity, proved on the key level.
 */
import { describe, expect, test } from "bun:test";
import {
  assignOccurrences,
  canonicalRow,
  fileSha256,
  hasSeparatorControl,
  importFingerprint,
  rowSourceHash,
  sourceKey,
} from "../../src/lib/journalAttribution/fingerprint";

describe("shared vectors with the database", () => {
  test("row hash", async () => {
    expect(await rowSourceHash(["1001", " EURUSD ", "buy\r", ""])).toBe(
      "4a7947835841d7330d5124f3a6a694da35e3b7a4499c619a5f3f96b4e9c90323",
    );
    expect(await rowSourceHash(["é", 'a"b'])).toBe(
      "c85606eb3e126d7847bf8a144ad460801126765d8111d2c542128bc9fc8e7775",
    );
  });
  test("fingerprint, with and without an override", async () => {
    expect(await importFingerprint("row|demo 1|abc", 2)).toBe(
      "b7a5fb5e07098824d5fbc5b31cdc4493103ce23250e6fe37271af1a00ad86f59",
    );
    expect(await importFingerprint("ticket|mt5 123|t1", 1, "b1")).toBe(
      "e22f1e25c2ee013a67afa1e9b006984f0375c9aa6ca797061faf6a726493b62f",
    );
  });
  test("canonical form: cell count, unit separator, record separators, edge whitespace trimmed", () => {
    expect(canonicalRow([" a ", "b\t"])).toBe("2\u001fa\u001eb");
    // The count stops ["a", ""] and ["a"] colliding.
    expect(canonicalRow(["a", ""])).not.toBe(canonicalRow(["a"]));
    expect(hasSeparatorControl(["a\u001eb"])).toBe(true);
  });
});

/** Fingerprints for a file, as the server derives them. */
async function fingerprints(
  account: string,
  rows: Array<{ n: number; cells: string[]; ticket?: string }>,
) {
  const keyed = await Promise.all(
    rows.map(async (r) => ({
      rowNumber: r.n,
      key: sourceKey(account, r.ticket ?? null, await rowSourceHash(r.cells)),
    })),
  );
  const occurrences = assignOccurrences(keyed);
  return Promise.all(keyed.map((r) => importFingerprint(r.key, occurrences.get(r.rowNumber)!)));
}

const A = ["2024-02-01 10:00", "EURUSD", "buy", "1.1", "1.2", "100"];
const B = ["2024-02-01 11:00", "GBPUSD", "sell", "1.3", "1.2", "50"];
const C = ["2024-02-05 09:00", "USDJPY", "buy", "150", "151", "70"];

describe("identity across files", () => {
  test("the same file again and a renamed copy: identical fingerprints", async () => {
    const first = await fingerprints("Demo 1", [
      { n: 2, cells: A },
      { n: 3, cells: B },
    ]);
    const again = await fingerprints("Demo 1", [
      { n: 2, cells: A },
      { n: 3, cells: B },
    ]);
    expect(again).toEqual(first);
  });
  test("reordered rows, identical rows included: the same SET of fingerprints", async () => {
    const original = await fingerprints("Demo 1", [
      { n: 2, cells: A },
      { n: 3, cells: B },
      { n: 4, cells: B },
    ]);
    const reordered = await fingerprints("Demo 1", [
      { n: 2, cells: B },
      { n: 3, cells: A },
      { n: 4, cells: B },
    ]);
    expect(new Set(reordered)).toEqual(new Set(original));
  });
  test("two identical trades in one file stay two identities", async () => {
    const [x, y] = await fingerprints("Demo 1", [
      { n: 2, cells: B },
      { n: 3, cells: B },
    ]);
    expect(x).not.toBe(y);
  });
  test("an overlapping export: only the extra identical copy and the new trade are new", async () => {
    const jan = new Set(
      await fingerprints("Demo 1", [
        { n: 2, cells: A },
        { n: 3, cells: B },
        { n: 4, cells: B },
      ]),
    );
    const feb = await fingerprints("Demo 1", [
      { n: 2, cells: B },
      { n: 3, cells: B },
      { n: 4, cells: B },
      { n: 5, cells: C },
    ]);
    expect(feb.filter((f) => !jan.has(f))).toHaveLength(2);
  });
  test("changed columns without a ticket: identity CANNOT link the rows (a decision is required)", async () => {
    const before = await fingerprints("Demo 1", [{ n: 2, cells: A }]);
    const wider = await fingerprints("Demo 1", [{ n: 2, cells: [...A, "0.00"] }]);
    expect(wider[0]).not.toBe(before[0]);
  });
  test("a ticket identifies the trade whatever else in the row changed, case and spaces included", async () => {
    const before = await fingerprints("MT5 123", [{ n: 2, cells: A, ticket: "T1" }]);
    const after = await fingerprints("mt5 123 ", [
      { n: 9, cells: [...A, "edited"], ticket: " t1 " },
    ]);
    expect(after).toEqual(before);
  });
  test("the account label namespaces tickets and rows", async () => {
    expect(await fingerprints("MT5 123", [{ n: 2, cells: A, ticket: "T1" }])).not.toEqual(
      await fingerprints("MT5 999", [{ n: 2, cells: A, ticket: "T1" }]),
    );
  });
});

test("file hash is of the bytes, not the name", async () => {
  const bytes = new TextEncoder().encode("a,b\n1,2\n");
  // Independently: printf 'a,b\n1,2\n' | sha256sum
  expect(await fileSha256(bytes)).toBe(
    "492d5ea496056f1a6a6592241032fab764c321596317930b4fa0e1e8bc3b7470",
  );
  expect(await fileSha256(bytes)).not.toBe(
    await fileSha256(new TextEncoder().encode("a,b\n1,3\n")),
  );
});
