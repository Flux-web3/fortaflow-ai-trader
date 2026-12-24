/** 0032: deletion records outside the database name nobody, and two separate stores are needed. */
import { describe, expect, test } from "bun:test";
import {
  httpStore,
  recordName,
  recordOf,
  saveRecord,
  storesFrom,
} from "../../../supabase/functions/account-data/records.ts";

const PROJECT = "https://project.example.test";
const setting = (...urls: string[]) => JSON.stringify(urls.map((url) => ({ url, token: "t" })));

describe("where records go", () => {
  test("anything but two https stores on separate hosts stops deletion", () => {
    const [a, b] = ["https://a.example.test/x", "https://b.example.test"];
    expect(storesFrom(setting(a, b), PROJECT)).toHaveLength(2);
    for (const bad of [
      undefined,
      "",
      "{}",
      "[]",
      "[null,null]",
      setting(a),
      setting(a, "https://a.example.test/other"),
      setting(a, "http://b.example.test"),
      setting(a, `${PROJECT}/storage/v1`),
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
      return new Response(kept.get(url));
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
  });
});

test("a record leaves out what the person had, and is the same text however it was read", () => {
  const row = {
    id: "r1",
    status: "completed" as const,
    subject_digest: "d",
    rows_before: { "public.strategies": 4 },
    record_copies: 2,
    residual: {},
    finished_at: "2026-12-24T10:00:00.123456+00:00",
  };
  const record = recordOf(row);
  expect(JSON.stringify(record)).not.toMatch(/rows_before|record_copies|strategies/);
  const { status, ...rest } = row;
  expect(
    JSON.stringify(recordOf({ ...rest, finished_at: "2026-12-24T10:00:00.123Z", status })),
  ).toBe(JSON.stringify(record));
  expect(recordName(record)).toBe("r1.completed.json");
});
