import { describe, expect, test } from "bun:test";
import { readAllRows } from "../../src/lib/journalAttribution/readAll";

const table = Array.from({ length: 2500 }, (_, i) => ({ id: String(i).padStart(5, "0") }));
/** A server that answers with at most `cap` rows and does not say it cut anything. */
const capped = (cap: number, rows = table) => {
  let calls = 0;
  return {
    page: async (after: string | null) => {
      calls += 1;
      return rows.filter((r) => after === null || r.id > after).slice(0, cap);
    },
    calls: () => calls,
  };
};

describe("readAllRows", () => {
  test.each([1000, 300, 2500, 5000])(
    "returns every row once with a server cap of %i",
    async (cap) => {
      expect(await readAllRows(capped(cap).page)).toEqual(table);
    },
  );

  test("a full last page is followed by one more read, not taken as the end", async () => {
    const server = capped(1000, table.slice(0, 1000));
    expect(await readAllRows(server.page)).toHaveLength(1000);
    expect(server.calls()).toBe(2);
  });

  test("an empty table is empty, and a failed page fails the whole read", async () => {
    expect(await readAllRows(capped(1000, []).page)).toEqual([]);
    const page = async (after: string | null) => {
      if (after) throw new Error("page 2 failed");
      return table.slice(0, 1000);
    };
    await expect(readAllRows(page)).rejects.toThrow("page 2 failed");
  });

  test("pages that do not advance are refused instead of looping", async () => {
    await expect(readAllRows(async () => table.slice(0, 10))).rejects.toThrow("ordered by id");
  });
});
