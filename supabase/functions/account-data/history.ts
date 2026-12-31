/**
 * Is the history of deletions still whole (0033)?
 *
 * Each deletion has a number and a `chain`: a fingerprint of itself and of the one before. Every
 * outside place also keeps `no-<number>.json`, which says which receipt has that number. So before
 * a new deletion starts, two questions can be asked of each place without listing what it holds:
 *
 *   - does it know a LATER deletion than this database? Then the database was put back to an
 *     earlier state, and the people deleted since are in it again;
 *   - does it still have the last one it confirmed? If not, the place lost or changed its records.
 *
 * Either stops deletions until a person has looked. The fingerprints use no secret: somebody who
 * can rewrite the database and every place can make a new history that fits. Only a checkpoint signed
 * by a person (witness.ts), or the last fingerprint kept by one, shows that.
 */
import {
  Conflict,
  differs,
  markerName,
  markerOf,
  recordOf,
  REQUIRED_COPIES,
  saveEverywhere,
  type DeletionRecord,
  type RecordStore,
} from "./records.ts";

export type Receipt = Record<string, unknown>;

export interface History {
  /** The receipt with this number, or null. */
  numbered(no: number): Promise<Receipt | null>;
  /** The highest number there is, 0 when there is none. */
  last(): Promise<number>;
  /** Is this one over, or so old that it must have stopped? */
  settled(receipt: Receipt): boolean;
  /** Remember that these places have it too. */
  confirmed(receipt: Receipt, places: string[]): Promise<void>;
}

/** Numbers may be missing from the places: a deletion that was refused because they were down. */
const LOOK_AHEAD = 3;
/** How many to put in a place that was down, or is new. An operator saves the rest. */
const LOOK_BACK = 5;

/** Does this place tell the same story? `keep` puts a record there that it never had. */
export async function askPlace(
  history: History,
  store: RecordStore,
  keep: (record: DeletionRecord) => Promise<void>,
): Promise<void> {
  const last = await history.last();
  for (let no = last + 1; no <= last + LOOK_AHEAD; no += 1) {
    const there = await store.read(markerName(no));
    if (there === null) continue;
    // Perhaps somebody else's deletion that started since we asked.
    const here = await history.numbered(no);
    if (!here || markerOf(recordOf(here)) !== there) {
      const why = differs(markerName(no), there);
      if (!(why instanceof Conflict)) throw why;
      throw new Conflict(`${store.name} knows a deletion ${no} that this database does not`);
    }
  }
  for (let no = last; no > Math.max(0, last - LOOK_BACK); no -= 1) {
    const receipt = await history.numbered(no);
    if (!receipt || !history.settled(receipt)) continue;
    const record = recordOf(receipt);
    const there = await store.read(markerName(no));
    if (there !== null) {
      if (there !== markerOf(record)) throw differs(markerName(no), there);
      return;
    }
    if (((receipt["record_places"] as string[] | null) ?? []).includes(store.name)) {
      throw new Conflict(`${store.name} no longer has deletion ${no}, which it had confirmed`);
    }
    await keep(record);
    await history.confirmed(receipt, [store.name]);
  }
}

/** Resolves when two places answer and nothing contradicts. Rejects with `Conflict`, or an error. */
export async function checkHistory(
  history: History,
  stores: readonly RecordStore[],
): Promise<void> {
  const answers = await Promise.allSettled(
    stores.map((store) =>
      askPlace(history, store, async (record) => {
        const { places } = await saveEverywhere([store], record);
        if (places.length === 0) {
          throw new Error(`${store.name} did not keep deletion ${record["deletion_no"]}`);
        }
      }),
    ),
  );
  const refused = answers.flatMap((a) => (a.status === "rejected" ? [a.reason as unknown] : []));
  // One place that contradicts is enough, however many agree.
  const conflict = refused.find((reason) => reason instanceof Conflict);
  if (conflict) throw conflict;
  if (stores.length - refused.length < REQUIRED_COPIES) {
    throw new Error("fewer than two places for deletion records answered");
  }
}

export interface HistoryProblem {
  no: number;
  problem: "number_used_twice" | "record_changed" | "chain_broken" | "record_not_linked";
}

/**
 * The same questions as deletion_history_check() in the database, of records read from outside.
 * A number with no record at all is not among them: see missingNumbers().
 */
export async function historyProblems(records: DeletionRecord[]): Promise<HistoryProblem[]> {
  const found = new Map<string, HistoryProblem>();
  const say = (no: number, problem: HistoryProblem["problem"]) =>
    found.set(`${no} ${problem}`, { no, problem });
  const byNumber = new Map<number, DeletionRecord>();
  for (const record of records) {
    const no = Number(record["deletion_no"] ?? 0);
    if (no < 1 || typeof record["chain"] !== "string") {
      say(no, "record_not_linked");
      continue;
    }
    if (record["chain"] !== (await chainOf(record))) say(no, "record_changed");
    const other = byNumber.get(no);
    if (other && (other.id !== record.id || other["chain"] !== record["chain"])) {
      say(no, "number_used_twice");
    }
    byNumber.set(no, record);
  }
  for (const [no, record] of byNumber) {
    const before = byNumber.get(no - 1);
    const previous = record["previous_chain"] ?? null;
    if ((no === 1) !== (previous === null) || (before && before["chain"] !== previous)) {
      say(no, "chain_broken");
    }
  }
  return [...found.values()].sort((a, b) => a.no - b.no);
}

/** From the first known here to the last. One lost before or after those leaves no gap. */
export function missingNumbers(records: DeletionRecord[]): number[] {
  const numbers = new Set(records.map((r) => Number(r["deletion_no"] ?? 0)).filter((n) => n > 0));
  const last = Math.max(0, ...numbers);
  const missing: number[] = [];
  for (let no = Math.min(...numbers); no < last; no += 1) if (!numbers.has(no)) missing.push(no);
  return missing;
}

/** The same text as deletion_chain() in 0033. */
export async function chainOf(record: DeletionRecord): Promise<string> {
  const { previous_chain, deletion_no, id, subject_digest, deleting_at } = record;
  const text = [previous_chain ?? "", deletion_no, id, subject_digest, deleting_at].join("|");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
