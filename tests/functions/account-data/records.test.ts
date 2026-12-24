/** 0032: deletion records outside the database name nobody, and two separate stores are needed. */
import { describe, expect, test } from "bun:test";
import {
  httpStore,
  readRecord,
  recordName,
  recordOf,
  recordText,
  saveRecord,
  storesFrom,
} from "../../../supabase/functions/account-data/records.ts";

const PROJECT = "https://project.example.test";
const setting = (...urls: string[]) => JSON.stringify(urls.map((url) => ({ url, token: "t" })));

describe("where records go", () => {
  test("anything but two https stores that are separate services stops deletion", () => {
    const [a, b] = ["https://a.one.test/x", "https://b.two.test"];
    expect(storesFrom(setting(a, b), PROJECT)).toHaveLength(2);
    for (const bad of [
      undefined,
      "",
      "{}",
      "[]",
      "[null,null]",
      setting(a),
      setting(a, "https://a.one.test/other"),
      setting(a, "https://a.one.test:8443"),
      setting(a, "https://b.one.test"),
      setting(a, "https://ONE.test."),
      setting(a, "https://127.0.0.1:9000"),
      setting(a, "https://me:secret@b.two.test"),
      setting(a, "https://b.two.test/?x=1"),
      setting(a, "http://b.two.test"),
      setting(a, `${PROJECT}/storage/v1`),
      setting(a, PROJECT.replace("project.", "project.storage.")),
      JSON.stringify([
        { url: a, token: "" },
        { url: b, token: "t" },
      ]),
      setting(a, "not a url"),
    ])
      expect(() => storesFrom(bad, PROJECT)).toThrow();
  });

  test("a store counts only if it gives the same text back", async () => {
    const record = recordOf({ id: "r", subject_digest: "d", status: "started" });
    const kept = new Map<string, string>();
    const good = (async (url: string, init: RequestInit) => {
      if (init.method === "PUT") kept.set(url, String(init.body));
      return new Response(kept.get(url), { status: kept.has(url) ? 200 : 404 });
    }) as unknown as typeof fetch;
    const forgets = (async () => new Response("")) as unknown as typeof fetch;
    const refuses = (async () => new Response(null, { status: 500 })) as unknown as typeof fetch;
    const down = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    const stores = [good, forgets, refuses, down].map((f) =>
      httpStore("https://s.test/a/", "t", f),
    );
    expect(await saveRecord(stores, record)).toBe(1);
    expect([...kept.keys()]).toEqual(["https://s.test/a/r.started.json"]);
    // Again: the same one still counts, and one that changed is neither counted nor replaced.
    expect(await saveRecord([stores[0]!], record)).toBe(1);
    kept.set("https://s.test/a/r.started.json", "changed");
    expect(await saveRecord([stores[0]!], record)).toBe(0);
    expect(kept.get("https://s.test/a/r.started.json")).toBe("changed");
  });
});

test("a damaged record is not read, whichever character changed", async () => {
  const record = recordOf({ id: "r", subject_digest: "ab12", status: "completed", deletion_no: 7 });
  const name = recordName(record);
  const text = await recordText(record);
  expect(await readRecord(name, text)).toEqual(record);
  await expect(readRecord("other.completed.json", text)).rejects.toThrow();
  for (let i = 0; i < text.length; i += 1) {
    const other = text[i] === "0" ? "1" : "0";
    await expect(readRecord(name, text.slice(0, i) + other + text.slice(i + 1))).rejects.toThrow();
    await expect(readRecord(name, text.slice(0, i))).rejects.toThrow();
  }
});

test("a record leaves out what the person had, and is the same text however it was read", () => {
  const row = {
    id: "r1",
    status: "completed" as const,
    subject_digest: "d",
    rows_before: { "public.strategies": 4 },
    record_copies: 2,
    loaded_at: "2026-12-25T00:00:00Z",
    residual: {},
    finished_at: "2026-12-24T10:00:00.123456+00:00",
  };
  const record = recordOf(row);
  expect(JSON.stringify(record)).not.toMatch(/rows_before|record_copies|loaded_at|strategies/);
  const { status, ...rest } = row;
  expect(
    JSON.stringify(recordOf({ ...rest, finished_at: "2026-12-24T10:00:00.123Z", status })),
  ).toBe(JSON.stringify(record));
  expect(recordName(record)).toBe("r1.completed.json");
});
