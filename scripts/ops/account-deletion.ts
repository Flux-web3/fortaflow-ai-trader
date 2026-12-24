/**
 * Delete an account by hand, and repeat deletions after a restore. For the operator, while
 * self-service deletion is paused; the process around it is docs/operations/account-data-runbook.md.
 *
 *   bun scripts/ops/account-deletion.ts <command> [--project HOST] [options]
 *
 *   check   --user ID                 what is held for one person, everywhere. Changes nothing.
 *   delete  --user ID --records DIR --records DIR [--without-third-party]
 *   save    --records DIR --records DIR     copy every deletion record out of the database
 *   replay  --records DIR --records DIR [--delete] [--keep RECEIPT] [--accept-single]
 *           [--accept-missing NUMBER] [--no-deletions-ever]     after a restore: load the records, find who came back.
 *                                     --keep: a person checked this undecided receipt, and the
 *                                     account stays. --accept-missing: a number without a
 *                                     record was looked into and is explained.
 *
 * SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY come from the environment, never from the command
 * line. Anything but the local stack also needs --project with the exact host name.
 *
 * It runs the same code as the `account-data` function. It never touches a disconnected copy such
 * as a backup schema: it refuses, and says where the copy is.
 * Exit code 0 only when the deletion is complete, or the restored database may be opened.
 */
import {
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { deleteAccount, type DeletionPorts } from "../../supabase/functions/account-data/core.ts";
import {
  readRecord,
  recordOf,
  saveRecord,
  type DeletionRecord,
  type RecordStore,
} from "../../supabase/functions/account-data/records.ts";

// By path: check:edge types the adapter against the real client; other configs have only a stub.
const { deletionPorts } = (await import(
  join(import.meta.dir, "../../supabase/functions/account-data/adapter.ts")
)) as {
  deletionPorts: (
    db: SupabaseClient,
    remove: (id: string) => Promise<void>,
    stores: readonly RecordStore[],
  ) => DeletionPorts;
};

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

class Refused extends Error {}
const refuse = (why: string): never => {
  throw new Refused(why);
};

/** Write once, flush, read back. A different file under the same name is never replaced. */
export function folderStore(dir: string): RecordStore {
  return {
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
      if (readFileSync(target, "utf8") !== text) throw new Error("the record was not kept");
    },
  };
}

/** Two different existing folders, neither inside a repository. */
function recordFolders(given: string[] | undefined, local: boolean): string[] {
  const folders = [...new Set((given ?? []).map((dir) => realpathSync(dir)))];
  if (folders.length < 2) refuse("Give --records twice, with two different folders.");
  for (const folder of folders) {
    if (!statSync(folder).isDirectory()) refuse(`${folder} is not a folder.`);
    for (let at = folder; ; at = dirname(at)) {
      if (existsSync(join(at, ".git"))) refuse(`${folder} is inside a Git repository.`);
      if (dirname(at) === at) break;
    }
  }
  if (new Set(folders.map((folder) => statSync(folder).dev)).size < folders.length) {
    if (!local) refuse("These folders are on the same disk. One failure would lose both.");
    console.log("WARNING  These folders are on the same disk, which only the local stack allows.");
  }
  return folders;
}

/** Every record in the folders. Anything unreadable or contradictory stops it. */
async function readRecords(folders: string[]) {
  const found = new Map<string, { text: string; copies: number; record: DeletionRecord }>();
  for (const folder of folders) {
    for (const name of readdirSync(folder)) {
      const text = readFileSync(join(folder, name), "utf8");
      let record: DeletionRecord;
      try {
        record = await readRecord(name, text);
      } catch {
        return refuse(`${join(folder, name)} is damaged, or is not a deletion record.`);
      }
      const seen = found.get(name);
      if (seen && seen.text !== text) refuse(`${name} differs between the folders.`);
      found.set(name, { text, record, copies: (seen?.copies ?? 0) + 1 });
    }
  }
  return [...found.values()];
}

interface ReplayCheck {
  due: string[];
  undecided: string[];
  problems: { place: string; problem: string }[];
}

async function main(argv: string[]): Promise<number> {
  const { values: o, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      project: { type: "string" },
      user: { type: "string" },
      records: { type: "string", multiple: true },
      "without-third-party": { type: "boolean", default: false },
      delete: { type: "boolean", default: false },
      keep: { type: "string", multiple: true, default: [] },
      "accept-missing": { type: "string", multiple: true, default: [] },
      "accept-single": { type: "boolean", default: false },
      "no-deletions-ever": { type: "boolean", default: false },
    },
  });
  const [command, ...rest] = positionals;
  if (rest.length > 0) refuse(`Unexpected: ${rest.join(" ")}`);
  if (!["check", "delete", "save", "replay"].includes(command ?? "")) {
    refuse("Say check, delete, save or replay.");
  }

  const url = new URL(process.env["SUPABASE_URL"] || refuse("SUPABASE_URL is not set."));
  const key =
    process.env["SUPABASE_SERVICE_ROLE_KEY"] || refuse("SUPABASE_SERVICE_ROLE_KEY is not set.");
  const local = url.hostname === "127.0.0.1";
  if (!local && (url.protocol !== "https:" || o.project !== url.host)) {
    refuse(`This is not the local stack. If you mean it, add --project ${url.host}`);
  }
  console.log(`Project  ${url.host}`);
  const db = createClient(url.origin, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const call = async <T>(name: string, args: Record<string, unknown> = {}): Promise<T> => {
    const { data, error } = await db.rpc(name, args);
    if (error) throw new Error(`${name}: ${error.message}`);
    return data as T;
  };
  const noBridge = () => Promise.reject(new Error("no bridge client"));
  const person = () => {
    const id = (o.user ?? "").toLowerCase();
    return UUID.test(id) ? id : refuse("Give --user with the person's account id.");
  };

  if (command === "check") {
    const audit = await deletionPorts(db, noBridge, []).audit(person());
    console.log(JSON.stringify(audit, null, 2));
    const stops = audit.blockers.length + Object.keys(audit.manual).length;
    console.log(
      stops
        ? "STOP     A deletion would be refused. `blockers` must be classified in a migration; rows in `manual` must be removed by hand."
        : "OK       Nothing here would stop a deletion.",
    );
    return stops ? 1 : 0;
  }

  const folders = recordFolders(o.records, local);
  const stores = folders.map(folderStore);
  const remove = async (id: string, withoutThirdParty: boolean) => {
    const result = await deleteAccount(deletionPorts(db, noBridge, stores), id, {
      proceedWithoutRemote: withoutThirdParty,
    });
    const { data } = await db
      .from("account_deletion_receipts")
      .select("residual,blockers,mentioned,remote_unresolved,record_copies")
      .eq("id", result.receiptId)
      .single();
    console.log(
      `${result.status.toUpperCase()}  receipt ${result.receiptId}${result.reason ? `  ${result.reason}` : ""}\n${JSON.stringify(data)}`,
    );
    return result.status === "completed";
  };

  if (command === "delete") return (await remove(person(), o["without-third-party"])) ? 0 : 1;

  if (command === "save") {
    let saved = 0;
    for (let after = ""; ;) {
      let page = db
        .from("account_deletion_receipts")
        .select("*")
        .not("deleting_at", "is", null)
        .order("id")
        .limit(500);
      if (after) page = page.gt("id", after);
      const { data, error } = await page;
      if (error) throw new Error(error.message);
      if (data.length === 0) break;
      for (const row of data) {
        // Everything was gone and only the record was missing: with it, the deletion is complete.
        const finish = row.status === "incomplete" && row.reason_code === "record_failed";
        const final = finish ? { ...row, status: "completed", reason_code: null } : row;
        const copies = await saveRecord(stores, recordOf(final));
        if (copies < stores.length) refuse(`Receipt ${row.id} is not in every folder.`);
        if (finish) {
          const closed = await db
            .from("account_deletion_receipts")
            .update({ status: "completed", reason_code: null, record_copies: copies })
            .eq("id", row.id);
          if (closed.error) throw new Error(closed.error.message);
          console.log(`COMPLETED  receipt ${row.id}, now that its record is saved.`);
        }
        saved += 1;
        after = row.id as string;
      }
    }
    console.log(`OK       ${saved} records are in all ${stores.length} folders.`);
    return 0;
  }

  // replay
  const records = await readRecords(folders);
  if (records.length === 0 && !o["no-deletions-ever"]) {
    refuse(
      "There are no deletion records here. If nobody has ever been deleted, add --no-deletions-ever.",
    );
  }
  const single = records.filter((r) => r.copies < folders.length).length;
  if (single > 0 && !o["accept-single"]) {
    refuse(
      `${single} of ${records.length} records are not in every folder. Find out why, then add --accept-single.`,
    );
  }
  const changed = await call<number>("load_deletion_records", {
    p_records: records.map((r) => r.record),
  });
  console.log(`Loaded   ${records.length} records, ${changed} new here.`);
  const look = async () => {
    const found = await call<ReplayCheck>("deletion_replay_check");
    const explained = o["accept-missing"].map((number) => `deletion record ${number}`);
    return {
      due: found.due,
      undecided: found.undecided.filter((id) => !o.keep.includes(id)),
      problems: found.problems.filter((p) => !explained.includes(p.place)),
    };
  };
  let state = await look();
  if (state.due.length > 0 && o.delete) {
    for (const id of state.due) await remove(id, true);
    state = await look();
  }
  console.log(JSON.stringify(state, null, 2));
  const open = state.due.length + state.undecided.length + state.problems.length;
  console.log(
    open
      ? "STOP     Do not open this database to anyone. Deleted people are, or may be, in it."
      : "OK       Nobody on record as deleted is in this database.",
  );
  return open ? 1 : 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (error: unknown) => {
      console.error(
        error instanceof Refused ? `REFUSED  ${error.message}` : `FAILED   ${String(error)}`,
      );
      process.exit(error instanceof Refused ? 2 : 1);
    },
  );
}
