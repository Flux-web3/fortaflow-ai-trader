/**
 * A checkpoint: every deletion record in one file, and one number that proves the file.
 *
 * Two stores protect against losing one. They do not show that somebody who can write to both
 * changed, added or removed a record, or put both back to an older state: each record still looks
 * right. The fingerprint does, as long as it is kept where nobody with access to a store can change
 * it, on paper for example. The file is also a third copy, so it can rebuild both stores.
 *
 * It says nothing about records made after it. Those have to be confirmed by a person, by number.
 *
 * A custodian signs its fingerprint with a key of their own (deletion-seal.ts). The function checks
 * that signature before every deletion, and the operator's tool takes it in place of the fingerprint.
 */
import { createHash } from "node:crypto";
import { readRecord, type DeletionRecord } from "../../supabase/functions/account-data/records.ts";

export interface Checkpoint {
  version: 1;
  project: string;
  made_at: string;
  /** Fingerprint of the one before, or null for the first. */
  previous: string | null;
  /** File name to file content, exactly as in the stores. */
  records: Record<string, string>;
}

export const fingerprintOf = (text: string) => createHash("sha256").update(text).digest("hex");

export function writeCheckpoint(from: Omit<Checkpoint, "version">): string {
  const records = Object.fromEntries(
    Object.entries(from.records).sort(([a], [b]) => (a < b ? -1 : 1)),
  );
  const { project, made_at, previous } = from;
  return JSON.stringify({ version: 1, project, made_at, previous, records } satisfies Checkpoint);
}

/** The checkpoint, or an error unless it is exactly the one the fingerprint was written down for. */
export async function openCheckpoint(
  text: string,
  fingerprint: string,
  project?: string,
): Promise<Checkpoint> {
  if (fingerprintOf(text) !== fingerprint.replace(/\s/g, "").toLowerCase()) {
    throw new Error("the checkpoint does not match its fingerprint");
  }
  const checkpoint = JSON.parse(text) as Checkpoint;
  if (checkpoint.version !== 1) throw new Error("this checkpoint has another format");
  if (project !== undefined && checkpoint.project !== project) {
    throw new Error(`this checkpoint is for ${checkpoint.project}`);
  }
  for (const [name, content] of Object.entries(checkpoint.records)) await readRecord(name, content);
  return checkpoint;
}

const RANK = { started: 0, blocked: 1, incomplete: 1, completed: 2 };
const parse = (text: string) => (JSON.parse(text) as { record: DeletionRecord }).record;
/** The records in a checkpoint, already checked by openCheckpoint(). */
export const recordsIn = (records: Record<string, string>) => Object.values(records).map(parse);

export interface Difference {
  /** In the checkpoint and not here. */
  missing: string[];
  /** Under the same name, with other content. */
  changed: string[];
  /** Here and not in the checkpoint: made later, or made up. */
  newer: string[];
}

/** `found`: records read from the stores, name to content. */
export function compareWith(
  checkpoint: Checkpoint,
  found: ReadonlyMap<string, string>,
): Difference {
  const missing: string[] = [];
  const changed: string[] = [];
  const later = new Map<string, DeletionRecord[]>();
  for (const [name, text] of found) {
    if (name in checkpoint.records) continue;
    const record = parse(text);
    later.set(record.id, [...(later.get(record.id) ?? []), record]);
  }
  for (const [name, text] of Object.entries(checkpoint.records)) {
    const here = found.get(name);
    if (here !== undefined) {
      if (here !== text) changed.push(name);
      continue;
    }
    // Only an earlier state of a deletion may be absent, when a later one of the same deletion is
    // there: rebuilt from the database, a store has just the last one.
    const was = parse(text);
    const surpassed = [...found.values()]
      .map(parse)
      .some(
        (r) =>
          r.id === was.id &&
          RANK[r.status] > RANK[was.status] &&
          r.subject_digest === was.subject_digest &&
          r["deletion_no"] === was["deletion_no"],
      );
    if (!surpassed) missing.push(name);
  }
  const newer = [...found.keys()].filter((name) => !(name in checkpoint.records));
  return { missing: missing.sort(), changed: changed.sort(), newer: newer.sort() };
}
