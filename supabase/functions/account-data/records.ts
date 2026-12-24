/**
 * Deletion records kept OUTSIDE the database (0032).
 *
 * If the database is lost, so are its receipts, and a restored backup would bring deleted people
 * back with nothing to say so. So nothing is removed until TWO separate stores have confirmed the
 * record, and nothing is "completed" until two have confirmed the result. With two stores, either
 * one being down holds deletions up; with a third, any one may be.
 *
 * A record names nobody: it has the SHA-256 of a random id, dates, a result, and names and counts
 * of tables. Each state is its own file and is never overwritten. A checksum shows a damaged copy;
 * it does not prove who wrote it, so only the custodians may write to a store.
 */
export const REQUIRED_COPIES = 2;

export interface DeletionRecord {
  id: string;
  subject_digest: string;
  status: "started" | "completed" | "incomplete" | "blocked";
  [column: string]: unknown;
}

export interface RecordStore {
  /** Resolves only when the store holds exactly this text under this name. */
  save(name: string, text: string): Promise<void>;
}

/** Keys sorted all the way down, so the same record is the same text wherever it was made. */
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== "object") return value;
  const entries = Object.entries(value).map(([k, v]) => [k, canonical(v)] as const);
  return Object.fromEntries(entries.sort(([a], [b]) => (a < b ? -1 : 1)));
}

/**
 * Everything a restore needs, and nothing else: what the person HAD is left out, and so is what
 * only this database knows, the number of copies and whether the row was loaded.
 */
export function recordOf(receipt: Record<string, unknown>): DeletionRecord {
  const { rows_before: _before, record_copies: _copies, loaded_at: _loaded, ...record } = receipt;
  for (const [key, value] of Object.entries(record)) {
    if (key.endsWith("_at") && typeof value === "string") {
      record[key] = new Date(value).toISOString();
    }
  }
  return canonical(record) as DeletionRecord;
}
export const recordName = (record: DeletionRecord) => `${record.id}.${record.status}.json`;

async function checksum(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
export const recordText = async (record: DeletionRecord) =>
  JSON.stringify({ record, sha256: await checksum(JSON.stringify(record)) });

/** The record in a file, or an error when a single character of it has changed. */
export async function readRecord(name: string, text: string): Promise<DeletionRecord> {
  const { record } = JSON.parse(text) as { record: DeletionRecord };
  if ((await recordText(record)) !== text || recordName(record) !== name) {
    throw new Error("the record is damaged");
  }
  return record;
}

/** How many stores confirmed. */
export async function saveRecord(
  stores: readonly RecordStore[],
  record: DeletionRecord,
): Promise<number> {
  const text = await recordText(record);
  const results = await Promise.allSettled(stores.map((s) => s.save(recordName(record), text)));
  return results.filter((r) => r.status === "fulfilled").length;
}

const TIMEOUT_MS = 5000;

/**
 * Look, `PUT <url>/<name>`, then read it back: an accepted request is not a stored record, and a
 * different one under the same name is a sign of trouble, never something to replace.
 */
export function httpStore(url: string, token: string, send: typeof fetch = fetch): RecordStore {
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  return {
    async save(name, text) {
      const target = `${url.replace(/\/+$/, "")}/${name}`;
      const options = { headers, redirect: "error" as const };
      const signal = () => AbortSignal.timeout(TIMEOUT_MS);
      const there = await send(target, { ...options, signal: signal() });
      if (there.ok) {
        if ((await there.text()) !== text) throw new Error("a different record has this name");
        return;
      }
      await there.body?.cancel();
      const put = await send(target, { ...options, method: "PUT", body: text, signal: signal() });
      await put.body?.cancel();
      const got = await send(target, { ...options, signal: signal() });
      if (!got.ok || (await got.text()) !== text) throw new Error("the record was not kept");
    },
  };
}

/**
 * DELETION_RECORD_STORES: a JSON list of at least two
 * `{ "url", "token", "provider", "administrator", "location" }`, all five different between any
 * two, and none of them this Supabase project. Throws otherwise, so a wrong setting stops deletion.
 *
 * Two names of one service (a.store.com, b.store.com, another port) count as one. The last three
 * are what the owner of FortaFlow DECLARES: which company runs it, who can administer it (a role
 * will do), and where it is. Code cannot check them, only that nobody declared the same thing twice.
 */
const DECLARED = ["provider", "administrator", "location"] as const;
const MIN_TOKEN = 32;
const LOOPBACK = "127.0.0.1";
function serviceOf(url: URL): string {
  // Loopback is for tests: each port is a store of its own.
  if (url.hostname === LOOPBACK) return url.host;
  return url.hostname.replace(/\.$/, "").split(".").slice(-2).join(".");
}

export interface StoreSetting {
  url: string;
  token: string;
  provider: string;
  administrator: string;
  location: string;
}

/** `serviceKey` must not be handed to anybody else, so it cannot be a store's token. */
export function storeSettings(
  setting: string | undefined,
  projectUrl: string,
  serviceKey: string,
): StoreSetting[] {
  let list: unknown;
  try {
    list = JSON.parse(setting ?? "");
  } catch {
    throw new Error("deletion record stores are not configured");
  }
  const project = new URL(projectUrl);
  const services = new Set<string>([serviceOf(project)]);
  const taken = new Set<string>([`token ${serviceKey}`]);
  const stores = (Array.isArray(list) ? list : []).map((entry: unknown) => {
    const given = (entry ?? {}) as Partial<Record<keyof StoreSetting, unknown>>;
    const { url, token } = given;
    if (typeof url !== "string" || typeof token !== "string" || token.length < MIN_TOKEN) {
      throw new Error("a deletion record store has no url, or no token of 32 characters or more");
    }
    const labels = DECLARED.map((what) => {
      const text = String(given[what] ?? "")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]/gu, "");
      if (!text) throw new Error(`a deletion record store does not say its ${what}`);
      return `${what} ${text}`;
    });
    for (const label of [`token ${token}`, ...labels]) {
      if (taken.has(label)) {
        throw new Error(`deletion record stores share the same ${label.split(" ")[0]}`);
      }
      taken.add(label);
    }
    const at = new URL(url);
    const local = at.hostname === LOOPBACK && project.hostname === LOOPBACK;
    if (!local && (at.protocol !== "https:" || at.hostname === LOOPBACK)) {
      throw new Error("a deletion record store must use https");
    }
    // An address says nothing about whose it is, and a name without a dot is inside a network.
    if (!local && !/\.[a-z][a-z0-9-]*\.?$/.test(at.hostname)) {
      throw new Error("a deletion record store must have a public name");
    }
    if (at.search || at.hash || at.username) {
      throw new Error("a deletion record store must be a plain address");
    }
    const service = serviceOf(at);
    if (services.has(service)) throw new Error("deletion record stores must be separate services");
    services.add(service);
    return given as StoreSetting;
  });
  if (stores.length < REQUIRED_COPIES) throw new Error("two deletion record stores are needed");
  return stores;
}

export const storesFrom = (...from: Parameters<typeof storeSettings>): RecordStore[] =>
  storeSettings(...from).map(({ url, token }) => httpStore(url, token));
