/** 0033: what the outside places say about the history, before a deletion may start. */
import { describe, expect, test } from "bun:test";
import {
  chainOf,
  checkHistory,
  historyProblems,
  missingNumbers,
  type History,
  type Receipt,
} from "../../../supabase/functions/account-data/history.ts";
import {
  Conflict,
  markerName,
  markerOf,
  recordOf,
  saveEverywhere,
  type DeletionRecord,
  type RecordStore,
} from "../../../supabase/functions/account-data/records.ts";
import { memoryStore } from "../../db/memory-store.ts";

async function deletions(count: number, who = "a"): Promise<Receipt[]> {
  const made: Receipt[] = [];
  for (let no = 1; no <= count; no += 1) {
    const receipt: Receipt = {
      id: `${who}${no}`,
      subject_digest: who.repeat(64),
      status: "completed",
      deletion_no: no,
      deleting_at: `2026-01-0${no}T00:00:00.000Z`,
      finished_at: `2026-01-0${no}T00:00:01.000Z`,
      previous_chain: made.at(-1)?.["chain"] ?? null,
      record_places: [],
    };
    made.push({ ...receipt, chain: await chainOf(receipt as unknown as DeletionRecord) });
  }
  return made;
}
/** A database with these receipts, and stores that have what `has` says. */
async function world(receipts: Receipt[], has: Receipt[][]) {
  const kept = has.map(() => new Map<string, string>());
  const stores = kept.map((map) => memoryStore(map));
  for (const [i, list] of has.entries()) {
    for (const receipt of list) {
      await saveEverywhere([stores[i]!], recordOf(receipt));
      const here = receipts.find((r) => r["id"] === receipt["id"]);
      (here?.["record_places"] as string[] | undefined)?.push(stores[i]!.name);
    }
  }
  const history: History = {
    numbered: async (no) => receipts.find((r) => r["deletion_no"] === no) ?? null,
    last: async () => Math.max(0, ...receipts.map((r) => Number(r["deletion_no"]))),
    settled: (r) => r["finished_at"] !== null,
    confirmed: async (receipt, places) =>
      void (receipt["record_places"] as string[]).push(...places),
  };
  return { history, kept, stores };
}
const down: RecordStore = {
  name: "down",
  read: () => Promise.reject(new Error("down")),
  save: () => Promise.reject(new Error("down")),
};
const says = (text: string): RecordStore => ({ ...memoryStore(), read: async () => text });

describe("before a deletion starts", () => {
  test("a whole history, and no history, are fine", async () => {
    const all = await deletions(3);
    const w = await world(all, [all, all]);
    await checkHistory(w.history, w.stores);
    const none = await world([], [[], []]);
    await checkHistory(none.history, none.stores);
  });

  test("the database went back: any one place that knows more stops it", async () => {
    const all = await deletions(4);
    for (const has of [
      [all, all],
      [all, all.slice(0, 2)],
      [all.slice(0, 2), all.slice(0, 2), all],
    ]) {
      const w = await world(all.slice(0, 2), has);
      await expect(checkHistory(w.history, w.stores)).rejects.toBeInstanceOf(Conflict);
    }
    // Right down to an empty database.
    const w = await world([], [all, all]);
    await expect(checkHistory(w.history, w.stores)).rejects.toBeInstanceOf(Conflict);
    // The next number was never recorded, and the one after it was.
    const hole = await world(all.slice(0, 2), [[...all.slice(0, 2), all[3]!], all.slice(0, 2)]);
    await expect(checkHistory(hole.history, hole.stores)).rejects.toBeInstanceOf(Conflict);
  });

  test("the database went back and went on: the same number means somebody else", async () => {
    const [real, other] = [await deletions(3), await deletions(3, "b")];
    const w = await world([...real.slice(0, 2), { ...other[2]!, record_places: [] }], [real, real]);
    await expect(checkHistory(w.history, w.stores)).rejects.toBeInstanceOf(Conflict);
  });

  test("a place that lost what it had confirmed stops it; one that was down, or is new, is filled", async () => {
    const all = await deletions(3);
    const w = await world(all, [all, all]);
    w.kept[1]!.clear();
    await expect(checkHistory(w.history, w.stores)).rejects.toThrow(/no longer has deletion 3/);

    const late = await world(await deletions(3), [all, all.slice(0, 1)]);
    await checkHistory(late.history, late.stores);
    for (const receipt of all)
      expect(late.kept[1]!.get(markerName(Number(receipt["deletion_no"])))).toBe(
        markerOf(recordOf(receipt)),
      );
    // Once filled it has confirmed, so losing it again is noticed.
    late.kept[1]!.clear();
    await expect(checkHistory(late.history, late.stores)).rejects.toBeInstanceOf(Conflict);
  });

  test("two places must answer, and with three any one may be down or damaged", async () => {
    const all = await deletions(2);
    const w = await world(all, [all, all]);
    const [one, two] = w.stores as [RecordStore, RecordStore];
    for (const bad of [down, says("{}"), says("<html>")]) {
      const error = await checkHistory(w.history, [one, bad]).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(Conflict);
      await checkHistory(w.history, [one, bad, two]);
    }
    // But a third that tells another story is not outvoted.
    const liar = says(markerOf(recordOf((await deletions(1, "c"))[0]!)));
    await expect(checkHistory(w.history, [one, two, liar])).rejects.toBeInstanceOf(Conflict);
    await expect(checkHistory(w.history, [down, down, liar])).rejects.toBeInstanceOf(Conflict);
  });

  test("another person's deletion that starts meanwhile is no contradiction", async () => {
    const all = await deletions(3);
    const w = await world(all, [all, all]);
    let asked = 0;
    // The first question was answered just before the third deletion began.
    const history = { ...w.history, last: async () => (asked++ === 0 ? 2 : 3) };
    await checkHistory(history, w.stores);
  });
});

describe("the links between records", () => {
  const records = async (n: number) => (await deletions(n)).map(recordOf);
  test("a whole history, or a part of one, has no problem", async () => {
    const all = await records(4);
    expect(await historyProblems(all)).toEqual([]);
    expect(await historyProblems(all.slice(1, 3).reverse())).toEqual([]);
    expect(missingNumbers([all[0]!, all[3]!])).toEqual([2, 3]);
    expect(missingNumbers([])).toEqual([]);
  });

  test("a change of who, when, which or what came before is found", async () => {
    for (const change of [
      { subject_digest: "f".repeat(64) },
      { deleting_at: "2026-01-02T00:00:00.001Z" },
      { id: "x" },
      { previous_chain: "0".repeat(64) },
    ]) {
      const all = await records(3);
      all[1] = { ...all[1]!, ...change } as DeletionRecord;
      expect((await historyProblems(all)).map((p) => p.problem)).toContain("record_changed");
      // With a chain that fits again, the next one no longer does.
      all[1] = { ...all[1]!, chain: await chainOf(all[1]!) };
      expect(await historyProblems(all)).toContainEqual({ no: 3, problem: "chain_broken" });
    }
  });

  test("one made up, one used twice, and one without a link are found", async () => {
    const [all, other] = [await records(3), (await deletions(3, "b")).map(recordOf)];
    expect(await historyProblems([...all, other[2]!])).toContainEqual({
      no: 3,
      problem: "number_used_twice",
    });
    const { chain: _, ...bare } = all[2]!;
    expect(await historyProblems([all[0]!, all[1]!, bare as DeletionRecord])).toEqual([
      { no: 3, problem: "record_not_linked" },
    ]);
    const first = { ...all[0]!, previous_chain: "0".repeat(64) } as DeletionRecord;
    first["chain"] = await chainOf(first);
    expect(await historyProblems([first])).toEqual([{ no: 1, problem: "chain_broken" }]);
  });

  test("NOT found by the links alone: all of it rewritten. The last code, written down, differs", async () => {
    const [real, rewritten] = [await records(3), (await deletions(3, "b")).map(recordOf)];
    expect(await historyProblems(rewritten)).toEqual([]);
    expect(rewritten[2]!["chain"]).not.toBe(real[2]!["chain"]);
    // Nor does it cover how a deletion ended: that is what a checkpoint is for.
    const other = [{ ...real[0]!, status: "blocked" } as DeletionRecord, real[1]!, real[2]!];
    expect(await historyProblems(other)).toEqual([]);
  });
});
