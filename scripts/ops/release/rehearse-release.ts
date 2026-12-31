/**
 * LOCAL rehearsal of the production release, from the database that production has today (0000-0024).
 *
 *   stack.sh reset-at 0024 && bun scripts/ops/release/rehearse-release.ts
 *
 * It runs the same migrate.sh and backup-gate.sh that an operator runs, on test data with the odd things that production
 * has: a disconnected copy, and a ledger with more columns. Forwards one by one, back one by one, and wherever somebody
 * could go wrong: out of order, a changed file, a broken connection, a lock, two people at once, and a rollback that would throw away
 * records. Then a restored copy is damaged in every way that the acceptance report has to notice.
 *
 * It only talks to the local container, and leaves its database at the end of the release. Run `stack.sh reset` after it.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
const names = (await run(["docker", "ps", "--format", "{{.Names}}"])).out.split("\n");
const container = names.find((name) => name.startsWith("supabase_db_"));
if (!container) throw new Error("local stack is not running");
const inside = (...command: string[]) => [
  ..."docker exec -i -e PGPASSWORD=postgres".split(" "),
  container,
  ...command,
];
async function sql(text: string, database = "postgres", role = "postgres") {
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
const migrate = (...args: string[]) => run(["bash", "scripts/ops/release/migrate.sh", ...args]);
const LIST = readFileSync("scripts/ops/backup-gate/fingerprint.sql", "utf8");
/** Everything the database is: every row by content, every definition, every permission. */
const state = (database = "postgres") => sql(LIST, database, "supabase_admin");
const file = (path: string) => readFileSync(path, "utf8");
const ledger = () =>
  sql(
    "select string_agg(version, ' ' order by version) from supabase_migrations.schema_migrations",
  );
const ORDER = file("scripts/ops/release/order.txt")
  .split("\n")
  .filter((line) => line && !line.startsWith("#"))
  .map((line) => line.split(" ")[0]!);
const work = mkdtempSync(join(tmpdir(), "ff-release-"));

try {
  const start = (await ledger()).split(" ");
  if (start.length !== 25 || start.at(-1) !== "0024")
    throw new Error("run stack.sh reset-at 0024 first");
  // What production has and a new database does not.
  await sql(`
    alter table supabase_migrations.schema_migrations add if not exists created_by text, add if not exists idempotency_key text, add if not exists rollback text[];
    create schema backup_20261213;
    ${["profiles", "strategies", "strategy_versions", "backtests", "backtest_trades"].map((t) => `create table backup_20261213.${t} as select * from public.${t};`).join("\n")}
    create table backup_20261213.schema_migrations as select * from supabase_migrations.schema_migrations;`);

  // --- Forwards, with every other choice refused at every step ----------------------------------------
  const states = [await state()];
  for (const [i, version] of ORDER.entries()) {
    const others = await Promise.all(
      ORDER.filter((v) => v !== version).map((v) => migrate("apply", "local", v)),
    );
    const undo = await migrate("rollback", "local", ORDER[i]!);
    check(
      `before ${version}: any other migration is refused, and so is undoing it`,
      [...others, undo].every((r) => r.code === 1) && (await state()) === states[i],
    );
    const done = await migrate("apply", "local", version);
    check(`${version} applies`, done.code === 0 && done.out.includes(`${i + 1} of 7`), done.out);
    states.push(await state());
  }
  const again = await migrate("apply", "local", "0034");
  check("nothing can be applied twice", again.code === 1, again.out);
  for (const version of ["0025", "0026", "0027", "0035"])
    check(
      `${version} is not part of this release`,
      (await migrate("apply", "local", version)).code === 1,
    );

  // --- Records stop a rollback ------------------------------------------------------------------------
  await sql(
    "begin; insert into public.account_deletion_receipts (subject_digest) values (repeat('a', 64)); commit;",
  );
  const kept = await state();
  const refusals = [await migrate("rollback", "local", "0034")];
  check("0034 alone may go: it holds no receipt", refusals[0]!.code === 0, refusals[0]!.out);
  const guarded = await migrate("rollback", "local", "0033");
  check(
    "with a deletion receipt 0033 cannot be rolled back, and nothing changed",
    guarded.code === 1 &&
      guarded.out.includes("receipts exist") &&
      (await ledger()).endsWith("0033"),
    guarded.out,
  );
  check("0034 goes back on", (await migrate("apply", "local", "0034")).code === 0);
  check("and the receipt is still there", (await state()) === kept);
  await sql(
    "set session_replication_role = replica; delete from public.account_deletion_receipts where subject_digest = repeat('a', 64)",
    "postgres",
    "supabase_admin",
  );

  // --- Armed, closed, and back ------------------------------------------------------------------------
  await sql(file("scripts/ops/gate-arm.sql"));
  check(
    "the gate can be armed at the end of the release",
    (await sql("select public.database_gate_state()")) === "open",
  );
  await sql("alter role authenticator reset pgrst.db_pre_request; notify pgrst, 'reload config';");
  const disarmed = await sql("select public.database_gate_state()");
  await sql(file("scripts/ops/gate-arm.sql"));
  check(
    "it can be disarmed as the release page says, and armed again",
    disarmed === "unarmed" && (await sql("select public.database_gate_state()")) === "open",
    disarmed,
  );
  await sql("update public.database_gate set identity = 'another'");
  const shut = await migrate("rollback", "local", "0034");
  check(
    "a closed database cannot be opened by rolling 0034 back",
    shut.code === 1 && shut.out.includes("closed after a restore"),
    shut.out,
  );
  await sql("update public.database_gate set identity = public.database_identity()");

  // --- Backwards, to exactly the same database at every step --------------------------------------------
  for (let i = ORDER.length - 1; i >= 0; i -= 1) {
    const { out, code } = await migrate("rollback", "local", ORDER[i]!);
    const now = await state();
    check(
      `${ORDER[i]} rolls back to the same database as before it${i === 6 ? ", from an armed one" : ""}`,
      code === 0 && now === states[i],
      out,
    );
  }

  // --- What can go wrong while it runs ------------------------------------------------------------------
  const lock = `begin; lock table public.provider_connections in access share mode; select pg_sleep(8); commit;`;
  const holding = sql(lock).catch(() => "");
  await Bun.sleep(500);
  const waited = await migrate("apply", "local", "0031");
  check(
    "somebody's long transaction: it gives up after 5 seconds and changes nothing",
    waited.code === 1 && /lock timeout/.test(waited.out) && (await state()) === states[0],
    waited.out,
  );
  await holding;

  // Cut off in the middle: the ledger is held, so the migration waits, and then its connection is ended.
  const hold = sql(
    "begin; lock table supabase_migrations.schema_migrations in share row exclusive mode; select pg_sleep(3); commit;",
  ).catch(() => "");
  await Bun.sleep(500);
  const cut = migrate("apply", "local", "0031");
  await Bun.sleep(1000);
  await sql(
    "select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'fortaflow-release'",
    "postgres",
    "supabase_admin",
  );
  const broken = await cut;
  await hold;
  check(
    "a connection that breaks: it says so, and nothing changed",
    broken.code === 1 && (await state()) === states[0],
    broken.out,
  );

  const both = await Promise.all([1, 2, 3].map(() => migrate("apply", "local", "0031")));
  check(
    "three people at once: exactly one applies it",
    both.filter((r) => r.code === 0).length === 1 &&
      both.filter((r) => r.out.includes("DONE")).length === 1 &&
      (await state()) === states[1],
    both.map((r) => r.out).join("\n"),
  );
  await migrate("rollback", "local", "0031");

  // A copy of the tool with a changed migration beside it.
  for (const dir of ["scripts/ops", "supabase/migrations", "supabase/rollback"])
    cpSync(dir, join(work, dir), { recursive: true });
  const changed = join(work, "supabase/migrations/0031_connection_disconnect.sql");
  writeFileSync(changed, `${file(changed)}\n-- one more line\n`);
  const other = await run([
    "bash",
    join(work, "scripts/ops/release/migrate.sh"),
    "apply",
    "local",
    "0031",
  ]);
  check(
    "a migration that is not the file that was tested is refused",
    other.code === 1 && other.out.includes("not the file that was tested"),
    other.out,
  );
  await sql(
    "insert into supabase_migrations.schema_migrations (version, name) values ('0027', 'by hand')",
  );
  const strange = await migrate("status", "local");
  check(
    "a ledger that this release does not know is refused",
    strange.code === 1 && strange.out.includes("0027"),
    strange.out,
  );
  await sql("delete from supabase_migrations.schema_migrations where version = '0027'");

  // --- The backup, at the three moments when the release asks for one ------------------------------------
  const gate = async (when: string, ...expected: string[]) => {
    const { out, code } = await run(
      ["bash", "scripts/ops/backup-gate/backup-gate.sh", "--rehearse"],
      "",
      {
        BACKUP_DIR: join(work, "backups"),
      },
    );
    check(
      `backup, restore and check: ${when}`,
      code === 0 && expected.every((text) => out.includes(text)),
      out,
    );
  };
  await gate(
    "before the release, with the whole release tried on the copy and rolled back",
    "0 of 7 release migrations",
    `${ORDER.join(" ")} apply in that order, roll back to an identical database`,
  );
  await migrate("apply", "local", ORDER[0]!);
  await gate("after 0031 only", "1 of 7 release migrations", `${ORDER.slice(1).join(" ")} apply`);
  for (const version of ORDER.slice(1)) await migrate("apply", "local", version);
  check("the whole release again", (await state()) === states[7]);
  await sql(file("scripts/ops/gate-arm.sql"));
  await gate(
    "after the release, armed: the copy closes itself",
    "7 of 7 release migrations",
    "the copy closed itself",
  );

  // --- The acceptance report, on a restored copy that is damaged on purpose ---------------------------------
  const port = /:(\d+)$/m.exec((await run(["docker", "port", container, "5432/tcp"])).out)![1]!;
  const print = join(work, "fingerprint.txt");
  writeFileSync(print, `${await state()}\n`);
  await run(
    inside(
      "pg_dump",
      "-h",
      "127.0.0.1",
      "-U",
      "supabase_admin",
      "-Fc",
      "-f",
      "/tmp/accept.dump",
      "postgres",
    ),
  );
  const accept = (phase: string, url: string) =>
    run(["bash", "scripts/ops/release/restore-acceptance.sh", phase, print], "", {
      SUPABASE_DB_URL: url,
    });
  const at = (database: string) => `postgresql://postgres:postgres@127.0.0.1:${port}/${database}`;
  await sql("drop database if exists accept_copy with (force)", "template1", "supabase_admin");
  await sql(
    "create database accept_copy template template0 owner postgres",
    "template1",
    "supabase_admin",
  );
  await run(
    inside(
      "pg_restore",
      "-h",
      "127.0.0.1",
      "-U",
      "supabase_admin",
      "-d",
      "accept_copy",
      "/tmp/accept.dump",
    ),
  );
  await sql(file("scripts/ops/after-restore.sql"), "accept_copy");
  const unclosed = await accept("integrity", at("accept_copy"));
  check(
    "a copy that nobody closed by hand is not accepted, though it closed itself",
    unclosed.code === 1 &&
      unclosed.out.includes("FAIL  closed by restore-close.sql") &&
      unclosed.out.includes("RESULT: 1 FAILED"),
    unclosed.out,
  );
  await sql(file("scripts/ops/restore-close.sql"), "accept_copy");
  const good = await accept("integrity", at("accept_copy"));
  check("a good copy passes", good.code === 0, good.out);
  check(
    "the report names nobody and shows no row",
    !/@|[0-9a-f]{8}-[0-9a-f]{4}-/.test(good.out),
    good.out,
  );
  await sql(
    "create database accept_good template accept_copy owner postgres",
    "template1",
    "supabase_admin",
  );
  const damage: [string, string, string][] = [
    [
      "a changed row",
      "update public.profiles set name = 'changed' where id = (select min(id::text)::uuid from public.profiles)",
      "rows, by content",
    ],
    [
      "a lost row",
      "set session_replication_role = replica; delete from public.strategies where id = (select min(id::text)::uuid from public.strategies)",
      "rows, by content",
    ],
    [
      "a lost login",
      "set session_replication_role = replica; delete from auth.identities where user_id = (select min(user_id::text)::uuid from auth.identities)",
      "every login has a way to sign in",
    ],
    [
      "a table without row-level security",
      "alter table public.strategies disable row level security",
      "row-level security and policies",
    ],
    [
      "a lost policy",
      "do $$ begin execute (select format('drop policy %I on public.%I', policyname, tablename) from pg_policies where schemaname = 'public' limit 1); end $$",
      "row-level security and policies",
    ],
    [
      "a lost Storage policy",
      'drop policy "journal images are readable by their owner" on storage.objects',
      "row-level security and policies",
    ],
    [
      "a trigger that is off",
      "alter table auth.users disable trigger on_auth_user_created",
      "triggers, with ours",
    ],
    [
      "the lost Storage trigger of 0032",
      "drop trigger refuse_file_without_account on storage.objects",
      "triggers, with ours",
    ],
    ["no ensure_rls", "drop event trigger ensure_rls", "triggers, with ours"],
    [
      "a function open to everybody",
      "grant execute on function public.account_footprint(uuid) to anon",
      "functions and every permission",
    ],
    [
      "a changed function",
      "create or replace function public.database_gate_state() returns text language sql stable security definer set search_path = '' as $$ select 'open'::text $$",
      "functions and every permission",
    ],
    [
      "wider default permissions",
      "alter default privileges for role postgres in schema public grant insert on tables to public",
      "functions and every permission",
    ],
    [
      "a lost index or key",
      "alter table public.profiles drop constraint profiles_pkey cascade",
      "tables, columns, keys",
    ],
    [
      "a public bucket",
      "update storage.buckets set public = true where id = 'journal-images'",
      "journal-images is there and private",
    ],
    ["a sequence that went back", "select setval('auth.refresh_tokens_id_seq', 4242)", "sequences"],
  ];
  for (const [what, how, where] of damage) {
    await sql("drop database if exists accept_bad with (force)", "template1", "supabase_admin");
    await sql(
      "create database accept_bad template accept_good owner postgres",
      "template1",
      "supabase_admin",
    );
    await sql(how, "accept_bad", "supabase_admin");
    const { out, code } = await accept("integrity", at("accept_bad"));
    check(
      `noticed: ${what}`,
      code === 1 && out.includes(`FAIL  ${where}`) && out.includes("Do not go on"),
      out,
    );
  }
  const production = await accept(
    "integrity",
    "postgresql://postgres.mviixxdgkwjbkqnsozkr:x@127.0.0.1:1/postgres",
  );
  check(
    "it refuses production",
    production.code === 2 && production.out.includes("that is production"),
    production.out,
  );
} finally {
  for (const name of ["accept_bad", "accept_good", "accept_copy"])
    await sql(`drop database if exists ${name} with (force)`, "template1", "supabase_admin").catch(
      () => "",
    );
  await run(inside("rm", "-f", "/tmp/accept.dump"));
  rmSync(work, { recursive: true, force: true });
}
console.log(failed === 0 ? "ALL PASS" : `${failed} FAILED`);
process.exit(failed === 0 ? 0 : 1);
