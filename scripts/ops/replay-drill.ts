/**
 * LOCAL drill: does a restored backup bring deleted people back, and does the replay remove them?
 *
 *   eval "$(scripts/local-supabase/stack.sh env)" && bun scripts/ops/replay-drill.ts
 *
 * It deletes three people with the operator's tool, and puts real dumps in the place of the running
 * database, under the running Auth, API and Storage, following the restore section of
 * docs/operations/account-data-runbook.md: one from before the deletions, with a disconnected copy
 * like production's `backup_20261213` in it; the same one again; and one from after them. Between, it
 * loses and damages records, stops halfway and lets two operators replay at once. It also changes
 * both stores in the same way, which only a checkpoint shows, and loses both.
 *
 * It only talks to the local container. If it stops halfway, run `stack.sh reset`.
 */
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { recordOf, recordText } from "../../supabase/functions/account-data/records.ts";

const URL_ = process.env["LOCAL_SUPABASE_URL"] ?? "";
const ANON = process.env["LOCAL_SUPABASE_ANON_KEY"] ?? "";
const SERVICE = process.env["LOCAL_SUPABASE_SERVICE_ROLE_KEY"] ?? "";
if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(URL_)) throw new Error("loopback only");

async function run(command: string[], input = "", env: Record<string, string> = {}) {
  const child = Bun.spawn(command, {
    stdin: new Blob([input]),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ...env },
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out: `${out}${err}`.trim(), code };
}
const container = (await run(["docker", "ps", "--format", "{{.Names}}"])).out
  .split("\n")
  .find((name) => name.startsWith("supabase_db_"));
if (!container) throw new Error("local stack is not running");
const inside = (...command: string[]) => [
  ..."docker exec -i -e PGPASSWORD=postgres".split(" "),
  container,
  ...command,
];
async function sql(text: string, database = "postgres", role = "supabase_admin") {
  const psql = `psql -h 127.0.0.1 -XqAt -v ON_ERROR_STOP=1 -U ${role} -d ${database}`.split(" ");
  const { out, code } = await run(inside(...psql), text);
  if (code !== 0) throw new Error(out);
  return out;
}
let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
  if (!ok) failed += 1;
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}${ok || !detail ? "" : `\n${detail}`}`);
};

const spare: string[] = [];
const folders = [0, 1].map(() => mkdtempSync(join(tmpdir(), "ff-drill-")));
const records = folders.flatMap((folder) => ["--records", folder]);
const tool = (...args: string[]) =>
  run(["bun", "scripts/ops/account-deletion.ts", ...args], "", {
    SUPABASE_URL: URL_,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE,
  });
const quiet = { auth: { persistSession: false, autoRefreshToken: false } };
const admin = createClient(URL_, SERVICE, {
  ...quiet,
  global: { headers: { "x-fortaflow-restore": "operator" } },
});

async function person() {
  const login = { email: `drill-${randomUUID()}@fortaflow.example.test`, password: randomUUID() };
  const made = await admin.auth.admin.createUser({ ...login, email_confirm: true });
  if (made.error) throw made.error;
  const id = made.data.user.id;
  const db = createClient(URL_, ANON, quiet);
  await db.auth.signInWithPassword(login);
  const strategy = await db.rpc("create_strategy", {
    p_strategy: {
      name: "Drill",
      description: "",
      market: "Forex",
      instruments: ["EUR/USD"],
      timeframe: "H1",
      sessions: [],
      entry_conditions: [],
      exit_conditions: [],
      actions: [],
      risk: {},
    },
    p_change_summary: "x",
    p_authoring: null,
    p_request_id: randomUUID(),
  });
  if (strategy.error) throw new Error(strategy.error.message);
  const image = await db.storage
    .from("journal-images")
    .upload(`${id}/a.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { contentType: "image/png" });
  if (image.error) throw image.error;
  return { id, login };
}

const ask = createClient(URL_, ANON, quiet);
/** What a person gets when they sign in and use the app: rows, and one upload. */
async function access(who: { id: string; login: { email: string; password: string } }) {
  const db = createClient(URL_, ANON, quiet);
  const login = !(await db.auth.signInWithPassword(who.login)).error;
  const rows = (await db.from("strategies").select("id")).data?.length ?? 0;
  const files = (await db.storage.from("journal-images").list(who.id)).data?.length ?? 0;
  const upload = !(
    await db.storage
      .from("journal-images")
      .upload(`${who.id}/${randomUUID()}.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        contentType: "image/png",
      })
  ).error;
  return { login, rows, files, upload };
}
const nothing = { login: false, rows: 0, files: 0, upload: false };
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

async function backUp(file: string) {
  const dump = await run(
    inside(..."pg_dump -h 127.0.0.1 -U supabase_admin -Fc -f".split(" "), file, "postgres"),
  );
  if (dump.code !== 0) throw new Error(dump.out);
}

/** The database is lost, receipts and all, and a backup is put in its place, closed. */
/** With the server's own key, as an edge function has it, and without the operator's word. */
const asServer = () => createClient(URL_, SERVICE, quiet);
async function restoreInPlace(file: string) {
  await sql("create database restored template template0 owner postgres", "template1");
  const restore = await run(
    inside(..."pg_restore -h 127.0.0.1 -U supabase_admin -d restored".split(" "), file),
  );
  const unexpected = restore.out
    .split("\n")
    .filter((l) => l.startsWith("pg_restore: error") && !/ensure_rls|event trigger/.test(l));
  if (unexpected.length > 0) throw new Error(unexpected.join("\n"));
  for (const script of ["restore-close", "after-restore"])
    await sql(readFileSync(`scripts/ops/${script}.sql`, "utf8"), "restored", "postgres");
  await sql(
    `do $$ declare s record; begin
       for s in select unnest(setconfig) c from pg_db_role_setting
                where setrole = 0 and setdatabase = (select oid from pg_database where datname = 'postgres') loop
         execute format('alter database restored set %I to %L', split_part(s.c, '=', 1), substr(s.c, strpos(s.c, '=') + 1));
       end loop; end $$`,
  );
  await sql(
    `alter database postgres with allow_connections false;
     alter database restored with allow_connections false;
     select pg_terminate_backend(pid) from pg_stat_activity where datname in ('postgres', 'restored') \\g /dev/null
     select pg_sleep(0.5) \\g /dev/null
     alter database postgres rename to lost;
     alter database restored rename to postgres;
     alter database postgres with allow_connections true;`,
    "template1",
  );
  for (let i = 0; i < 60; i += 1) {
    const api = await admin.from("account_deletion_receipts").select("id").limit(1);
    const auth = await admin.auth.admin.listUsers({ perPage: 1 });
    if (!api.error && !auth.error && !(await admin.storage.listBuckets()).error) break;
    await Bun.sleep(500);
  }
  // The API reads the setting that closes it a moment after it finds the new database. An operator
  // waits for that too (runbook); if it never comes, the checks below fail.
  for (let i = 0; i < 40; i += 1) {
    if ((await asServer().from("profiles").select("id").limit(1)).error) break;
    await Bun.sleep(250);
  }
}
const dropLost = () =>
  sql(
    "alter database lost with allow_connections true; drop database lost with (force)",
    "template1",
  );
/** The gate at the end of a restore. True when it opened. */
const open = async (settings = "") =>
  sql(
    `${settings}\n${readFileSync("scripts/ops/restore-open.sql", "utf8")}`,
    "postgres",
    "postgres",
  ).then(
    () => "opened",
    (error: unknown) => String(error),
  );
const recordFiles = (id: string) =>
  folders.flatMap((folder) =>
    readdirSync(folder)
      .filter((name) => name.startsWith(id))
      .map((name) => join(folder, name)),
  );
/** What the tool says to write down after a deletion. */
const codeOf = (out: string) => /--known-last "([0-9]+: [0-9a-f ]+)"/.exec(out)?.[1] ?? "";
/** Replay with a proof, as an operator would: told how many are later, look, and then say so. */
async function proven(proof: string[], ...rest: string[]) {
  const first = await tool("replay", ...proof, ...rest);
  const later = /(\d+) (?:deletions are later|records are not in)/.exec(first.out)?.[1];
  return later ? tool("replay", ...proof, "--accept-newer", later, ...rest) : first;
}
const receiptOf = (out: string) => /receipt ([0-9a-f-]{36})/.exec(out)![1]!;

try {
  const [gone, second, third, stays] = [
    await person(),
    await person(),
    await person(),
    await person(),
  ];
  await sql(
    `create schema backup_20261213;
     create table backup_20261213.profiles as select * from public.profiles;
     create table backup_20261213.strategies as select * from public.strategies;`,
    "postgres",
    "postgres",
  );
  await backUp("/tmp/before.dump");

  const first = await tool("delete", "--user", gone.id, ...records);
  check("the copy stops the deletion", first.out.includes("copies_remain"), first.out);
  await sql("drop schema backup_20261213 cascade");
  const receipts: string[] = [];
  let written = "";
  for (const who of [gone, second, third]) {
    const { out, code } = await tool("delete", "--user", who.id, ...records);
    check("without it the deletion completes", code === 0, out);
    receipts.push(receiptOf(out));
    written = codeOf(out);
  }
  check("the logins are gone", same(await access(gone), nothing));
  const vault = mkdtempSync(join(tmpdir(), "ff-checkpoint-"));
  spare.push(vault);
  const made = await tool("checkpoint", "--first", "--out", vault, ...records);
  check(
    "a checkpoint is made",
    made.code === 0 && made.out.includes("Last deletion: number"),
    made.out,
  );
  const proof = [
    "--checkpoint",
    join(vault, readdirSync(vault)[0]!),
    "--fingerprint",
    /^ +((?:[0-9a-f]{8} ?){8})$/m.exec(made.out)![1]!,
  ];
  // Another person's note may name somebody who left. That is not a return.
  await admin
    .from("profiles")
    .update({ name: `knew ${gone.id}` })
    .eq("id", stays.id);
  await backUp("/tmp/after.dump");

  // --- A backup from BEFORE the deletions.
  await restoreInPlace("/tmp/before.dump");
  const back = await access(gone);
  check("RESURRECTED: the login of a deleted person works again", back.login);
  check(
    "but while closed it reaches nothing",
    same({ ...back, login: false }, nothing),
    JSON.stringify(back),
  );
  check(
    "nor does anybody without a login",
    (await ask.from("profiles").select("id")).error !== null,
  );
  const server = await asServer().from("profiles").select("id");
  check(
    "nor does the server's own key, which every edge function uses",
    server.error?.message === "closed after a restore",
    JSON.stringify(server),
  );
  check(
    "it cannot be opened yet",
    (await open()).includes("not opened: no outside deletion records"),
  );

  // Somebody can write to both stores, and makes the same change in both. Every record has a right
  // checksum and the two agree, so only the checkpoint tells.
  const tampered = async (change: (folder: string) => Promise<void> | void) => {
    const pair = [0, 1].map(() => mkdtempSync(join(tmpdir(), "ff-drill-")));
    spare.push(...pair);
    for (const [i, folder] of folders.entries()) {
      for (const name of readdirSync(folder))
        copyFileSync(join(folder, name), join(pair[i]!, name));
      await change(pair[i]!);
    }
    return pair.flatMap((folder) => ["--records", folder]);
  };
  /** Every trace of a deletion in a folder, or only its record. */
  const forget = (folder: string, id: string, also = true) => {
    for (const name of readdirSync(folder)) {
      const text = readFileSync(join(folder, name), "utf8");
      if (name.startsWith(id) || (also && name.startsWith("no-") && text.includes(id)))
        rmSync(join(folder, name));
    }
  };
  const rewrite = (id: string, change: object) => async (folder: string) => {
    const at = join(folder, `${id}.completed.json`);
    const { record } = JSON.parse(readFileSync(at, "utf8"));
    writeFileSync(at, await recordText(recordOf({ ...record, ...change })));
  };
  const forged = randomUUID();
  const staysDigest = (await admin.rpc("account_subject_digest", { p_user: stays.id })).data;
  const cases: [string, RegExp, string[]][] = [
    [
      "the latest record removed from both, which leaves no gap",
      /missing {2}.*completed/,
      await tampered((folder) => forget(folder, receipts[2]!)),
    ],
    [
      "a record removed from both, and its number forgotten there",
      /has a number here and no record/,
      await tampered((folder) => forget(folder, receipts[1]!, false)),
    ],
    [
      "a record in both changed to somebody else",
      /changed {2}/,
      await tampered(rewrite(receipts[0]!, { subject_digest: "f".repeat(64) })),
    ],
    [
      "a made-up record in both, which would delete a customer",
      /1 records are not in the checkpoint/,
      await tampered(async (folder) => {
        const from = { id: forged, subject_digest: staysDigest, status: "completed" };
        const record = recordOf({
          ...from,
          deletion_no: 999,
          requested_at: new Date(0).toISOString(),
          deleting_at: new Date(0).toISOString(),
          finished_at: new Date(0).toISOString(),
          residual: {},
          mentioned: {},
          blockers: [],
          files_deleted: 0,
          remote_unresolved: 0,
          reason_code: null,
        });
        writeFileSync(join(folder, `${forged}.completed.json`), await recordText(record));
      }),
    ],
    [
      "both put back to before any deletion",
      /no deletion records here/,
      await tampered((folder) => {
        for (const name of readdirSync(folder)) rmSync(join(folder, name));
      }),
    ],
  ];
  for (const [what, says, pair] of cases) {
    const { out, code } = await tool("replay", "--delete", ...proof, ...pair);
    check(`refused: ${what}`, code === 2 && says.test(out), out);
  }
  const loaded = await admin
    .from("account_deletion_receipts")
    .select("id", { count: "exact", head: true })
    .in("id", [...receipts, forged]);
  check("and none of that reached the database", loaded.count === 0 && (await access(stays)).login);
  const wrong = await tool("replay", ...proof.slice(0, 3), "0".repeat(64), ...records);
  check("a checkpoint with another fingerprint is refused", wrong.code === 2, wrong.out);

  const empty = [0, 1].map(() => mkdtempSync(join(tmpdir(), "ff-drill-")));
  const none = await tool(
    "replay",
    "--no-checkpoint",
    ...empty.flatMap((folder) => ["--records", folder]),
  );
  check("without the records the replay refuses", none.code === 2, none.out);
  // The middle deletion's records are lost from both places.
  for (const [i, folder] of folders.entries())
    for (const name of readdirSync(folder)) copyFileSync(join(folder, name), join(empty[i]!, name));
  for (const folder of empty) forget(folder, receipts[1]!);
  const gap = await tool(
    "replay",
    "--no-checkpoint",
    ...empty.flatMap((folder) => ["--records", folder]),
  );
  check(
    "a record missing from every place is noticed",
    gap.code === 1 && gap.out.includes("record_missing"),
    gap.out,
  );
  for (const folder of empty) rmSync(folder, { recursive: true, force: true });
  const oneSide = recordFiles(receipts[1]!)[0]!;
  const kept = readFileSync(oneSide);
  rmSync(oneSide);
  const single = await tool("replay", "--no-checkpoint", ...records);
  check(
    "and one missing from a single place",
    single.code === 2 && single.out.includes("not in every folder"),
    single.out,
  );
  writeFileSync(oneSide, "{");
  const damaged = await tool("replay", "--no-checkpoint", ...records);
  check("and a damaged one", damaged.code === 2 && damaged.out.includes("damaged"), damaged.out);
  writeFileSync(oneSide, kept);

  // Both stores lost: the checkpoint is a third copy.
  const anew = [0, 1].map(() => mkdtempSync(join(tmpdir(), "ff-drill-")));
  spare.push(...anew);
  const rebuilt = anew.flatMap((folder) => ["--records", folder]);
  const recovered = await tool("recover", ...proof, ...rebuilt);
  check(
    "lost from both stores, the records are written again",
    recovered.code === 0,
    recovered.out,
  );
  const over = await tool("recover", ...proof, ...rebuilt);
  check("but never over what is left", over.code === 2 && over.out.includes("evidence"), over.out);
  const found = await tool("replay", ...proof, ...rebuilt);
  check(
    "with them it finds all three and says not to open",
    found.code === 1 && [gone, second, third].every((who) => found.out.includes(`"${who.id}"`)),
    found.out,
  );
  check("it finds nobody else", !found.out.includes(stays.id), found.out);
  check("and reports the lost database beside this one", found.out.includes("database lost"));
  check("it still cannot be opened", (await open()).includes("not opened: 3 due"));
  await dropLost();
  const blocked = await tool("replay", "--no-checkpoint", ...records, "--delete");
  check(
    "the copy that came back stops the repeat too",
    blocked.out.includes("copies_remain"),
    blocked.out,
  );
  await sql("drop schema backup_20261213 cascade");

  // Stopped halfway: one is deleted again, the tool dies, and nothing is open.
  const half = await tool("delete", "--user", second.id, ...records);
  check(
    "a replay that stopped halfway leaves it closed",
    half.code === 0 && (await open()).includes("not opened: 2 due"),
    half.out,
  );
  // Two operators at once, neither knowing of the other.
  await Promise.all([
    tool("replay", "--no-checkpoint", ...records, "--delete"),
    tool("replay", "--no-checkpoint", ...records, "--delete"),
  ]);
  const done = await tool("replay", "--no-checkpoint", ...records, "--delete");
  check("two replays at once, and one more, end with nobody left", done.code === 0, done.out);
  check(
    "but without a proof kept elsewhere it stays closed",
    (await open()).includes("nothing proved that the records are complete"),
  );
  const shown = await proven(["--known-last", written], ...records);
  check("the code written down after the last deletion is a proof", shown.code === 0, shown.out);
  await admin
    .from("account_deletion_receipts")
    .insert({ subject_digest: "e".repeat(64), deleting_at: new Date().toISOString() });
  check(
    "a receipt added after the replay keeps it closed",
    /not opened: (0 due|the receipts changed)/.test(await open()),
  );
  await sql("delete from public.account_deletion_receipts where subject_digest = repeat('e', 64)");
  check("now it opens", (await open()) === "opened");
  for (const who of [gone, second, third]) {
    check("a deleted person has no login, row, file or upload", same(await access(who), nothing));
    const left = await admin.rpc("account_data_audit", {
      p_user: who.id,
      p_identifiers: [who.login.email],
    });
    check("and nothing of theirs is left", same(left.data?.held, {}), JSON.stringify(left));
  }
  const other = await access(stays);
  check(
    "the other person has everything",
    same(other, { login: true, rows: 1, files: 1, upload: true }),
    JSON.stringify(other),
  );

  // --- The same backup once more. The records of the repeats must not confuse it.
  await tool("save", ...records);
  await restoreInPlace("/tmp/before.dump");
  await dropLost();
  await sql("drop schema backup_20261213 cascade");
  check("restored a second time, the login works again", (await access(gone)).login);
  check("and is closed again", (await open()).includes("not opened"));
  // Nobody replayed. The next deletion would get the number of a lost one.
  const early = await tool("delete", "--user", stays.id, ...records);
  check(
    "a deletion on a database that went back is refused, and removes nothing",
    early.out.includes("records_conflict") && (await access(stays)).login,
    early.out,
  );
  const story = await tool("verify", ...records);
  check(
    "and a look shows what the database has lost",
    story.code === 1 && story.out.includes("is not in the database"),
    story.out,
  );
  // The repeats made new records. A person has to say how many they expect.
  const more = await tool("replay", ...proof, ...records, "--delete");
  const count = /(\d+) records are not in the checkpoint/.exec(more.out)?.[1] ?? "";
  check("newer records wait for a person", more.code === 2 && Number(count) > 0, more.out);
  const again = await tool("replay", ...proof, "--accept-newer", count, ...records, "--delete");
  check(
    "the replay deletes them again",
    again.code === 0 && (await open()) === "opened",
    again.out,
  );
  check("and the login is gone again", same(await access(gone), nothing));

  // --- A backup from AFTER the deletions.
  await tool("save", ...records);
  const next = await tool("checkpoint", ...proof, "--out", vault, ...records);
  check("the next checkpoint builds on the last", next.code === 0, next.out);
  // This one also holds records that an earlier replay had read.
  await backUp("/tmp/later.dump");
  await restoreInPlace("/tmp/after.dump");
  await dropLost();
  const late = await proven(["--known-last", written], ...records);
  check(
    "a later backup needs no deletion, whatever a friend wrote",
    late.code === 0 && (await open()) === "opened",
    late.out,
  );
  check("and nobody came back", same(await access(gone), nothing) && (await access(stays)).login);
  await restoreInPlace("/tmp/later.dump");
  await dropLost();
  check(
    "an earlier replay does not open a newer restore",
    (await open()).includes("since it was closed"),
  );
  const last = await proven(["--known-last", written], ...records);
  check("reading the records again does", last.code === 0 && (await open()) === "opened", last.out);
  await tool("delete", "--user", stays.id, ...records);
} finally {
  await run(inside("rm", "-f", "/tmp/before.dump", "/tmp/after.dump", "/tmp/later.dump"));
  for (const folder of [...folders, ...spare]) rmSync(folder, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
