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
 * both stores in the same way, which only a checkpoint shows, and loses both. Checkpoints are signed
 * with deletion-seal.ts, and the drill takes them away, puts old ones back and signs with another key.
 * While each database is put in place, requests with every kind of key keep coming: none may ever
 * see a deleted person. Once the script that closes it is forgotten, and it has to close by itself.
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
import { connect, overDatabase } from "./operator-db.ts";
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
const port = /:(\d+)$/m.exec((await run(["docker", "port", container, "5432/tcp"])).out)![1]!;
const DB_URL = `postgresql://postgres:postgres@127.0.0.1:${port}/postgres`;
const tool = (...args: string[]) =>
  run(["bun", "scripts/ops/account-deletion.ts", ...args], "", {
    SUPABASE_URL: URL_,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE,
    SUPABASE_DB_URL: DB_URL,
  });

// The custodian, with a key and a passphrase of their own.
const custody = mkdtempSync(join(tmpdir(), "ff-custody-"));
const seen = mkdtempSync(join(tmpdir(), "ff-witness-"));
spare.push(custody, seen);
const custodian = (...args: string[]) =>
  run(["bun", "scripts/ops/deletion-seal.ts", ...args], "", {
    DELETION_SEAL_PASSPHRASE: "drill only, not a secret",
  });
async function newKey(file: string) {
  const { out, code } = await custodian("key", "--out", file);
  if (code !== 0) throw new Error(out);
  return /^ +([A-Za-z0-9+/]{43}=)$/m.exec(out)![1]!;
}
const PRIVATE = join(custody, "key.pem");
const PUBLIC = await newKey(PRIVATE);
const witness = ["--witness", seen, "--key", PUBLIC];
const fresh = [...witness, "--max-age", "24"];
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
const quiet = { auth: { persistSession: false, autoRefreshToken: false } };
/** The operator, over a connection of their own: the API gives nothing while it is closed. */
const operator = async <T>(what: (db: ReturnType<typeof createClient>) => PromiseLike<T>) => {
  const sql = connect(DB_URL, new URL(URL_));
  try {
    return await what(overDatabase(createClient(URL_, SERVICE, quiet), sql));
  } finally {
    await sql.close();
  }
};
const admin = createClient(URL_, SERVICE, quiet);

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
    .upload(`${id}/a.png`, PNG, { contentType: "image/png" });
  if (image.error) throw image.error;
  const { access_token: jwt, refresh_token: refresh } = (await db.auth.getSession()).data.session!;
  const path = `${id}/later.png`;
  const link = await db.storage.from("journal-images").createSignedUploadUrl(path);
  if (link.error) throw link.error;
  return { id, login, jwt, refresh, link: { path, token: link.data.token } };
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
  const list = await sql(readFileSync("scripts/ops/backup-gate/fingerprint.sql", "utf8"));
  writeFileSync(join(custody, `${file.split("/").pop()}.txt`), `${list}\n`);
}
/** The report that somebody has to sign after a real restore: only the machine's half of it. */
const accept = (phase: "integrity" | "final", file: string) =>
  run(
    [
      "bash",
      "scripts/ops/release/restore-acceptance.sh",
      phase,
      join(custody, `${file.split("/").pop()}.txt`),
    ],
    "",
    { SUPABASE_DB_URL: DB_URL },
  );

/** With the server's own key, as an edge function has it. */
const asServer = () => createClient(URL_, SERVICE, quiet);

/**
 * Asks without a pause, in every way there is, for somebody who is only in the restored copy.
 * Whatever this finds, a deleted person was back for that long.
 */
function watch(who: Awaited<ReturnType<typeof person>>) {
  const found: string[] = [];
  let asked = 0;
  let on = true;
  const ways: [string, () => Promise<boolean>][] = [
    [
      "the server's key",
      async () =>
        ((await asServer().from("profiles").select("id").eq("id", who.id)).data ?? []).length > 0,
    ],
    [
      "a token from before",
      async () => {
        const headers = { Authorization: `Bearer ${who.jwt}` };
        const db = createClient(URL_, ANON, { ...quiet, global: { headers } });
        return ((await db.from("strategies").select("id")).data ?? []).length > 0;
      },
    ],
    [
      "the old password",
      async () => !(await createClient(URL_, ANON, quiet).auth.signInWithPassword(who.login)).error,
    ],
    [
      "an old session",
      async () =>
        !(await createClient(URL_, ANON, quiet).auth.refreshSession({ refresh_token: who.refresh }))
          .error,
    ],
    [
      "an old upload link",
      async () =>
        !(
          await ask.storage
            .from("journal-images")
            .uploadToSignedUrl(who.link.path, who.link.token, PNG, { contentType: "image/png" })
        ).error,
    ],
  ];
  const loops = ways.map(async ([way, look]) => {
    while (on) {
      if (await look().catch(() => false)) found.push(way);
      asked += 1;
      await Bun.sleep(5);
    }
  });
  return async () => {
    on = false;
    await Promise.all(loops);
    return { found: [...new Set(found)], asked };
  };
}

/** Close the running database. It ends every connection, so Auth and Storage first have to find it again. */
async function closeNow() {
  await sql(readFileSync("scripts/ops/restore-close.sql", "utf8"), "postgres", "postgres");
  for (let i = 0; i < 40; i += 1) {
    const auth = await admin.auth.admin.listUsers({ perPage: 1 });
    if (!auth.error && !(await admin.storage.listBuckets()).error) return;
    await Bun.sleep(250);
  }
}

/** The database is lost, receipts and all, and a backup is put in its place, closed before that. */
async function restoreInPlace(file: string, close = true) {
  await sql("create database restored template template0 owner postgres", "template1");
  const restore = await run(
    inside(..."pg_restore -h 127.0.0.1 -U supabase_admin -d restored".split(" "), file),
  );
  const unexpected = restore.out
    .split("\n")
    .filter((l) => l.startsWith("pg_restore: error") && !/ensure_rls|event trigger/.test(l));
  if (unexpected.length > 0) throw new Error(unexpected.join("\n"));
  for (const script of close ? ["restore-close", "after-restore"] : ["after-restore"])
    await sql(readFileSync(`scripts/ops/${script}.sql`, "utf8"), "restored", "postgres");
  await sql(
    `do $$ declare s record; begin
       for s in select unnest(setconfig) c from pg_db_role_setting
                where setrole = 0 and setdatabase = (select oid from pg_database where datname = 'postgres') loop
         execute format('alter database restored set %I to %L', split_part(s.c, '=', 1), substr(s.c, strpos(s.c, '=') + 1));
       end loop; end $$`,
  );
  const stop = watch(gone);
  await Bun.sleep(300);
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
  // Until every service has found the new database, and some time after. Nothing is waited for before it counts.
  for (let i = 0; i < 60; i += 1) {
    const api = (await asServer().from("profiles").select("id").limit(1)).error;
    const auth = await admin.auth.admin.listUsers({ perPage: 1 });
    const storage = await admin.storage.listBuckets();
    if (
      /denied for schema|after a restore/.test(api?.message ?? "") &&
      !auth.error &&
      !storage.error
    )
      break;
    await Bun.sleep(250);
  }
  await Bun.sleep(3000);
  const { found, asked } = await stop();
  check(
    `while it was put in place, not one of the requests found a deleted person${close ? "" : " (it closed by itself)"}`,
    found.length === 0 && asked > 100,
    `${asked} requests; found with: ${found.join(", ")}`,
  );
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

const [gone, second, third, stays] = [
  await person(),
  await person(),
  await person(),
  await person(),
];
try {
  // Before the first deletion there has to be a signed checkpoint, of nothing if need be.
  const vault = mkdtempSync(join(tmpdir(), "ff-checkpoint-"));
  spare.push(vault);
  const early0 = await tool("delete", "--user", gone.id, ...records, ...fresh);
  check(
    "without a signed checkpoint nothing is deleted",
    early0.out.includes("history_unproven") && (await access(gone)).login,
    early0.out,
  );
  /** The operator makes a checkpoint, the custodian signs it, and the operator hands it over. */
  let signed: { file: string; seal: string; print: string } | null = null;
  const seal = async () => {
    const before = new Set(readdirSync(vault));
    const last = signed
      ? ["--checkpoint", signed.file, "--fingerprint", signed.print]
      : ["--first"];
    const made = await tool("checkpoint", ...last, "--out", vault, ...records);
    if (made.code !== 0) return made;
    const print = /^ +((?:[0-9a-f]{8} ?){8})$/m.exec(made.out)![1]!;
    const file = join(
      vault,
      readdirSync(vault).find((name) => !before.has(name))!,
    );
    const sign = await custodian(
      ...[
        "sign",
        "--private",
        PRIVATE,
        "--checkpoint",
        file,
        "--fingerprint",
        print,
        "--out",
        custody,
      ],
      ...(signed ? ["--last-checkpoint", signed.file, "--last-seal", signed.seal] : ["--first"]),
    );
    if (sign.code !== 0) return sign;
    const at = /^OK +(.*seal-\d+\.json):/m.exec(sign.out)![1]!;
    signed = { file, seal: at, print };
    const given = await tool("publish", "--seal", at, ...fresh);
    return { out: made.out + sign.out + given.out, code: given.code };
  };
  const genesis = await seal();
  check(
    "the first checkpoint is made, signed and given to the witness",
    genesis.code === 0,
    genesis.out,
  );
  await sql(
    `create schema backup_20261213;
     create table backup_20261213.profiles as select * from public.profiles;
     create table backup_20261213.strategies as select * from public.strategies;`,
    "postgres",
    "postgres",
  );
  await backUp("/tmp/before.dump");

  const first = await tool("delete", "--user", gone.id, ...records, ...fresh);
  check("the copy stops the deletion", first.out.includes("copies_remain"), first.out);
  await sql("drop schema backup_20261213 cascade");
  const receipts: string[] = [];
  let written = "";
  for (const who of [gone, second, third]) {
    const { out, code } = await tool("delete", "--user", who.id, ...records, ...fresh);
    check("without it the deletion completes", code === 0, out);
    receipts.push(receiptOf(out));
    written = codeOf(out);
  }
  check("the logins are gone", same(await access(gone), nothing));
  const made = await seal();
  check(
    "a checkpoint is made",
    made.code === 0 && made.out.includes("Last deletion: number"),
    made.out,
  );
  const proof = ["--checkpoint", signed!.file, "--fingerprint", signed!.print];
  const bySeal = ["--checkpoint", signed!.file, "--seal", signed!.seal];
  // Another person's note may name somebody who left. That is not a return.
  await admin
    .from("profiles")
    .update({ name: `knew ${gone.id}` })
    .eq("id", stays.id);
  await backUp("/tmp/after.dump");

  // --- A backup from BEFORE the deletions.
  await restoreInPlace("/tmp/before.dump");
  const whole = await accept("integrity", "/tmp/before.dump");
  check("the acceptance report finds everything that was backed up", whole.code === 0, whole.out);
  const early = await accept("final", "/tmp/before.dump");
  check(
    "and does not accept it before the deletions are repeated",
    early.code === 1 &&
      /FAIL {2}nobody on record as deleted|FAIL {2}a replay of the deletions/.test(early.out),
    early.out,
  );
  const inCopy = await sql(`select count(*) from auth.users where id = '${gone.id}'`);
  check("RESURRECTED: a deleted person's login is in it again", inCopy === "1");
  check("but it does not work, and reaches nothing", same(await access(gone), nothing));
  check("nor can anybody else sign in", same(await access(stays), nothing));
  check(
    "nor does anybody without a login get anything",
    (await ask.from("profiles").select("id")).error !== null,
  );
  const server = await asServer().from("profiles").select("id");
  check(
    "nor does the server's own key, which every edge function uses",
    server.error?.code === "42501",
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
  const staysDigest = await sql(`select public.account_subject_digest('${stays.id}')`);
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
    const { out, code } = await tool("replay", "--delete", ...proof, ...witness, ...pair);
    check(`refused: ${what}`, code === 2 && says.test(out), out);
  }

  // The same with the witness: taken away, put back, written by somebody else.
  const another = join(custody, "other.pem");
  const otherKey = await newKey(another);
  const witnessed = (change: (folder: string) => void, key = PUBLIC) => {
    const copy = mkdtempSync(join(tmpdir(), "ff-witness-"));
    spare.push(copy);
    for (const name of readdirSync(seen)) copyFileSync(join(seen, name), join(copy, name));
    change(copy);
    return ["--witness", copy, "--key", key];
  };
  const latest = Math.max(
    ...readdirSync(seen).flatMap(
      (name) => /^no-(\d+)\.json$/.exec(name)?.slice(1).map(Number) ?? [],
    ),
  );
  const nobody = () => {};
  const lostLast = await tampered((folder) => forget(folder, receipts[2]!));
  const wrongs: [string, RegExp, string[], string[]][] = [
    [
      "no checkpoint with the witness",
      /has no signed checkpoint/,
      witnessed((at) =>
        readdirSync(at).forEach((n) => n.startsWith("seal-") && rmSync(join(at, n))),
      ),
      records,
    ],
    [
      "the first of two checkpoints missing",
      /checkpoint 1 is missing/,
      witnessed((at) => rmSync(join(at, "seal-1.json"))),
      records,
    ],
    [
      "one letter changed in a checkpoint",
      /not signed with the key/,
      witnessed((at) => {
        const file = join(at, "seal-2.json");
        const text = readFileSync(file, "utf8");
        // Whatever the letter was, it is another one now.
        const changed = text.replace(/(?<="checkpoint":")./, (was) => (was === "0" ? "1" : "0"));
        if (changed === text) throw new Error("the drill changed nothing");
        writeFileSync(file, changed);
      }),
      records,
    ],
    [
      "checkpoints signed with another key",
      /not signed with the key/,
      witnessed(nobody, otherKey),
      records,
    ],
    [
      "a deletion the witness never saw",
      new RegExp(`deletion ${latest} was never witnessed`),
      witnessed((at) => {
        rmSync(join(at, `no-${latest}.json`));
        rmSync(join(at, "seal-2.json"));
      }),
      records,
    ],
    [
      "the latest gone from both stores, with only the first checkpoint and its code as proof",
      new RegExp(`deletion ${latest} was witnessed and has no record`),
      witnessed((at) => rmSync(join(at, "seal-2.json"))),
      lostLast,
    ],
    [
      "the latest gone from the stores AND the witness: the signature remembers",
      new RegExp(`deletion ${latest}, which was signed, is missing`),
      witnessed((at) => rmSync(join(at, `no-${latest}.json`))),
      lostLast,
    ],
  ];
  // --known-last of a deletion before the lost one: the person's note was old.
  const older = JSON.parse(readFileSync(join(seen, `no-${latest - 1}.json`), "utf8")) as {
    deletion_no: number;
    chain: string;
  };
  const oldNote = ["--known-last", `${older.deletion_no}:${older.chain.slice(0, 32)}`];
  for (const [what, says, by, from] of wrongs) {
    const { out, code } =
      from === lostLast
        ? await tool("replay", "--delete", ...oldNote, ...by, ...from)
        : await tool("replay", "--delete", ...proof, ...by, ...from);
    check(`refused: ${what}`, code === 2 && says.test(out), out);
  }
  const loaded = await sql(
    `select count(*) from public.account_deletion_receipts where id in (${[...receipts, forged].map((id) => `'${id}'`).join()})`,
  );
  const intact = await sql(`select count(*) from public.strategies where user_id = '${stays.id}'`);
  check("and none of that reached the database", loaded === "0" && intact === "1");
  const wrong = await tool("replay", ...proof.slice(0, 3), "0".repeat(64), ...witness, ...records);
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
    "--no-witness",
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
  const found = await tool("replay", ...bySeal, ...witness, ...rebuilt);
  check(
    "with them it finds all three and says not to open",
    found.code === 1 && [gone, second, third].every((who) => found.out.includes(`"${who.id}"`)),
    found.out,
  );
  check("it finds nobody else", !found.out.includes(stays.id), found.out);
  check("and reports the lost database beside this one", found.out.includes("database lost"));
  check("it still cannot be opened", (await open()).includes("not opened: 3 due"));
  await dropLost();
  const blocked = await tool("replay", "--no-checkpoint", ...witness, ...records, "--delete");
  check(
    "the copy that came back stops the repeat too",
    blocked.out.includes("copies_remain"),
    blocked.out,
  );
  await sql("drop schema backup_20261213 cascade");

  // Stopped halfway: one is deleted again, the tool dies, and nothing is open.
  const ordinary = await tool("delete", "--user", second.id, ...records, ...fresh);
  check(
    "while it is closed only a replay deletes",
    ordinary.out.includes("history_unproven"),
    ordinary.out,
  );
  const trap = `create function public.zz_no() returns trigger language plpgsql as $f$ begin
      if old.id <> '${second.id}' then raise exception 'no'; end if; return old; end $f$;
    create trigger zz_no before delete on public.profiles for each row execute function public.zz_no()`;
  await sql(trap);
  const half = await tool("replay", "--no-checkpoint", ...witness, ...records, "--delete");
  await sql("drop trigger zz_no on public.profiles; drop function public.zz_no()");
  check(
    "a replay that stopped halfway leaves it closed",
    half.code === 1 && (await open()).includes("not opened: 2 due"),
    half.out,
  );
  // Two operators at once, neither knowing of the other.
  await Promise.all([
    tool("replay", "--no-checkpoint", ...witness, ...records, "--delete"),
    tool("replay", "--no-checkpoint", ...witness, ...records, "--delete"),
  ]);
  const done = await tool("replay", "--no-checkpoint", ...witness, ...records, "--delete");
  check("two replays at once, and one more, end with nobody left", done.code === 0, done.out);
  check(
    "but without a proof kept elsewhere it stays closed",
    (await open()).includes("nothing proved that the records are complete"),
  );
  // The code is right, but the witness is lost: nothing says that no deletion came after it.
  const unseen = await proven(["--known-last", written], "--no-witness", ...records);
  check(
    "a proof without the witness is not enough either",
    unseen.code === 0 && (await open()).includes("nothing proved that the records are complete"),
    unseen.out,
  );
  const shown = await proven(["--known-last", written], ...witness, ...records);
  check("the code written down after the last deletion is a proof", shown.code === 0, shown.out);
  await operator((db) =>
    db
      .from("account_deletion_receipts")
      .insert({ subject_digest: "e".repeat(64), deleting_at: new Date().toISOString() } as never),
  );
  check(
    "a receipt added after the replay keeps it closed",
    /not opened: (0 due|the receipts changed)/.test(await open()),
  );
  await sql("delete from public.account_deletion_receipts where subject_digest = repeat('e', 64)");
  check("now it opens", (await open()) === "opened");
  const accepted = await accept("final", "/tmp/before.dump");
  check("and the acceptance report passes", accepted.code === 0, accepted.out);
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
  await tool("save", ...records, ...witness);
  await restoreInPlace("/tmp/before.dump");
  await dropLost();
  await sql("drop schema backup_20261213 cascade");
  check("restored a second time, it is closed again", (await open()).includes("not opened"));
  check(
    "two people opened it by mistake: they said that nobody was ever deleted",
    (await open("set fortaflow.no_deletions_ever = 'on';")) === "opened",
  );
  // Nobody replayed. The next deletion would get the number of a lost one.
  const tooSoon = await tool("delete", "--user", stays.id, ...records, ...fresh);
  check(
    "a deletion on a database that went back is refused, and removes nothing",
    tooSoon.out.includes("records_conflict") && (await access(stays)).login,
    tooSoon.out,
  );
  const story = await tool("verify", ...records);
  check(
    "and a look shows what the database has lost",
    story.code === 1 && story.out.includes("is not in the database"),
    story.out,
  );
  await closeNow();
  check(
    "a running database is closed at once too",
    same(await access(stays), nothing) &&
      (await asServer().from("profiles").select("id")).error !== null,
  );
  // The repeats made new records. A person has to say how many they expect.
  const more = await tool("replay", ...proof, ...witness, ...records, "--delete");
  const count = /(\d+) records are not in the checkpoint/.exec(more.out)?.[1] ?? "";
  check("newer records wait for a person", more.code === 2 && Number(count) > 0, more.out);
  const again = await tool(
    "replay",
    ...proof,
    "--accept-newer",
    count,
    ...witness,
    ...records,
    "--delete",
  );
  check(
    "the replay deletes them again",
    again.code === 0 && (await open()) === "opened",
    again.out,
  );
  check("and the login is gone again", same(await access(gone), nothing));

  // --- A backup from AFTER the deletions.
  await tool("save", ...records, ...witness);
  const next = await seal();
  check("the next checkpoint builds on the last", next.code === 0, next.out);
  // This one also holds records that an earlier replay had read.
  await backUp("/tmp/later.dump");
  // Somebody restored it and forgot to close it.
  await restoreInPlace("/tmp/after.dump", false);
  await dropLost();
  const alone = await asServer().from("profiles").select("id");
  check(
    "forgotten, it is closed all the same",
    alone.error?.message === "closed after a restore" && same(await access(stays), nothing),
    JSON.stringify(alone),
  );
  const unclosed = await open();
  check(
    "and has to be closed by hand to be opened",
    unclosed.includes("run restore-close.sql"),
    unclosed,
  );
  await closeNow();
  const late = await proven(["--known-last", written], ...witness, ...records);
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
  const last = await proven(["--known-last", written], ...witness, ...records);
  check("reading the records again does", last.code === 0 && (await open()) === "opened", last.out);
  const end = await tool("delete", "--user", stays.id, ...records, ...fresh);
  check("deletions go on afterwards", end.code === 0, end.out);
} finally {
  await run(inside("rm", "-f", "/tmp/before.dump", "/tmp/after.dump", "/tmp/later.dump"));
  for (const folder of [...folders, ...spare]) rmSync(folder, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
