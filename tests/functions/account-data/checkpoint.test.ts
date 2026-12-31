/** A checkpoint shows what two agreeing record stores cannot: that both were changed. */
import { describe, expect, test } from "bun:test";
import {
  compareWith,
  fingerprintOf,
  openCheckpoint,
  writeCheckpoint,
} from "../../../scripts/ops/deletion-checkpoint.ts";
import {
  recordName,
  recordOf,
  recordText,
} from "../../../supabase/functions/account-data/records.ts";

type State = "started" | "completed" | "incomplete" | "blocked";
const file = async (n: number, status: State, change: object = {}) => {
  const record = recordOf({
    id: `r${n}`,
    subject_digest: String(n).repeat(64),
    status,
    deletion_no: n,
    ...change,
  });
  return [recordName(record), await recordText(record)] as const;
};
const three = async () =>
  new Map(
    await Promise.all(
      [1, 2, 3].flatMap((n) => [file(n, "started"), file(n, "completed")] as const),
    ),
  );
const known = async (files: Map<string, string>) => {
  const text = writeCheckpoint({
    project: "p.test",
    made_at: "2026-12-24T00:00:00.000Z",
    previous: null,
    records: Object.fromEntries(files),
  });
  return { text, print: fingerprintOf(text), checkpoint: JSON.parse(text) };
};
const clean = { missing: [], changed: [], newer: [] };

describe("against a checkpoint", () => {
  test("the same records, in any order, are the same", async () => {
    const files = await three();
    const { checkpoint } = await known(files);
    expect(compareWith(checkpoint, new Map([...files].reverse()))).toEqual(clean);
    expect((await known(new Map([...files].reverse()))).text).toBe((await known(files)).text);
  });

  test("the latest records gone from both stores", async () => {
    const files = await three();
    const { checkpoint } = await known(files);
    files.delete("r3.started.json");
    files.delete("r3.completed.json");
    // Numbers cannot show this: 1 and 2 have no gap.
    expect(compareWith(checkpoint, files).missing).toEqual([
      "r3.completed.json",
      "r3.started.json",
    ]);
    expect(compareWith(checkpoint, new Map()).missing).toHaveLength(6);
  });

  test("the same change made in both, with a right checksum", async () => {
    for (const change of [
      { subject_digest: "f".repeat(64) }, // the person is no longer looked for
      { status: "blocked" }, // as if it had never happened
      { deletion_no: 9 },
    ]) {
      const files = await three();
      const { checkpoint } = await known(files);
      const [, text] = await file(2, "completed", change);
      files.set("r2.completed.json", text);
      expect(compareWith(checkpoint, files).changed).toEqual(["r2.completed.json"]);
    }
  });

  test("a finished deletion replaced by a refused one", async () => {
    const files = await three();
    const { checkpoint } = await known(files);
    files.delete("r2.completed.json");
    files.set(...(await file(2, "blocked")));
    expect(compareWith(checkpoint, files)).toMatchObject({
      missing: ["r2.completed.json"],
      newer: ["r2.blocked.json"],
    });
  });

  test("a made-up record is one too many, never silently accepted", async () => {
    const files = await three();
    const { checkpoint } = await known(files);
    files.set(...(await file(4, "completed")));
    expect(compareWith(checkpoint, files)).toEqual({ ...clean, newer: ["r4.completed.json"] });
  });

  test("rebuilt from the database, a store has only the last state, and that is enough", async () => {
    const files = await three();
    const { checkpoint } = await known(files);
    const last = new Map([...files].filter(([name]) => name.includes("completed")));
    expect(compareWith(checkpoint, last)).toEqual(clean);
    // One that was running when the checkpoint was made, and has finished since.
    const running = await known(new Map([await file(5, "started")]));
    expect(compareWith(running.checkpoint, new Map([await file(5, "completed")]))).toEqual({
      ...clean,
      newer: ["r5.completed.json"],
    });
    // The same number and receipt, and another person.
    const swapped = new Map([await file(5, "completed", { subject_digest: "a".repeat(64) })]);
    expect(compareWith(running.checkpoint, swapped).missing).toEqual(["r5.started.json"]);
  });
});

describe("the checkpoint itself", () => {
  test("opens only with its own fingerprint, however that was written down", async () => {
    const { text, print } = await known(await three());
    const spaced = print.toUpperCase().match(/.{8}/g)!.join(" ");
    expect(Object.keys((await openCheckpoint(text, spaced, "p.test")).records)).toHaveLength(6);
    await expect(openCheckpoint(text, print, "other.test")).rejects.toThrow("is for p.test");
    await expect(openCheckpoint(`${text} `, print)).rejects.toThrow("fingerprint");
    await expect(openCheckpoint(text, print.slice(0, 32))).rejects.toThrow("fingerprint");
    await expect(openCheckpoint(text, "")).rejects.toThrow("fingerprint");
  });

  test("an older one put back does not match the newest fingerprint", async () => {
    const files = await three();
    const old = await known(new Map([...files].slice(0, 4)));
    const latest = await known(files);
    await expect(openCheckpoint(old.text, latest.print)).rejects.toThrow("fingerprint");
  });

  test("it holds nothing the records do not hold", async () => {
    const { checkpoint } = await known(await three());
    expect(Object.keys(checkpoint).sort()).toEqual([
      "made_at",
      "previous",
      "project",
      "records",
      "version",
    ]);
  });
});
