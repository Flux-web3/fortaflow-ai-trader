/**
 * LOCAL drill: does a restored backup bring deleted people back, and does the replay remove them?
 *
 *   eval "$(scripts/local-supabase/stack.sh env)" && bun scripts/ops/replay-drill.ts
 *
 * It takes a real dump, with a disconnected copy in it like production's `backup_20261213`;
 * removes the copy and deletes a person with the operator's tool; restores the dump into a new
 * database and puts it in the place of the old one, under the running Auth, API and Storage; then
 * follows the restore section of docs/operations/account-data-runbook.md.
 *
 * It only talks to the local container. If it stops halfway, run `stack.sh reset`.
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";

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

const folders = [0, 1].map(() => mkdtempSync(join(tmpdir(), "ff-drill-")));
const records = folders.flatMap((folder) => ["--records", folder]);
const tool = (...args: string[]) =>
  run(["bun", "scripts/ops/account-deletion.ts", ...args], "", {
    SUPABASE_URL: URL_,
    SUPABASE_SERVICE_ROLE_KEY: SERVICE,
  });
const quiet = { auth: { persistSession: false, autoRefreshToken: false } };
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
    .upload(`${id}/a.png`, new Uint8Array([0x89, 0x50, 0x4e, 0x47]), { contentType: "image/png" });
  if (image.error) throw image.error;
  return { id, login };
}
const signsIn = async (login: { email: string; password: string }) =>
  !(await createClient(URL_, ANON, quiet).auth.signInWithPassword(login)).error;

try {
  const [gone, stays] = [await person(), await person()];
  await sql(
    `create schema backup_20261213;
     create table backup_20261213.profiles as select * from public.profiles;
     create table backup_20261213.strategies as select * from public.strategies;`,
    "postgres",
    "postgres",
  );
  const dump = await run(
    inside(..."pg_dump -h 127.0.0.1 -U supabase_admin -Fc -f /tmp/replay.dump postgres".split(" ")),
  );
  check("a backup is taken, with the disconnected copy in it", dump.code === 0, dump.out);

  const first = await tool("delete", "--user", gone.id, ...records);
  check("the copy stops the deletion", first.out.includes("copies_remain"), first.out);
  await sql("drop schema backup_20261213 cascade");
  const second = await tool("delete", "--user", gone.id, ...records);
  check("without it the deletion completes", second.code === 0, second.out);
  check("the login is gone", !(await signsIn(gone.login)));

  // The database is lost, receipts and all, and the backup is put in its place.
  await sql("create database restored template template0 owner postgres", "template1");
  const restore = await run(
    inside(..."pg_restore -h 127.0.0.1 -U supabase_admin -d restored /tmp/replay.dump".split(" ")),
  );
  const unexpected = restore.out
    .split("\n")
    .filter((l) => l.startsWith("pg_restore: error") && !/ensure_rls|event trigger/.test(l));
  check("the backup restores", unexpected.length === 0, unexpected.join("\n"));
  await sql(readFileSync("scripts/ops/after-restore.sql", "utf8"), "restored", "postgres");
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
    if (!api.error && (await signsIn(stays.login))) break;
    await Bun.sleep(500);
  }
  check("RESURRECTED: the deleted person can sign in again", await signsIn(gone.login));

  const empty = [0, 1].map(() => mkdtempSync(join(tmpdir(), "ff-drill-")));
  const none = await tool("replay", ...empty.flatMap((folder) => ["--records", folder]));
  for (const folder of empty) rmSync(folder, { recursive: true, force: true });
  check("without the records the replay refuses", none.code === 2, none.out);
  const found = await tool("replay", ...records);
  check(
    "with them it finds the person and says not to open",
    found.code === 1 && found.out.includes(`"${gone.id}"`) && found.out.includes("STOP"),
    found.out,
  );
  check("it finds nobody else", !found.out.includes(stays.id), found.out);
  check("and reports the lost database beside this one", found.out.includes("database lost"));
  await sql(
    "alter database lost with allow_connections true; drop database lost with (force)",
    "template1",
  );

  const blocked = await tool("replay", ...records, "--delete");
  check(
    "the copy that came back with the backup stops the repeat too",
    blocked.code === 1 && blocked.out.includes("copies_remain"),
    blocked.out,
  );
  await sql("drop schema backup_20261213 cascade");
  const done = await tool("replay", ...records, "--delete");
  check("without it the person is deleted again and it may open", done.code === 0, done.out);
  check("the login is gone for good", !(await signsIn(gone.login)));
  const left = await admin.rpc("account_footprint", { p_user: gone.id });
  check("nothing of theirs is left", JSON.stringify(left.data) === "{}", JSON.stringify(left));
  const others = await admin.from("strategies").select("id").eq("user_id", stays.id);
  check(
    "the other person signs in and has their work",
    (await signsIn(stays.login)) && others.data?.length === 1,
  );
  await tool("delete", "--user", stays.id, ...records);
} finally {
  await run(inside("rm", "-f", "/tmp/replay.dump"));
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
