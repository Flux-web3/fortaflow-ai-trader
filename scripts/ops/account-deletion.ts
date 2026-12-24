/**
 * Delete an account by hand, and repeat deletions after a restore. For the operator, while
 * self-service deletion is paused; the process around it is docs/operations/account-data-runbook.md.
 *
 *   bun scripts/ops/account-deletion.ts <command> [--project HOST] [options]
 *
 *   check   --user ID                 what is held for one person, everywhere. Changes nothing.
 *   delete  --user ID --records DIR --records DIR [--without-third-party]
 *   save    --records DIR --records DIR     copy every deletion record out of the database
 *   checkpoint  --records DIR --records DIR --out DIR (--first | --checkpoint FILE --fingerprint HEX)
 *                                     save, compare with the last checkpoint, and make a new one
 *   recover --checkpoint FILE --fingerprint HEX --records DIR --records DIR
 *                                     both stores are lost: write the records from the checkpoint
 *   replay  --records DIR --records DIR (--checkpoint FILE --fingerprint HEX [--accept-newer COUNT]
 *           | --no-checkpoint) [--delete] [--keep RECEIPT] [--accept-single]
 *           [--accept-missing NUMBER] [--no-deletions-ever]     after a restore: load the records, find who came back.
 *                                     --accept-newer: that many records were made after the
 *                                     checkpoint, and somebody confirmed the count. --keep: a person checked this undecided receipt, and the
 *                                     account stays. --accept-missing: a number without a
 *                                     record was looked into and is explained.
 *
 * A checkpoint belongs to one project. After a restore into a NEW one, name the old one's host
 * with --from-project.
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
  compareWith,
  fingerprintOf,
  openCheckpoint,
  writeCheckpoint,
} from "./deletion-checkpoint.ts";
import {
  readRecord,
  recordName,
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

/** Left behind by check-record-stores.ts. */
const PROBE = /^probe-[0-9a-f-]{36}\.txt$/;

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
      if (PROBE.test(name)) continue;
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
      checkpoint: { type: "string" },
      fingerprint: { type: "string" },
      "from-project": { type: "string" },
      "no-checkpoint": { type: "boolean", default: false },
      "accept-newer": { type: "string", default: "0" },
      first: { type: "boolean", default: false },
      out: { type: "string" },
      "accept-single": { type: "boolean", default: false },
      "no-deletions-ever": { type: "boolean", default: false },
    },
  });
  const [command, ...rest] = positionals;
  if (rest.length > 0) refuse(`Unexpected: ${rest.join(" ")}`);
  if (!["check", "delete", "save", "checkpoint", "recover", "replay"].includes(command ?? "")) {
    refuse("Say check, delete, save, checkpoint, recover or replay.");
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

  const checkpoint = async () => {
    if (!o.checkpoint || !o.fingerprint) {
      return refuse("Give --checkpoint with the file, and --fingerprint as it was written down.");
    }
    try {
      return await openCheckpoint(
        readFileSync(o.checkpoint, "utf8"),
        o.fingerprint,
        o["from-project"] ?? url.host,
      );
    } catch (error) {
      return refuse(`${o.checkpoint}: ${(error as Error).message}`);
    }
  };
  type Found = Awaited<ReturnType<typeof readRecords>>;
  /** Refuses when a record is gone or changed. Returns how many are not in the checkpoint. */
  const compare = (known: Awaited<ReturnType<typeof checkpoint>>, found: Found) => {
    const now = new Map(found.map((r) => [recordName(r.record), r.text]));
    const { missing, changed, newer } = compareWith(known, now);
    if (missing.length + changed.length > 0) {
      refuse(
        `The folders do not match the checkpoint of ${known.made_at}. Somebody changed or removed records, or put back old ones.\n` +
          [...missing.map((n) => `  missing  ${n}`), ...changed.map((n) => `  changed  ${n}`)].join(
            "\n",
          ),
      );
    }
    return newer.length;
  };

  if (command === "recover") {
    const known = await checkpoint();
    const names = Object.entries(known.records);
    if (folders.some((folder) => readdirSync(folder).length > 0)) {
      refuse("Use new, empty folders. What is left of the old ones is evidence: keep it.");
    }
    for (const store of stores) for (const [name, text] of names) await store.save(name, text);
    console.log(
      `OK       ${names.length} records written, as they were on ${known.made_at}. Deletions made after that are NOT here.`,
    );
    return 0;
  }

  /** Every record in the database to every folder. Returns the receipts seen. */
  const save = async () => {
    const ids = new Set<string>();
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
        ids.add(row.id as string);
        after = row.id as string;
      }
    }
    return ids;
  };
  if (command === "save") {
    const saved = await save();
    console.log(`OK       ${saved.size} records are in all ${stores.length} folders.`);
    return 0;
  }

  if (command === "checkpoint") {
    const out = realpathSync(o.out ?? refuse("Give --out with the folder for the checkpoint."));
    if (folders.includes(out)) refuse("Keep the checkpoint apart from the records.");
    if (!local && folders.some((folder) => statSync(folder).dev === statSync(out).dev)) {
      refuse("The checkpoint would be on the same disk as records.");
    }
    if (o.first === Boolean(o.checkpoint)) {
      refuse("Give the last --checkpoint and its --fingerprint, or --first if there is none.");
    }
    const known = o.first ? null : await checkpoint();
    const inDatabase = await save();
    const found = await readRecords(folders);
    if (found.some((r) => r.copies < folders.length))
      refuse("Some records are in one folder only.");
    const strangers = found.filter((r) => !inDatabase.has(r.record.id)).length;
    if (strangers > 0) {
      refuse(
        `${strangers} records are not in the database. It was restored and not replayed, or they are made up.`,
      );
    }
    const newer = known ? compare(known, found) : found.length;
    const numbers = new Set(found.map((r) => Number(r.record["deletion_no"])));
    const last = Math.max(0, ...numbers);
    for (let n = Math.min(...numbers); n < last; n += 1) {
      if (!numbers.has(n) && !o["accept-missing"].includes(String(n))) {
        refuse(`Deletion ${n} has no record. Find out why, then add --accept-missing ${n}.`);
      }
    }
    const text = writeCheckpoint({
      project: url.host,
      made_at: new Date().toISOString(),
      previous: o.fingerprint?.replace(/\s/g, "").toLowerCase() ?? null,
      records: Object.fromEntries(found.map((r) => [recordName(r.record), r.text])),
    });
    const print = fingerprintOf(text);
    await folderStore(out).save(`checkpoint-${print.slice(0, 16)}.json`, text);
    console.log(
      `OK       ${found.length} records, ${newer} of them new. Last deletion: number ${last}.\n` +
        `Write this down where nobody who can change a record store can change it:\n` +
        `         ${print.match(/.{8}/g)!.join(" ")}`,
    );
    return 0;
  }

  // replay
  const records = await readRecords(folders);
  if (records.length === 0 && !o["no-deletions-ever"]) {
    refuse(
      "There are no deletion records here. If nobody has ever been deleted, add --no-deletions-ever.",
    );
  }
  if (o["no-checkpoint"] === Boolean(o.checkpoint)) {
    refuse(
      "Give --checkpoint and --fingerprint. If none was ever made, say --no-checkpoint: nothing then shows that records were changed or that the latest are missing.",
    );
  }
  if (o.checkpoint) {
    const newer = compare(await checkpoint(), records);
    if (String(newer) !== o["accept-newer"]) {
      refuse(
        `${newer} records are not in the checkpoint. They were made after it, or made up, and each can delete an account. If the custodians expect exactly ${newer}, add --accept-newer ${newer}.`,
      );
    }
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
