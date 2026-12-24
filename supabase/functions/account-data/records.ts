/**
 * Deletion records kept OUTSIDE the database (0032).
 *
 * If the database is lost, so are its receipts, and a restored backup would bring deleted people
 * back with nothing to say so. Each record therefore also goes to at least two separate stores.
 * One confirmation is enough to go on, so one store being down does not stop deletions; none
 * stops them before anything is removed.
 *
 * A record names nobody: it has the SHA-256 of a random id, dates, a result, and names and counts
 * of tables. Each state is its own file and is never overwritten.
 */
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
 * Everything a restore needs, and nothing else: what the person HAD is left out, and so is the
 * number of copies, which the record cannot know about itself.
 */
export function recordOf(receipt: Record<string, unknown>): DeletionRecord {
  const { rows_before: _before, record_copies: _copies, ...record } = receipt;
  for (const [key, value] of Object.entries(record)) {
    if (key.endsWith("_at") && typeof value === "string") {
      record[key] = new Date(value).toISOString();
    }
  }
  return canonical(record) as DeletionRecord;
}
export const recordName = (record: DeletionRecord) => `${record.id}.${record.status}.json`;

/** How many stores confirmed. */
export async function saveRecord(
  stores: readonly RecordStore[],
  record: DeletionRecord,
): Promise<number> {
  const text = JSON.stringify(record);
  const results = await Promise.allSettled(stores.map((s) => s.save(recordName(record), text)));
  return results.filter((r) => r.status === "fulfilled").length;
}

const TIMEOUT_MS = 5000;

/** `PUT <url>/<name>`, then read it back: an accepted request is not a stored record. */
export function httpStore(url: string, token: string, send: typeof fetch = fetch): RecordStore {
  const headers = { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
  return {
    async save(name, text) {
      const target = `${url.replace(/\/+$/, "")}/${name}`;
      const options = { headers, redirect: "error" as const };
      const signal = () => AbortSignal.timeout(TIMEOUT_MS);
      const put = await send(target, { ...options, method: "PUT", body: text, signal: signal() });
      await put.body?.cancel();
      const got = await send(target, { ...options, signal: signal() });
      if (!got.ok || (await got.text()) !== text) throw new Error("the record was not kept");
    },
  };
}

/**
 * DELETION_RECORD_STORES: a JSON list of at least two `{ "url", "token" }` on different hosts,
 * neither of them this Supabase project. Throws otherwise, so a wrong setting stops deletion.
 */
export function storesFrom(setting: string | undefined, projectUrl: string): RecordStore[] {
  let list: unknown;
  try {
    list = JSON.parse(setting ?? "");
  } catch {
    throw new Error("deletion record stores are not configured");
  }
  const hosts = new Set<string>([new URL(projectUrl).host]);
  const stores = (Array.isArray(list) ? list : []).map((entry: unknown) => {
    const { url, token } = (entry ?? {}) as { url?: unknown; token?: unknown };
    if (typeof url !== "string" || typeof token !== "string" || !token) {
      throw new Error("a deletion record store has no url or token");
    }
    const { protocol, hostname, host } = new URL(url);
    if (protocol !== "https:" && hostname !== "127.0.0.1") {
      throw new Error("a deletion record store must use https");
    }
    if (hosts.has(host)) throw new Error("deletion record stores must be on separate hosts");
    hosts.add(host);
    return httpStore(url, token);
  });
  if (stores.length < 2) throw new Error("two deletion record stores are needed");
  return stores;
}
