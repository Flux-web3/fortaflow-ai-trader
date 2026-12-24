/** The contract, for each kind of store there is; and what a store on the network can do wrong. */
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderStore, readFolder, readStore } from "../../../scripts/ops/record-places.ts";
import {
  httpStore,
  markerName,
  markerOf,
  recordName,
  recordOf,
  recordText,
} from "../../../supabase/functions/account-data/records.ts";
import { memoryStore } from "../../db/memory-store.ts";
import { storeContract } from "./store-contract.ts";

storeContract("store in memory", () => {
  const kept = new Map<string, string>();
  return { store: memoryStore(kept), plant: (name, text) => void kept.set(name, text) };
});
storeContract("folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "ff-secret-"));
  return {
    store: folderStore(dir),
    plant: (name, text) => writeFileSync(join(dir, name), text),
    close: () => rmSync(dir, { recursive: true }),
  };
});
const TOKEN = "secret".padEnd(32, "x");
/** One that never replaces, as asked of a provider. */
const web = (kept = new Map<string, string>()) => {
  const send = (async (input: string, init: RequestInit) => {
    const name = new URL(input).pathname.split("/").at(-1)!;
    if (new Headers(init.headers).get("authorization") !== `Bearer ${TOKEN}`)
      return new Response(null, { status: 401 });
    if (init.method === "PUT") {
      if (kept.has(name)) return new Response(null, { status: 409 });
      kept.set(name, String(init.body));
      return new Response(null, { status: 201 });
    }
    return kept.has(name) ? new Response(kept.get(name)!) : new Response(null, { status: 404 });
  }) as unknown as typeof fetch;
  return { kept, store: httpStore("https://records.example.test/a/", TOKEN, send) };
};
storeContract("store over HTTPS", () => {
  const { kept, store } = web();
  return { store, plant: (name, text) => void kept.set(name, text) };
});

test("only 404 means that a store has nothing; anything else is a store that cannot say", async () => {
  for (const status of [301, 401, 403, 429, 500, 503]) {
    const store = httpStore(
      "https://s.test",
      "t",
      (async () => new Response(null, { status })) as unknown as typeof fetch,
    );
    await expect(store.read("no-1.json")).rejects.toThrow(String(status));
    await expect(store.save("no-1.json", "x")).rejects.toThrow();
  }
});

const deletion = (no: number) =>
  recordOf({ id: `r${no}`, subject_digest: "d", status: "completed", deletion_no: no, chain: "c" });
async function filled(numbers: number[]) {
  const { kept, store } = web();
  for (const no of numbers) {
    kept.set(markerName(no), markerOf(deletion(no)));
    kept.set(recordName(deletion(no)), await recordText(deletion(no)));
  }
  return { kept, store };
}

test("a store is read back whole without a list, across holes", async () => {
  const { store } = await filled([1, 2, 5, 33]);
  const { records, markers, damaged } = await readStore(store, 0, 1000);
  expect([...records.values()].map((r) => r.record["deletion_no"]).sort()).toEqual([1, 2, 33, 5]);
  expect(markers.size).toBe(4);
  expect(damaged).toEqual([]);
  // A hole longer than that needs to be told how far to look.
  const far = (await filled([1, 90])).store;
  expect((await readStore(far, 0, 1000)).records.size).toBe(1);
  expect((await readStore(far, 90, 1000)).records.size).toBe(2);
});

test("damaged and misplaced files are named, never read as records", async () => {
  const { kept, store } = await filled([1, 2, 3]);
  kept.set("r1.completed.json", kept.get("r1.completed.json")!.replace('"d"', '"e"'));
  kept.set("no-3.json", kept.get("no-2.json")!);
  const found = await readStore(store, 0, 1000);
  expect(found.damaged.sort()).toEqual(["no-3.json", "r1.completed.json"]);
  expect([...found.records.keys()]).toEqual(["r2.completed.json"]);

  const dir = mkdtempSync(join(tmpdir(), "ff-damaged-"));
  try {
    for (const [name, text] of kept) writeFileSync(join(dir, name), text);
    writeFileSync(join(dir, "notes.txt"), "hello");
    expect((await readFolder(dir)).damaged.sort()).toEqual([
      "no-3.json",
      "notes.txt",
      "r1.completed.json",
    ]);
  } finally {
    rmSync(dir, { recursive: true });
  }
});

test("a store with an answer to everything is given up, not read for ever", async () => {
  const store = httpStore("https://s.test", "t", (async (url: string) => {
    const no = Number(/no-(\d+)/.exec(url)?.[1] ?? 0);
    return no ? new Response(markerOf(deletion(no))) : new Response(null, { status: 404 });
  }) as unknown as typeof fetch);
  await expect(readStore(store, 0, 200)).rejects.toThrow("more than 200 deletions");
});
