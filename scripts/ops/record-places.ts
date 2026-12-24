/**
 * The places the operator's tool keeps deletion records in: folders, and the stores the
 * `account-data` function uses. Both are a `RecordStore`, and both can be read back whole.
 */
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import {
  differs,
  MARKER,
  markerName,
  markerOf,
  readRecord,
  type DeletionRecord,
  type RecordStore,
} from "../../supabase/functions/account-data/records.ts";

/** Left behind by check-record-stores.ts. */
const PROBE = /^probe-[0-9a-f-]{36}\.txt$/;
const STATES = ["started", "completed", "incomplete", "blocked"];

/** Write once, flush, read back. A different file under the same name is never replaced. */
export function folderStore(dir: string): RecordStore {
  // The path may hold somebody's name, and this ends up in receipts.
  const path = createHash("sha256").update(realpathSync(dir)).digest("hex").slice(0, 12);
  return {
    name: `folder ${path}`,
    async read(name) {
      const target = join(dir, name);
      return existsSync(target) ? readFileSync(target, "utf8") : null;
    },
    async save(name, text) {
      const target = join(dir, name);
      if (!existsSync(target)) {
        const file = openSync(`${target}.part`, "w", 0o600);
        try {
          writeSync(file, text);
          fsyncSync(file);
        } finally {
          closeSync(file);
        }
        renameSync(`${target}.part`, target);
        const folder = openSync(dir, "r");
        try {
          fsyncSync(folder); // the name, not only the content
        } finally {
          closeSync(folder);
        }
      }
      const there = readFileSync(target, "utf8");
      if (there !== text) throw differs(name, there);
    },
  };
}

/** What one place holds, by file name. `damaged` is what is there and is not a record of ours. */
export interface Contents {
  records: Map<string, { text: string; record: DeletionRecord }>;
  markers: Map<string, string>;
  damaged: string[];
}
const nothing = (): Contents => ({ records: new Map(), markers: new Map(), damaged: [] });

async function take(into: Contents, name: string, text: string) {
  if (MARKER.test(name)) {
    const { chain, deletion_no, id } = JSON.parse(text) as DeletionRecord;
    const right =
      typeof id === "string" &&
      markerName(Number(deletion_no)) === name &&
      markerOf({ chain, deletion_no, id }) === text;
    if (!right) throw new Error("not a marker");
    into.markers.set(name, text);
    return;
  }
  into.records.set(name, { text, record: await readRecord(name, text) });
}

export async function readFolder(dir: string): Promise<Contents> {
  const found = nothing();
  for (const name of readdirSync(dir)) {
    if (PROBE.test(name)) continue;
    const text = readFileSync(join(dir, name), "utf8");
    await take(found, name, text).catch(() => found.damaged.push(name));
  }
  return found;
}

const AT_ONCE = 10;
/** Deletions refused because places were down leave holes. This many in a row are the end. */
const HOLES = 30;

/**
 * A store cannot be asked for a list, but the numbers can be counted up. Reads at least to `upTo`,
 * and gives up at `most`: a store that has an answer to everything is not a store.
 */
export async function readStore(store: RecordStore, upTo: number, most: number): Promise<Contents> {
  const found = nothing();
  const get = async (name: string) => {
    const text = await store.read(name);
    if (text !== null) await take(found, name, text).catch(() => found.damaged.push(name));
    return text !== null;
  };
  let seen = 0;
  for (let from = 1; from <= Math.max(upTo, seen + HOLES); from += AT_ONCE) {
    if (from > most) throw new Error(`it has more than ${most} deletions`);
    const numbers = Array.from({ length: AT_ONCE }, (_, i) => from + i);
    const there = await Promise.all(
      numbers.map(async (no) => {
        if (!(await get(markerName(no)))) return 0;
        const marker = found.markers.get(markerName(no));
        if (marker) {
          const { id } = JSON.parse(marker) as { id: string };
          await Promise.all(STATES.map((state) => get(`${id}.${state}.json`)));
        }
        return no;
      }),
    );
    seen = Math.max(seen, ...there);
  }
  return found;
}

/** Markers whose record is in none of the places: the record was removed, or never arrived. */
export function markersWithoutRecord(places: Contents[]): number[] {
  const texts = new Set(
    places.flatMap((p) => [...p.records.values()].map((r) => markerOf(r.record))),
  );
  const alone = places.flatMap((p) => [...p.markers.values()].filter((text) => !texts.has(text)));
  return [
    ...new Set(alone.map((text) => (JSON.parse(text) as { deletion_no: number }).deletion_no)),
  ].sort((a, b) => a - b);
}
