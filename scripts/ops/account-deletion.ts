/**
 * Delete an account by hand, and repeat deletions after a restore. For the operator, while
 * self-service deletion is paused; the process around it is docs/operations/account-data-runbook.md.
 *
 *   bun scripts/ops/account-deletion.ts <command> [--project HOST] [options]
 *
 * Reads only:
 *   check   --user ID                 what is held for one person, everywhere
 *   verify  <places> [<proof>]        do the database and every place tell the same story
 *   collect --records DIR ...         copy what each of the function's stores has into its folder
 *
 * Changes something:
 *   delete  --user ID <places> [--without-third-party]
 *   save    <places>                  copy every deletion record out of the database
 *   checkpoint <places> --out DIR (--first | --checkpoint FILE --fingerprint HEX)
 *                                     save, compare with the last checkpoint, and make a new one
 *   recover --checkpoint FILE --fingerprint HEX <places>
 *                                     every place is lost: write the records from the checkpoint
 *   replay  <places> (<proof> [--accept-newer COUNT] | --no-checkpoint) [--delete] [--keep RECEIPT]
 *           [--accept-single] [--accept-missing NUMBER] [--accept-history NUMBER] [--no-deletions-ever]
 *                                     after a restore: load the records, find who came back
 *
 * <places>  --records DIR --records DIR, and --stores for the ones in DELETION_RECORD_STORES.
 *           `collect`, `replay` and `recover` use folders only.
 * <proof>   what a person kept apart from the places: --checkpoint FILE --fingerprint HEX, or
 *           --known-last NUMBER:CODE as this tool printed after a deletion, or both.
 *
 * The --accept options are for what two people looked into and can explain. --accept-newer: that
 * many are not covered by the proof. --keep: this undecided person stays. --accept-missing: this number has
 * no record. --accept-history: this number is used twice, or its link does not fit.
 *
 * --functions-stopped: the API setting of restore-close.sql has no effect here, and every edge
 * function was stopped by hand instead.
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
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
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
import { historyProblems, missingNumbers } from "../../supabase/functions/account-data/history.ts";
import {
  httpStore,
  markerName,
  markerOf,
  recordName,
  recordOf,
  recordText,
  saveEverywhere,
  storeSettings,
  type DeletionRecord,
  type RecordStore,
} from "../../supabase/functions/account-data/records.ts";
import {
  folderStore,
  markersWithoutRecord,
  readFolder,
  readStore,
  type Contents,
} from "./record-places.ts";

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

/** So many deletions in one store that something is wrong, unless somebody says otherwise. */
const MOST = 10_000;

class Refused extends Error {}
const refuse = (why: string): never => {
  throw new Refused(why);
};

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
async function readRecords(folders: string[], explained: string[] = []) {
  const found = new Map<string, { text: string; copies: number; record: DeletionRecord }>();
  const places: Contents[] = [];
  const markers = new Map<string, string>();
  for (const folder of folders) {
    const place = await readFolder(folder);
    places.push(place);
    if (place.damaged.length > 0) {
      refuse(`${join(folder, place.damaged[0]!)} is damaged, or is not a deletion record.`);
    }
    for (const [name, { text, record }] of place.records) {
      const seen = found.get(name);
      if (seen && seen.text !== text) refuse(`${name} differs between the folders.`);
      found.set(name, { text, record, copies: (seen?.copies ?? 0) + 1 });
    }
    for (const [name, text] of place.markers) {
      if ((markers.get(name) ?? text) !== text) refuse(`${name} differs between the folders.`);
      markers.set(name, text);
    }
  }
  const alone = markersWithoutRecord(places).filter((no) => !explained.includes(String(no)));
  if (alone.length > 0) {
    refuse(
      `Deletion ${alone.join(", ")} has a number here and no record. It was removed, or never arrived. Find out, then add --accept-missing.`,
    );
  }
  return [...found.values()];
}

/** The first half of a chain, which is what people write down: 32 characters. */
const codeOf = (chain: unknown) => String(chain).slice(0, 32);
const spaced = (hex: string) => hex.match(/.{1,8}/g)!.join(" ");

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
      "known-last": { type: "string" },
      "accept-history": { type: "string", multiple: true, default: [] },
      "functions-stopped": { type: "boolean", default: false },
      stores: { type: "boolean", default: false },
      "up-to": { type: "string", default: "0" },
      first: { type: "boolean", default: false },
      out: { type: "string" },
      "accept-single": { type: "boolean", default: false },
      "no-deletions-ever": { type: "boolean", default: false },
    },
  });
  const [command, ...rest] = positionals;
  if (rest.length > 0) refuse(`Unexpected: ${rest.join(" ")}`);
  const commands = "check, delete, verify, save, collect, checkpoint, recover or replay";
  if (!commands.split(/, | or /).includes(command ?? "")) refuse(`Say ${commands}.`);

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
    // A database closed after a restore answers nobody else (restore-close.sql). Not a secret.
    global: { headers: { "x-fortaflow-restore": "operator" } },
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

  // The function's own stores, checked as strictly as the function does.
  const configured = () => {
    try {
      return storeSettings(process.env["DELETION_RECORD_STORES"], url.origin, key).map((s) =>
        httpStore(s.url, s.token),
      );
    } catch (error) {
      return refuse(`DELETION_RECORD_STORES: ${(error as Error).message}`);
    }
  };
  const upTo = Number(o["up-to"]);
  if (!Number.isSafeInteger(upTo) || upTo < 0) refuse("--up-to takes a number.");

  if (command === "collect") {
    const from = configured();
    const into = recordFolders(o.records, local);
    if (into.length !== from.length) {
      refuse(`Give --records ${from.length} times: one folder for each store, in the same order.`);
    }
    let wrong = 0;
    for (const [i, store] of from.entries()) {
      try {
        const { records, markers, damaged } = await readStore(store, upTo, Math.max(MOST, upTo));
        const folder = folderStore(into[i]!);
        for (const [name, { text }] of records) await folder.save(name, text);
        for (const [name, text] of markers) await folder.save(name, text);
        for (const name of damaged) console.log(`DAMAGED  ${store.name} ${name}: not copied`);
        console.log(
          `${damaged.length ? "PARTLY  " : "OK      "} ${store.name}: ${records.size} records`,
        );
        wrong += damaged.length;
      } catch (error) {
        console.log(`FAILED   ${store.name}: ${(error as Error).message}`);
        wrong += 1;
      }
    }
    if (wrong)
      console.log(
        "STOP     Not every store could be read whole. Keep it as it is: it is evidence.",
      );
    return wrong ? 1 : 0;
  }

  const foldersOnly = command === "replay" || command === "recover";
  if (o.stores && foldersOnly) refuse(`${command} reads folders. Run collect first.`);
  const folders = o.stores && !o.records ? [] : recordFolders(o.records, local);
  const stores: RecordStore[] = [...folders.map(folderStore), ...(o.stores ? configured() : [])];
  const remove = async (id: string, withoutThirdParty: boolean) => {
    const result = await deleteAccount(deletionPorts(db, noBridge, stores), id, {
      proceedWithoutRemote: withoutThirdParty,
    });
    const { data } = await db
      .from("account_deletion_receipts")
      .select("residual,blockers,mentioned,remote_unresolved,record_copies,deletion_no,chain")
      .eq("id", result.receiptId)
      .single();
    console.log(
      `${result.status.toUpperCase()}  receipt ${result.receiptId}${result.reason ? `  ${result.reason}` : ""}\n${JSON.stringify(data)}`,
    );
    if (data?.chain) {
      console.log(
        `Write this down where nobody who can change a record can change it:\n         --known-last "${data.deletion_no}: ${spaced(codeOf(data.chain))}"`,
      );
    }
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
  /** The number and code a person wrote down after a deletion. */
  const knownLast = () => {
    const given = /^([1-9][0-9]*):([0-9a-f]{32,64})$/.exec(
      (o["known-last"] ?? "").replace(/\s/g, "").toLowerCase(),
    );
    return given
      ? { no: Number(given[1]), code: given[2]! }
      : refuse('Give --known-last as it was printed: "NUMBER: CODE".');
  };
  /**
   * Refuses unless that very deletion is here. Its code covers the ones before it, so those cannot have been
   * changed either, if every link fits. Returns how many deletions are not covered.
   */
  const reaches = (records: DeletionRecord[]) => {
    const { no, code } = knownLast();
    const it = records.find((r) => Number(r["deletion_no"]) === no);
    if (!it)
      refuse(`Deletion ${no} was written down and has no record here. The latest are missing.`);
    if (!String(it!["chain"]).startsWith(code)) {
      refuse(`Deletion ${no} is not the one that was written down. Somebody rewrote the history.`);
    }
    return new Set(records.filter((r) => !(Number(r["deletion_no"]) <= no)).map((r) => r.id)).size;
  };
  /** Links that do not fit, in words, without the ones that were explained. */
  const broken = async (records: DeletionRecord[]) =>
    (await historyProblems(records))
      .filter((p) => !o["accept-history"].includes(String(p.no)))
      .map((p) => `deletion ${p.no}: ${p.problem}`);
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
    for (const store of stores) {
      for (const [name, text] of names) {
        const { record } = JSON.parse(text) as { record: DeletionRecord };
        if (record["deletion_no"]) {
          await store.save(markerName(Number(record["deletion_no"])), markerOf(record));
        }
        await store.save(name, text);
      }
    }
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
        const { places, conflicts } = await saveEverywhere(stores, recordOf(final));
        if (conflicts.length > 0) {
          refuse(
            `${conflicts.join(" and ")} has something else under the name of receipt ${row.id} or its number. Was this database restored? Then replay first.`,
          );
        }
        const copies = places.length;
        if (copies < stores.length) refuse(`Receipt ${row.id} is not in every folder.`);
        const known = (row.record_places as string[] | null) ?? [];
        const all = [...new Set([...known, ...places])];
        if (all.length > known.length) {
          const noted = await db
            .from("account_deletion_receipts")
            .update({ record_places: all })
            .eq("id", row.id);
          if (noted.error) throw new Error(noted.error.message);
        }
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
    console.log(
      `OK       ${saved.size} records are in all ${stores.length} ${o.stores ? "places" : "folders"}.`,
    );
    return 0;
  }

  if (command === "verify") {
    const said: string[] = [];
    const rows: DeletionRecord[] = [];
    for (let after = 0; ;) {
      const { data, error } = await db
        .from("account_deletion_receipts")
        .select("*")
        .gt("deletion_no", after)
        .order("deletion_no")
        .limit(500);
      if (error) throw new Error(error.message);
      if (data.length === 0) break;
      rows.push(...data.map(recordOf));
      after = Number(data.at(-1)!["deletion_no"]);
    }
    for (const p of await call<ReplayCheck["problems"]>("deletion_history_check")) {
      if (!o["accept-history"].some((no) => p.place === `deletion history ${no}`)) {
        said.push(`database  ${p.place}: ${p.problem}`);
      }
    }
    const last = Math.max(upTo, ...rows.map((r) => Number(r["deletion_no"])));
    const contents = await Promise.all(
      stores.map((store, i) =>
        (i < folders.length
          ? readFolder(folders[i]!)
          : readStore(store, last, Math.max(MOST, last))
        ).catch((error: unknown) => {
          said.push(`${store.name}  cannot be read: ${(error as Error).message}`);
          return null;
        }),
      ),
    );
    const everything: DeletionRecord[] = [...rows];
    for (const [i, place] of contents.entries()) {
      if (!place) continue;
      const say = (what: string) => said.push(`${stores[i]!.name}  ${what}`);
      for (const name of place.damaged) say(`${name} is damaged`);
      const here = [...place.records.values()].map((r) => r.record);
      everything.push(...here);
      const known = new Map(rows.map((r) => [r.id, r]));
      for (const record of here) {
        const row = known.get(record.id);
        if (!row) say(`deletion ${record["deletion_no"]} is not in the database`);
        // An earlier state is its own file and stays. The same state must be the same text.
        else if (
          record.status === row.status &&
          (await recordText(record)) !== (await recordText(row))
        ) {
          say(`deletion ${record["deletion_no"]} differs from the database`);
        }
      }
      for (const row of rows) {
        const states = here.filter((r) => r.id === row.id).map((r) => r.status);
        if (states.length === 0) say(`deletion ${row["deletion_no"]} is missing`);
        else if (!states.includes(row.status)) {
          say(`deletion ${row["deletion_no"]} is there as ${states.join(", ")}, not ${row.status}`);
        }
        if (place.markers.get(markerName(Number(row["deletion_no"]))) !== markerOf(row)) {
          say(`the number of deletion ${row["deletion_no"]} is missing or belongs to another`);
        }
      }
    }
    said.push(...(await broken(everything)));
    for (const no of missingNumbers(everything)) {
      if (!o["accept-missing"].includes(String(no)))
        said.push(`deletion ${no} has no record anywhere`);
    }
    if (o.checkpoint) {
      const known = await checkpoint();
      for (const [i, place] of contents.entries()) {
        if (!place) continue;
        const now = new Map([...place.records].map(([name, r]) => [name, r.text]));
        const { missing, changed } = compareWith(known, now);
        for (const name of missing)
          said.push(`${stores[i]!.name}  missing since the checkpoint: ${name}`);
        for (const name of changed)
          said.push(`${stores[i]!.name}  changed since the checkpoint: ${name}`);
      }
    }
    if (o["known-last"]) reaches(rows);
    const proof = o.checkpoint || o["known-last"];
    for (const line of [...new Set(said)]) console.log(`PROBLEM  ${line}`);
    console.log(
      said.length > 0
        ? "STOP     Change nothing. Keep every place as it is and see the runbook."
        : `OK       ${rows.length} deletions; the database and ${stores.length} places agree.${proof ? "" : " Without a proof kept elsewhere this cannot show that all were changed together."}`,
    );
    return said.length > 0 ? 1 : 0;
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
    const found = await readRecords(folders, o["accept-missing"]);
    if (found.some((r) => r.copies < folders.length))
      refuse("Some records are in one folder only.");
    const strangers = found.filter((r) => !inDatabase.has(r.record.id)).length;
    if (strangers > 0) {
      refuse(
        `${strangers} records are not in the database. It was restored and not replayed, or they are made up.`,
      );
    }
    const newer = known ? compare(known, found) : found.length;
    const listed = found.map((r) => r.record);
    const last = Math.max(0, ...listed.map((r) => Number(r["deletion_no"])));
    const gap = missingNumbers(listed).find((n) => !o["accept-missing"].includes(String(n)));
    if (gap)
      refuse(`Deletion ${gap} has no record. Find out why, then add --accept-missing ${gap}.`);
    const unfit = await broken(listed);
    if (unfit.length > 0) refuse(`The history does not fit together.\n  ${unfit.join("\n  ")}`);
    if (o["known-last"]) reaches(listed);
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
  const records = await readRecords(folders, o["accept-missing"]);
  if (records.length === 0 && !o["no-deletions-ever"]) {
    refuse(
      "There are no deletion records here. If nobody has ever been deleted, add --no-deletions-ever.",
    );
  }
  const proven = Boolean(o.checkpoint || o["known-last"]);
  if (o["no-checkpoint"] === proven) {
    refuse(
      "Give --checkpoint and --fingerprint, or --known-last. If there is neither, say --no-checkpoint: nothing then shows that records were changed or that the latest are missing.",
    );
  }
  if (proven) {
    let newer = o.checkpoint ? compare(await checkpoint(), records) : 0;
    if (o["known-last"]) newer = reaches(records.map((r) => r.record));
    if (String(newer) !== o["accept-newer"]) {
      const what = o["known-last"]
        ? `${newer} deletions are later than the one written down.`
        : `${newer} records are not in the checkpoint.`;
      refuse(
        `${what} They were made after it, or made up, and each can delete an account. If the custodians expect exactly ${newer}, add --accept-newer ${newer}.`,
      );
    }
  }
  const single = records.filter((r) => r.copies < folders.length).length;
  if (single > 0 && !o["accept-single"]) {
    refuse(
      `${single} of ${records.length} records are not in every folder. Find out why, then add --accept-single.`,
    );
  }
  const unfit = await broken(records.map((r) => r.record));
  if (unfit.length > 0) {
    refuse(
      `The history does not fit together. A record was changed, removed or made up, or two databases ran at once.\n  ${unfit.join("\n  ")}`,
    );
  }
  // Closed means closed to our own functions too. They have the same key and not the header.
  const asFunction = await createClient(url.origin, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
    .from("account_deletion_receipts")
    .select("id")
    .limit(1);
  if (!asFunction.error && !o["functions-stopped"]) {
    refuse(
      "This database answers our own functions, so it is not closed. Run restore-close.sql. If you did, stop every function and the sync schedule, then add --functions-stopped.",
    );
  }
  const changed = await call<number>("load_deletion_history", {
    p_records: records.map((r) => r.record),
  });
  console.log(`Loaded   ${records.length} records, ${changed} new here.`);
  const look = async () => {
    const found = await call<ReplayCheck>("deletion_replay_check");
    const history = await call<ReplayCheck["problems"]>("deletion_history_check");
    const explained = [
      ...o["accept-missing"].map((number) => `deletion record ${number}`),
      ...o["accept-history"].map((number) => `deletion history ${number}`),
    ];
    return {
      due: found.due,
      undecided: found.undecided.filter((id) => !o.keep.includes(id)),
      problems: [...found.problems, ...history].filter((p) => !explained.includes(p.place)),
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
  if (!open) {
    // restore-open.sql asks for this, and that nothing was added since.
    await call("record_deletion_replay", {
      p_proof: o.checkpoint ? "checkpoint" : proven ? "known_last" : "none",
      p_digest: o.checkpoint
        ? o.fingerprint!.replace(/\s/g, "").toLowerCase()
        : proven
          ? knownLast().code
          : null,
    });
    if (!proven)
      console.log(
        "WARNING  Nothing showed that the records are complete. restore-open.sql will ask for two people.",
      );
  }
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
