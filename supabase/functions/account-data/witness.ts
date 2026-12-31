/**
 * The witness: a place apart from the record stores, with another administrator, that can say what
 * the history of deletions was (0034).
 *
 * The stores and the database are watched against each other (history.ts). Somebody who can change
 * all of them, or put all of them back to the same earlier day, is not noticed there. So before a
 * deletion starts the witness has to confirm two things:
 *
 *   - `no-<number>.json`, the same small files the stores have, written as each deletion starts. The
 *     latest one tells whether anything is missing NOW, but whoever may write there may lie;
 *   - `seal-<number>.json`, a checkpoint signed by a person on a computer of their own
 *     (scripts/ops/deletion-seal.ts). This function has only the public key, so neither it nor
 *     anybody who breaks into it, the database, the stores or the witness can make one.
 *
 * What a seal proves ends with the deletion it names. What came after it rests on the markers, so
 * deletions stop when the newest seal is older than the owner allows: that limit is the longest time
 * in which somebody who controls EVERY place could hide a deletion. Whoever has the private key can
 * sign anything.
 *
 * Neither file names a person.
 */
import { askPlace, type History } from "./history.ts";
import {
  Conflict,
  httpStore,
  markerName,
  markerOf,
  recordOf,
  storeSettings,
  type RecordStore,
} from "./records.ts";

export interface Seal {
  version: 1;
  /** 1, 2, 3, ... without a gap. */
  no: number;
  /** Host of the database this is about. */
  project: string;
  /** When the checkpoint was read from the database, not when it was signed. */
  made_at: string;
  /** Fingerprint of the seal before, or null for the first. */
  previous: string | null;
  /** Fingerprint of the checkpoint file, which holds every record. */
  checkpoint: string;
  /** How many deletions it covers. */
  deletions: number;
  last: { no: number; chain: string } | null;
}

/** Nothing contradicts, but nothing recent proves the history either. */
export class Unproven extends Error {}

export const sealName = (no: number) => `seal-${no}.json`;
export const SEAL = /^seal-[1-9][0-9]*\.json$/;
export const PUBLIC_KEY = /^[A-Za-z0-9+/]{43}=$/;

const bytes = (base64: string) => Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
export async function sha256(data: string | Uint8Array<ArrayBuffer>): Promise<string> {
  const raw = typeof data === "string" ? new TextEncoder().encode(data) : data;
  const digest = await crypto.subtle.digest("SHA-256", raw);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
/** Which key, for our own notes. */
export const keyId = async (publicKey: string) => (await sha256(bytes(publicKey))).slice(0, 16);

/** What is signed. The first line keeps a signature made for anything else from being used here. */
export function sealBody(seal: Seal): string {
  const { version, no, project, made_at, previous, checkpoint, deletions, last } = seal;
  const fields = { version, no, project, made_at, previous, checkpoint, deletions };
  return `fortaflow deletion seal\n${JSON.stringify({ ...fields, last: last && { no: last.no, chain: last.chain } })}`;
}
export const sealText = (seal: Seal, signature: string) =>
  JSON.stringify({ seal: JSON.parse(sealBody(seal).split("\n")[1]!) as Seal, signature });

const HEX = /^[0-9a-f]{64}$/;
/** The seal in a file. Says nothing about who signed it. */
export function readSeal(name: string, text: string): { seal: Seal; signature: string } {
  const { seal, signature } = JSON.parse(text) as { seal: Seal; signature: string };
  const { last } = seal;
  const right =
    seal.version === 1 &&
    Number.isSafeInteger(seal.no) &&
    sealName(seal.no) === name &&
    typeof seal.project === "string" &&
    new Date(seal.made_at).toISOString() === seal.made_at &&
    (seal.no === 1 ? seal.previous === null : HEX.test(String(seal.previous))) &&
    HEX.test(seal.checkpoint) &&
    Number.isSafeInteger(seal.deletions) &&
    (last === null
      ? seal.deletions === 0
      : Number.isSafeInteger(last.no) && last.no >= 1 && HEX.test(last.chain)) &&
    /^[A-Za-z0-9+/]{86}==$/.test(signature) &&
    sealText(seal, signature) === text;
  if (!right) throw new Error(`${name} is damaged`);
  return { seal, signature };
}

export async function signedBy(publicKey: string, seal: Seal, signature: string): Promise<boolean> {
  const key = await crypto.subtle.importKey("raw", bytes(publicKey), "Ed25519", false, ["verify"]);
  const body = new TextEncoder().encode(sealBody(seal));
  return crypto.subtle.verify("Ed25519", key, bytes(signature), body);
}

/**
 * The newest of `seals` (number to text), when they follow each other without a gap from `from` on
 * and it is signed with this key. Its signature covers the ones before, because each names the last.
 */
export async function newestSeal(
  seals: ReadonlyMap<number, string>,
  key: string,
  project: string,
  from = 1,
): Promise<{ seal: Seal; fingerprint: string } | null> {
  const newest = Math.max(0, ...seals.keys());
  if (newest === 0) return null;
  let before: string | null = null;
  for (let no = from; no <= newest; no += 1) {
    const text = seals.get(no);
    if (text === undefined)
      throw new Conflict(`checkpoint ${no} is missing, and later ones are not`);
    const { seal, signature } = readSeal(sealName(no), text);
    if (no > from && seal.previous !== before) {
      throw new Conflict(`checkpoint ${no} does not follow the one before`);
    }
    before = await sha256(text);
    if (no < newest) continue;
    if (!(await signedBy(key, seal, signature))) {
      throw new Conflict(`checkpoint ${no} is not signed with the key of the custodian`);
    }
    if (seal.project !== project) throw new Conflict(`checkpoint ${no} is for ${seal.project}`);
    return { seal, fingerprint: before };
  }
  return null;
}

export interface Witness {
  store: RecordStore;
  /** Ed25519 public key, 32 bytes in base64. */
  key: string;
  project: string;
  maxAgeHours: number;
}

export interface SealedHistory extends History {
  /** The newest seal accepted before with this key. */
  sealSeen(key: string): Promise<{ no: number; fingerprint: string } | null>;
  sawSeal(key: string, seal: Seal, fingerprint: string): Promise<void>;
  /** How many deletions have a number up to this one. */
  countTo(no: number): Promise<number>;
  /** Links that do not fit in the database's own history. */
  problems(): Promise<number>;
}

const AT_ONCE = 10;
const MOST = 2000;
const HOUR_MS = 3_600_000;
/** Clocks differ a little. */
const SKEW_MS = 5 * 60_000;

/** Every seal from `from` on. One is only the last when the next ten are not there either. */
export async function readSeals(store: RecordStore, from = 1): Promise<Map<number, string>> {
  const seals = new Map<number, string>();
  for (let at = from; ; at += AT_ONCE) {
    if (at > from + MOST) throw new Error("the witness has an answer to everything");
    const numbers = Array.from({ length: AT_ONCE }, (_, i) => at + i);
    const texts = await Promise.all(numbers.map((no) => store.read(sealName(no))));
    texts.forEach((text, i) => text !== null && seals.set(numbers[i]!, text));
    if (texts.every((text) => text === null)) return seals;
  }
}

/** Resolves when the witness confirms the history. Rejects with `Conflict`, `Unproven` or an error. */
export async function checkWitness(
  history: SealedHistory,
  witness: Witness,
  stores: readonly RecordStore[],
  now = Date.now(),
): Promise<void> {
  const id = await keyId(witness.key);
  const seen = await history.sealSeen(id);
  const seals = await readSeals(witness.store, seen?.no ?? 1);
  if (seen) {
    const again = seals.get(seen.no);
    if (again === undefined || (await sha256(again)) !== seen.fingerprint) {
      throw new Conflict(`the witness no longer has checkpoint ${seen.no} as it was`);
    }
  }
  const newest = await newestSeal(seals, witness.key, witness.project, seen?.no ?? 1);
  if (!newest) throw new Unproven("the witness has no checkpoint");
  const { seal, fingerprint } = newest;
  const age = now - Date.parse(seal.made_at);
  if (age < -SKEW_MS) throw new Unproven(`checkpoint ${seal.no} is from the future`);

  if (seal.last) {
    const { no, chain } = seal.last;
    const here = await history.numbered(no);
    if (!here)
      throw new Conflict(`deletion ${no} is in checkpoint ${seal.no} and not in this database`);
    if (here["chain"] !== chain)
      throw new Conflict(`deletion ${no} is not the one that was signed`);
    if ((await history.countTo(no)) !== seal.deletions) {
      throw new Conflict(`deletions from before checkpoint ${seal.no} are missing or were added`);
    }
    // A store that cannot answer is counted in checkHistory. One that answers must have it.
    const marker = markerOf(recordOf(here));
    const answers = await Promise.allSettled(stores.map((store) => store.read(markerName(no))));
    answers.forEach((answer, i) => {
      if (answer.status === "fulfilled" && answer.value !== marker) {
        throw new Conflict(`${stores[i]!.name} does not have deletion ${no}, which was signed`);
      }
    });
  }
  if ((await history.problems()) > 0) throw new Conflict("the history does not fit together");
  await askPlace(history, witness.store, (record) =>
    witness.store.save(markerName(Number(record["deletion_no"])), markerOf(record)),
  );
  // After the contradictions: an old checkpoint that also does not fit is the worse news.
  if (age > witness.maxAgeHours * HOUR_MS) {
    throw new Unproven(`checkpoint ${seal.no} is older than ${witness.maxAgeHours} hours`);
  }
  await history.sawSeal(id, seal, fingerprint);
}

/**
 * `witness` is DELETION_WITNESS: one `{ "url", "token", "provider", "administrator", "location", "key" }`, with
 * nothing in common with any record store or the project. `hours` is DELETION_CHECKPOINT_MAX_AGE_HOURS and has no
 * default: the owner has not approved a number (proposed: 168). Throws when anything is wrong.
 */
export function witnessFrom(
  text: { witness: string | undefined; stores: string | undefined; hours: string | undefined },
  projectUrl: string,
  serviceKey: string,
): Witness {
  let given: Record<string, unknown>;
  let stores: unknown;
  try {
    given = JSON.parse(text.witness ?? "") as Record<string, unknown>;
    stores = JSON.parse(text.stores ?? "");
  } catch {
    throw new Error("the deletion witness is not configured");
  }
  // The same rules as between two stores, so the same check.
  const all = storeSettings(
    JSON.stringify([...(Array.isArray(stores) ? stores : []), given]),
    projectUrl,
    serviceKey,
  );
  const { url, token } = all.at(-1)!;
  const key = given?.["key"];
  if (typeof key !== "string" || !PUBLIC_KEY.test(key)) {
    throw new Error("the deletion witness has no public key");
  }
  const hours = text.hours ?? "";
  if (!/^[0-9]{1,3}$/.test(hours) || Number(hours) < 1 || Number(hours) > 744) {
    throw new Error("DELETION_CHECKPOINT_MAX_AGE_HOURS must be a whole number from 1 to 744");
  }
  return {
    store: httpStore(url, token),
    key,
    project: new URL(projectUrl).host,
    maxAgeHours: Number(hours),
  };
}
