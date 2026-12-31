/** Reads the export through the signed-in person's own client: RLS decides what comes back. */
import type { SupabaseClient } from "@supabase/supabase-js";
import type { Coverage, ExportSource, Row } from "./buildExport";
import type { ExportTable } from "./exportRegistry";

const BUCKET = "journal-images";
const FILE_PAGE = 100;
/** PostgREST's and Postgres's words for "there is no such table". */
const NO_SUCH_TABLE = new Set(["PGRST205", "42P01"]);

export function exportSource(db: SupabaseClient, userId: string): ExportSource {
  return {
    async coverage() {
      const { data, error } = await db.rpc("my_data_coverage");
      if (error) throw new Error("Could not check what is held for you.");
      return data as Coverage;
    },

    async rows({ table, key, owner = "user_id" }: ExportTable) {
      // journal_import_rows has no single-column key: read it one import at a time.
      if (table === "journal_import_rows") {
        const batches = await readAll(db, "journal_import_batches", "id", owner, userId);
        if (batches === null) return null;
        const all: Row[] = [];
        for (const batch of batches) {
          const rows = await readAll(db, table, key, owner, userId, ["batch_id", batch["id"]]);
          all.push(...(rows ?? []));
        }
        return all;
      }
      return readAll(db, table, key, owner, userId);
    },

    async files() {
      const out: { name: string; bytes: Uint8Array }[] = [];
      const folders = [userId];
      for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
        for (let offset = 0; ; offset += FILE_PAGE) {
          const { data, error } = await db.storage.from(BUCKET).list(folder, {
            limit: FILE_PAGE,
            offset,
            sortBy: { column: "name", order: "asc" },
          });
          if (error) throw new Error("Could not read your uploaded images.");
          for (const file of data) {
            const path = `${folder}/${file.name}`;
            // Storage reports a folder as an entry without an id.
            if (file.id === null) {
              folders.push(path);
              continue;
            }
            const got = await db.storage.from(BUCKET).download(path);
            if (got.error) throw new Error("Could not download one of your images.");
            out.push({
              name: path.slice(userId.length + 1),
              bytes: new Uint8Array(await got.data.arrayBuffer()),
            });
          }
          if (data.length < FILE_PAGE) break;
        }
      }
      return out;
    },
  };
}

/** Ends only on an empty page, so it is right whatever row cap the server applies. */
async function readAll(
  db: SupabaseClient,
  table: string,
  key: string,
  owner: string,
  userId: string,
  within?: [string, unknown],
): Promise<Row[] | null> {
  const out: Row[] = [];
  let after: unknown = null;
  for (;;) {
    let query = db.from(table).select("*").eq(owner, userId);
    if (within) query = query.eq(within[0], within[1]);
    if (after !== null) query = query.gt(key, after);
    const { data, error } = await query.order(key, { ascending: true }).limit(1000);
    if (error) {
      if (NO_SUCH_TABLE.has(error.code)) return null;
      throw new Error(`Could not read your ${table.replaceAll("_", " ")}.`);
    }
    const page = data as Row[];
    if (page.length === 0) return out;
    out.push(...page);
    after = page[page.length - 1]![key];
  }
}
