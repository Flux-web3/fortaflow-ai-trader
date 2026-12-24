/**
 * A deletion never says "completed" while a copy of the person is left anywhere (0032).
 *
 * Reproduces production's `backup_20261213` and worse: copies with no keys, other column names,
 * other schemas. Everything runs through the paths a person or an operator uses: the
 * `account-data` function over HTTP, scripts/ops/account-deletion.ts as its own process, and the
 * browser's export code, on real local Auth, PostgREST, Storage and Postgres.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { buildExport } from "../../src/lib/account/buildExport.ts";
import { EXPORT_TABLES } from "../../src/lib/account/exportRegistry.ts";
import { exportSource } from "../../src/lib/account/exportSource.ts";
import { recordOf, recordText } from "../../supabase/functions/account-data/records.ts";
import { ANON, configured, SERVICE, URL_ } from "./edge-harness.ts";

const ROOT = join(import.meta.dir, "../..");
const ORIGIN = "http://127.0.0.1:4399";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const DEFINITION = {
  name: "Mine",
  description: "",
  market: "Forex",
  instruments: ["EUR/USD"],
  timeframe: "H1",
  sessions: [],
  entry_conditions: [],
  exit_conditions: [],
  actions: [],
  risk: {},
};
const quiet = { auth: { persistSession: false, autoRefreshToken: false } };

async function run(command: string[], env: Record<string, string> = {}) {
  const child = Bun.spawn(command, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { out: out + err, code };
}

/** An outside record store that can be switched off, or can lie about having kept something. */
function store() {
  const kept = new Map<string, string>();
  const state = { mode: "up" as "up" | "down" | "forgets" | "corrupts" };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const name = new URL(request.url).pathname.slice(1);
      if (state.mode === "down") return new Response(null, { status: 503 });
      if (request.headers.get("authorization") !== "Bearer t")
        return new Response(null, { status: 401 });
      if (request.method === "PUT" && state.mode === "up") kept.set(name, await request.text());
      if (request.method === "GET" && state.mode === "corrupts") return new Response("{}");
      return request.method === "PUT"
        ? new Response(null, { status: 201 })
        : new Response(kept.get(name) ?? null, { status: kept.has(name) ? 200 : 404 });
    },
  });
  return { kept, state, server, url: `http://127.0.0.1:${server.port}` };
}

(configured ? describe : describe.skip)("copies nobody linked to an account", () => {
  let admin: SupabaseClient;
  let container: string;
  const stores = [store(), store()];
  const servers: Bun.Subprocess[] = [];
  const undo: string[] = [];
  const folders = [0, 1].map(() => mkdtempSync(join(tmpdir(), "ff-records-")));

  const sql = async (text: string, role = "postgres") => {
    const { out, code } = await run([
      ..."docker exec -e PGPASSWORD=postgres".split(" "),
      container,
      ..."psql -h 127.0.0.1 -d postgres -XqAt -v ON_ERROR_STOP=1 -U".split(" "),
      role,
      "-c",
      text,
    ]);
    if (code !== 0) throw new Error(out);
    return out.trim();
  };
  /** Make something, and what removes it again after the test. */
  const make = async (text: string, remove: string, role?: string) => {
    undo.push(remove);
    await sql(text, role);
  };

  const ports = [0, 1].map(() => {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const port = probe.port!;
    void probe.stop(true);
    return port;
  });
  const [deleting, paused] = ports.map((port) => `http://127.0.0.1:${port}`);
  beforeAll(async () => {
    admin = createClient(URL_, SERVICE, quiet);
    container = (await run(["docker", "ps", "--format", "{{.Names}}"])).out
      .split("\n")
      .find((name) => name.startsWith("supabase_db_"))!;
    for (const [i, enabled] of ["true", ""].entries()) {
      servers.push(
        Bun.spawn(["bun", "scripts/e2e/serve-account-data.ts", String(ports[i])], {
          cwd: ROOT,
          stdout: "ignore",
          stderr: "ignore",
          env: {
            ...process.env,
            APP_ORIGIN: ORIGIN,
            ACCOUNT_DELETION_ENABLED: enabled,
            DELETION_RECORD_STORES: JSON.stringify(stores.map((s) => ({ url: s.url, token: "t" }))),
          },
        }),
      );
    }
    for (const url of [deleting!, paused!]) {
      for (let i = 0; i < 100; i += 1) {
        if (await fetch(url, { headers: { Origin: ORIGIN } }).catch(() => null)) break;
        await Bun.sleep(100);
      }
    }
  }, 30_000);
  afterEach(async () => {
    for (const s of stores) s.state.mode = "up";
    while (undo.length > 0) await sql(undo.pop()!, "supabase_admin");
  });
  afterAll(async () => {
    for (const child of servers) child.kill();
    for (const s of stores) await s.server.stop(true);
    for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  });

  async function person(files: string[] = []) {
    const email = `cover-${randomUUID()}@fortaflow.example.test`;
    const password = randomUUID();
    const made = await admin.auth.admin.createUser({ email, password, email_confirm: true });
    if (made.error) throw made.error;
    const db = createClient(URL_, ANON, quiet);
    const session = (await db.auth.signInWithPassword({ email, password })).data.session!;
    const id = made.data.user.id;
    const saved = await db.rpc("create_strategy", {
      p_strategy: DEFINITION,
      p_change_summary: "x",
      p_authoring: null,
      p_request_id: randomUUID(),
    });
    if (saved.error) throw new Error(saved.error.message);
    for (const file of files) {
      const { error } = await db.storage
        .from("journal-images")
        .upload(`${id}/${file}`, PNG, { contentType: "image/png" });
      if (error) throw error;
    }
    return { id, email, db, jwt: session.access_token };
  }
  type Person = Awaited<ReturnType<typeof person>>;

  /** The function, as the app calls it. */
  const ask = async (who: Person, url = deleting!): Promise<Record<string, unknown>> => {
    const response = await fetch(url, {
      method: "POST",
      headers: { Origin: ORIGIN, Authorization: `Bearer ${who.jwt}` },
      body: JSON.stringify({ action: "delete", confirmEmail: who.email }),
    });
    return { http: response.status, ...((await response.json()) as Record<string, unknown>) };
  };
  const receipt = async (id: unknown) =>
    (await admin.from("account_deletion_receipts").select("*").eq("id", id).single())
      .data as Record<string, unknown>;
  const exists = async (who: Person) =>
    (await admin.auth.admin.getUserById(who.id)).data.user !== null;
  const tool = (...args: string[]) =>
    run(["bun", "scripts/ops/account-deletion.ts", ...args], {
      SUPABASE_URL: URL_,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE,
    });
  const recordArgs = folders.flatMap((folder) => ["--records", folder]);

  /** Refused, nothing removed, and the receipt says where the copy is. */
  async function refused(who: Person, reason: string, place: string) {
    const answer = await ask(who);
    expect(answer).toMatchObject({ http: 200, status: "blocked", reason });
    expect(await exists(who)).toBe(true);
    expect((await who.db.from("strategies").select("id")).data).toHaveLength(1);
    const row = await receipt(answer["receiptId"]);
    expect(JSON.stringify([row["residual"], row["blockers"]])).toContain(place);
    expect(JSON.stringify(row)).not.toContain(who.email);
    expect(JSON.stringify(row)).not.toContain(who.id);
    // The operator's tool gives the same answer.
    const byHand = await tool("delete", "--user", who.id, ...recordArgs);
    expect(byHand.code).toBe(1);
    expect(byHand.out).toContain("BLOCKED");
    expect(await exists(who)).toBe(true);
  }

  const SNAPSHOT =
    "create schema backup_20261213; revoke all on schema backup_20261213 from public, anon, authenticated;" +
    [
      ...["strategies", "strategy_versions", "backtests", "backtest_trades", "profiles"].map(
        (t) => `public.${t}`,
      ),
      "supabase_migrations.schema_migrations",
    ]
      .map((t) => `create table backup_20261213.${t.split(".")[1]} as select * from ${t};`)
      .join("") +
    // Hosted projects have these columns; the local stack does not.
    "alter table backup_20261213.schema_migrations add created_by text, add idempotency_key text;" +
    "alter table supabase_migrations.schema_migrations add created_by text, add idempotency_key text;";
  const DROP_SNAPSHOT =
    "drop schema if exists backup_20261213 cascade;" +
    "alter table supabase_migrations.schema_migrations drop if exists created_by, drop if exists idempotency_key;";

  test("backup_20261213 as it is in production: refused until the person's rows are gone", async () => {
    const [inside, other] = [await person(["a.png"]), await person()];
    await make(SNAPSHOT, DROP_SNAPSHOT);
    const later = await person();
    await refused(inside, "copies_remain", "backup_20261213.profiles");

    // The export hands over the person's own copied rows, and nobody else's.
    const { manifest, entries } = await buildExport(exportSource(inside.db, inside.id));
    expect(manifest).toMatchObject({ complete: true, missing: [] });
    expect(Object.keys(manifest.copies).sort()).toEqual([
      "backup_20261213.profiles",
      "backup_20261213.strategies",
      "backup_20261213.strategy_versions",
    ]);
    const all = entries.map((e) => new TextDecoder().decode(e.bytes)).join("\n");
    expect(all).toContain(inside.email);
    expect(all).not.toContain(other.id);
    expect(all).not.toContain(other.email);

    // Somebody who joined after the copy was made is not in it, so nothing stops them.
    expect(await ask(later)).toMatchObject({ status: "completed" });

    // The manual process: an operator removes the person's rows, then deletes.
    await sql(
      `delete from backup_20261213.profiles where id = '${inside.id}';
       delete from backup_20261213.strategies where user_id = '${inside.id}'`,
    );
    await refused(inside, "copies_remain", "backup_20261213.strategy_versions");
    await sql(`delete from backup_20261213.strategy_versions where user_id = '${inside.id}'`);
    const byHand = await tool("delete", "--user", inside.id, ...recordArgs);
    expect(byHand.out).toContain("COMPLETED");
    expect(byHand.code).toBe(0);
    expect(await exists(inside)).toBe(false);
    expect(await exists(other)).toBe(true);
  }, 60_000);

  test.each([
    [
      "a profile, email and strategy copy with no key, no user_id and other names",
      `create schema archive_x;
       create table archive_x.people as select id as ref, email as contact, name as label from public.profiles;
       create table archive_x.mail as select email as c1 from public.profiles;
       create table archive_x.ideas as select id as a, name as b, instruments as c from public.strategies;
       create table archive_x.idea_history as select id as a, strategy_id as b, definition as c from public.strategy_versions`,
      "drop schema if exists archive_x cascade",
      [
        "archive_x",
        "archive_x.people",
        "archive_x.mail",
        "archive_x.ideas",
        "archive_x.idea_history",
      ],
    ],
    [
      "a copy in public under a name nobody classified",
      "create table public.profiles_active_account_backup as select id, active_account_id from public.profiles",
      "drop table if exists public.profiles_active_account_backup",
      ["public.profiles_active_account_backup"],
    ],
    [
      "an empty unknown table",
      "create table public.something_new (x int)",
      "drop table if exists public.something_new",
      ["public.something_new"],
    ],
    [
      "a schema with nothing in it",
      "create schema later",
      "drop schema if exists later",
      ["later"],
    ],
    [
      "a materialized view",
      "create materialized view public.people_mv as select * from public.profiles",
      "drop materialized view if exists public.people_mv",
      ["public.people_mv"],
    ],
    [
      "one dump kept as JSON text",
      "create schema dumps; create table dumps.d as select jsonb_agg(to_jsonb(p))::text body from public.profiles p",
      "drop schema if exists dumps cascade",
      ["dumps.d"],
    ],
    [
      "a known table that gained a link to a person",
      "alter table public.vie_observations add column created_by uuid references auth.users (id) on delete set null",
      "alter table public.vie_observations drop column if exists created_by",
      ["public.vie_observations"],
    ],
    [
      "a bucket nobody classified",
      "insert into storage.buckets (id, name) values ('db-dumps', 'db-dumps')",
      "set storage.allow_delete_query = 'true'; delete from storage.buckets where id = 'db-dumps'",
      ["bucket db-dumps"],
    ],
    [
      "a restored database beside the live one",
      "create database restored_copy",
      "drop database if exists restored_copy",
      ["database restored_copy"],
    ],
  ] as [string, string, string, string[]][])(
    "refused: %s",
    async (_, create, remove, places) => {
      const me = await person();
      await make(create, remove, "supabase_admin");
      await refused(me, "coverage_unknown", places[0]!);
      const said = (await tool("check", "--user", me.id)).out;
      for (const place of places) expect(said).toContain(`"${place}"`);
      const { manifest, entries } = await buildExport(exportSource(me.db, me.id));
      expect(manifest.complete).toBe(false);
      expect(manifest.missing.join()).toMatch(/we could not check/);
      const readme = new TextDecoder().decode(entries.find((e) => e.name === "README.txt")!.bytes);
      expect(readme).toContain("THIS FILE IS INCOMPLETE");
    },
    30_000,
  );

  test("refused: known tables the check has no permission for", async () => {
    const me = await person();
    // `postgres` reads everything through this built-in role, here and on Supabase.
    await make(
      "revoke pg_read_all_data from postgres",
      "grant pg_read_all_data to postgres with admin option",
      "supabase_admin",
    );
    await refused(
      me,
      "coverage_unknown",
      '{"code":"42501","place":"storage.migrations","problem":"unreadable"}',
    );
  }, 30_000);

  test("row security that would hide rows is an error, never an empty answer", async () => {
    const me = await person(["a.png"]);
    await make(
      "alter role postgres nobypassrls",
      "alter role postgres bypassrls",
      "supabase_admin",
    );
    for (const call of [
      `public.account_data_audit('${me.id}', '{}')`,
      `public.account_identifiers('${me.id}')`,
      "public.personal_data_places()",
      "public.deletion_replay_check()",
    ])
      await expect(sql(`select ${call}`, "supabase_admin")).rejects.toThrow("row-level security");
    expect((await ask(me))["http"]).toBe(500);
    const byHand = await tool("delete", "--user", me.id, ...recordArgs);
    expect(byHand.code).toBe(1);
    expect(await exists(me)).toBe(true);
    await sql(undo.pop()!, "supabase_admin");
    expect((await exportSource(me.db, me.id).files()).length).toBe(1);
  }, 30_000);

  test("refused: a known table that stays locked", async () => {
    const me = await person();
    const lock = sql(
      "begin; lock table public.vie_observations in access exclusive mode; select pg_sleep(5); commit",
    );
    await Bun.sleep(700);
    expect(await ask(me)).toMatchObject({ status: "blocked", reason: "coverage_unknown" });
    expect(await exists(me)).toBe(true);
    await lock;
  }, 30_000);

  test("a copy made while the deletion runs is found by the last look", async () => {
    const me = await person();
    // Fires inside the deletion, between the first check and the last.
    await make(
      `create function public.zz_copy() returns trigger language plpgsql security definer set search_path = '' as $f$
         begin create table public.zz_late as select old.email as c; return old; end $f$;
       create trigger zz_copy before delete on public.profiles for each row execute function public.zz_copy()`,
      "drop table if exists public.zz_late; drop trigger if exists zz_copy on public.profiles; drop function if exists public.zz_copy()",
    );
    const answer = await ask(me);
    expect(answer).toMatchObject({ status: "incomplete", reason: "residual_found" });
    expect(await receipt(answer["receiptId"])).toMatchObject({
      residual: { "public.zz_late": 1 },
      blockers: [{ place: "public.zz_late", problem: "unknown_table" }],
    });
  }, 30_000);

  test("somebody else's note about this person is reported, not removed, and not a reason to stop", async () => {
    const [me, friend] = [await person(), await person()];
    const own = await friend.db.from("strategies").select("id").single();
    await sql(
      `update public.strategies set description = 'idea from ${me.email}' where id = '${own.data!.id}'`,
    );
    const answer = await ask(me);
    expect(answer).toMatchObject({ status: "completed" });
    expect((await receipt(answer["receiptId"]))["mentioned"]).toEqual({ "public.strategies": 1 });
    expect((await friend.db.from("strategies").select("id")).data).toHaveLength(1);
  }, 30_000);

  test("sign-in history goes too, and only this person's", async () => {
    const [me, other] = [await person(), await person()];
    const flow = (id: string) =>
      `insert into auth.flow_state (id, user_id, auth_code, code_challenge_method, code_challenge, provider_type, authentication_method)
       values (gen_random_uuid(), '${id}', gen_random_uuid()::text, 's256', 'x', 'email', 'magiclink')`;
    await sql(`${flow(me.id)}; ${flow(other.id)}`);
    const logged = (who: Person) =>
      sql(
        `select (select count(*) from auth.audit_log_entries where payload::text like '%${who.email}%'),
                (select count(*) from auth.flow_state where user_id = '${who.id}')`,
      );
    const before = await logged(other);
    expect(await logged(me)).not.toBe("0|0");
    expect(await ask(me)).toMatchObject({ status: "completed" });
    expect(await logged(me)).toBe("0|0");
    expect(await logged(other)).toBe(before);
    const early = await admin.rpc("account_erase_login_traces", {
      p_user: other.id,
      p_identifiers: [],
    });
    expect(early.error?.message).toContain("still exists");
  }, 30_000);

  test("files: nested ones are exported and removed, stray ones block, and an old session cannot add more", async () => {
    const me = await person(["a.png", "2026/12/b.png"]);
    const { manifest } = await buildExport(exportSource(me.db, me.id));
    expect(manifest).toMatchObject({ complete: true });
    expect(manifest.uploadedFiles.map((f) => f.name).sort()).toEqual(["2026/12/b.png", "a.png"]);

    const stray = `exports/${me.id}.png`;
    const bucket = admin.storage.from("journal-images");
    await bucket.upload(stray, PNG, { contentType: "image/png" });
    await refused(me, "copies_remain", "storage.objects");
    await bucket.remove([stray]);

    // Signed before the deletion and good for two hours; it skips row security.
    const link = (
      await me.db.storage.from("journal-images").createSignedUploadUrl(`${me.id}/l.png`)
    ).data!;
    const answer = await ask(me);
    expect(answer).toMatchObject({ status: "completed" });
    expect((await receipt(answer["receiptId"]))["files_deleted"]).toBe(2);
    const linked = await me.db.storage
      .from("journal-images")
      .uploadToSignedUrl(link.path, link.token, PNG, { contentType: "image/png" });
    expect(linked.error).not.toBeNull();
    const old = createClient(URL_, ANON, {
      ...quiet,
      global: { headers: { Authorization: `Bearer ${me.jwt}` } },
    });
    const late = await old.storage
      .from("journal-images")
      .upload(`${me.id}/late.png`, PNG, { contentType: "image/png" });
    expect(late.error).not.toBeNull();
    expect((await admin.rpc("account_footprint", { p_user: me.id })).data).toEqual({});
  }, 30_000);

  test("a session that outlives its account reads nothing, writes nothing and cannot be renewed", async () => {
    const me = await person(["a.png"]);
    expect(await ask(me)).toMatchObject({ status: "completed" });
    const old = createClient(URL_, ANON, {
      ...quiet,
      global: { headers: { Authorization: `Bearer ${me.jwt}` } },
    });
    for (const { table } of EXPORT_TABLES) {
      const read = await old.from(table).select("*").limit(1);
      expect([table, read.data?.length ?? 0]).toEqual([table, 0]);
      const row = table === "profiles" ? { id: me.id, email: me.email } : { user_id: me.id };
      expect([table, (await old.from(table).insert(row as never)).error === null]).toEqual([
        table,
        false,
      ]);
    }
    const strategy = await old.rpc("create_strategy", {
      p_strategy: DEFINITION,
      p_change_summary: "x",
      p_authoring: null,
      p_request_id: randomUUID(),
    });
    expect(strategy.error).not.toBeNull();
    expect(
      (await old.rpc("begin_backtest_attempt", { p_id: randomUUID(), p_timeframe: "H1" })).error,
    ).not.toBeNull();
    expect((await me.db.auth.refreshSession()).error).not.toBeNull();
    expect((await me.db.auth.getUser(me.jwt)).error).not.toBeNull();
    expect(
      (await admin.rpc("account_data_audit", { p_user: me.id, p_identifiers: [me.email] })).data,
    ).toMatchObject({ held: {}, blockers: [] });
  }, 30_000);

  test("writing while the deletion runs leaves nothing behind", async () => {
    const [me, other] = [await person(["a.png"]), await person(["b.png"])];
    let going = true;
    let refusedWrites = 0;
    const written = { files: 0, rows: 0 };
    const writer = async (n: number) => {
      for (let i = 0; going; i += 1) {
        const file = await me.db.storage
          .from("journal-images")
          .upload(`${me.id}/${n}-${i}.png`, PNG, { contentType: "image/png" });
        const row = await me.db.from("alerts").insert({
          user_id: me.id,
          name: "x",
          instrument: "EUR/USD",
          timeframe: "H1",
          strategy_name: "x",
          natural_language: "x",
        });
        if (!file.error) written.files += 1;
        if (!row.error) written.rows += 1;
        if (file.error && row.error) refusedWrites += 1;
      }
    };
    const writers = [0, 1, 2, 3].map(writer);
    await Bun.sleep(150);
    const answer = await ask(me);
    await Bun.sleep(300);
    going = false;
    await Promise.all(writers);
    expect(written.files).toBeGreaterThan(0);
    expect(written.rows).toBeGreaterThan(0);
    expect(refusedWrites).toBeGreaterThan(0);
    expect(answer).toMatchObject({ status: "completed" });
    expect(
      (await admin.rpc("account_data_audit", { p_user: me.id, p_identifiers: [me.email] })).data,
    ).toMatchObject({ held: {}, blockers: [] });
    expect((await exportSource(other.db, other.id).files()).length).toBe(1);
  }, 30_000);

  test("a bucket that keeps deleted versions stops it", async () => {
    const me = await person();
    await make(
      "set session_replication_role = replica; update storage.buckets set versioning_status = 'ENABLED' where id = 'journal-images'",
      "set session_replication_role = replica; update storage.buckets set versioning_status = 'DISABLED' where id = 'journal-images'",
      "supabase_admin",
    );
    await refused(me, "coverage_unknown", "bucket_keeps_old_versions");
  }, 30_000);

  test("the export names a held place it does not know, and one it could not read", async () => {
    const me = await person(["a.png"]);
    await admin.storage
      .from("journal-images")
      .upload(`exports/${me.id}.png`, PNG, { contentType: "image/png" });
    await sql(
      `insert into realtime.subscription (subscription_id, entity, claims)
               values (gen_random_uuid(), 'public.alerts', '{"sub":"${me.id}","role":"authenticated"}')`,
      "supabase_admin",
    ).then(() =>
      undo.push(`delete from realtime.subscription where claims ->> 'sub' = '${me.id}'`),
    );
    const { manifest } = await buildExport(exportSource(me.db, me.id));
    expect(manifest.complete).toBe(false);
    expect(manifest.missing).toEqual(
      ["1 of 2 records in storage.objects", "1 of 1 records in realtime.subscription"].sort(
        (a, b) => manifest.missing.indexOf(a) - manifest.missing.indexOf(b),
      ),
    );
    await admin.storage.from("journal-images").remove([`exports/${me.id}.png`]);
  }, 30_000);

  test("paused means refused by the server, whatever the app shows", async () => {
    const me = await person(["a.png"]);
    expect(await ask(me, paused!)).toMatchObject({
      http: 503,
      error: "Account deletion is paused. Nothing was deleted.",
    });
    // Nothing a client can send switches it on.
    const forced = await fetch(`${paused}/?ACCOUNT_DELETION_ENABLED=true`, {
      method: "POST",
      headers: {
        Origin: ORIGIN,
        Authorization: `Bearer ${me.jwt}`,
        ACCOUNT_DELETION_ENABLED: "true",
        "X-Account-Deletion-Enabled": "true",
        Cookie: "ACCOUNT_DELETION_ENABLED=true",
      },
      body: JSON.stringify({
        action: "delete",
        confirmEmail: me.email,
        ACCOUNT_DELETION_ENABLED: "true",
        enabled: true,
      }),
    });
    expect(forced.status).toBe(503);
    expect(await exists(me)).toBe(true);
  });

  test("records: two must confirm, before anything is deleted and before it is called complete", async () => {
    const [me, next] = [await person(["a.png"]), await person()];
    for (const store of stores)
      for (const mode of ["down", "forgets", "corrupts"] as const) {
        store.state.mode = mode;
        expect(await ask(me)).toMatchObject({ status: "blocked", reason: "record_failed" });
        expect(await exists(me)).toBe(true);
        expect((await exportSource(me.db, me.id).files()).length).toBe(1);
        store.state.mode = "up";
      }
    const answer = await ask(me);
    expect(answer).toMatchObject({ status: "completed" });
    expect(await receipt(answer["receiptId"])).toMatchObject({ record_copies: 2 });
    const kept = [...stores[1]!.kept].filter(([name]) =>
      name.startsWith(String(answer["receiptId"])),
    );
    expect(kept.map(([name]) => name.split(".")[1]).sort()).toEqual(["completed", "started"]);
    for (const [, text] of kept) {
      expect(text).not.toContain(me.id);
      expect(text).not.toContain(me.email);
      expect(text).not.toContain("rows_before");
    }

    // One lost after the login is gone: the deletion happened, and is not called complete.
    await make(
      `create function public.zz_slow() returns trigger language plpgsql as $f$ begin perform pg_sleep(1.5); return old; end $f$;
       create trigger zz_slow before delete on public.profiles for each row execute function public.zz_slow()`,
      "drop trigger if exists zz_slow on public.profiles; drop function if exists public.zz_slow()",
    );
    const running = ask(next);
    for (let i = 0; i < 100; i += 1) {
      const rows = await admin
        .from("account_deletion_receipts")
        .select("id")
        .eq("status", "started")
        .not("deleting_at", "is", null);
      if (rows.data!.some((r) => stores[0]!.kept.has(`${r.id}.started.json`))) break;
      await Bun.sleep(20);
    }
    stores[1]!.state.mode = "down";
    const lost = await running;
    expect(lost).toMatchObject({ status: "incomplete", reason: "record_failed" });
    expect(await exists(next)).toBe(false);

    // The operator saves it in two places, and only then is it complete. The same text as the
    // store that was up has, so nothing contradicts anything after a restore.
    const name = `${String(lost["receiptId"])}.completed.json`;
    expect(stores[0]!.kept.has(name)).toBe(true);
    expect((await tool("save", ...recordArgs)).out).toContain(
      `COMPLETED  receipt ${lost["receiptId"]}`,
    );
    expect(await receipt(lost["receiptId"])).toMatchObject({
      status: "completed",
      record_copies: 2,
    });
    for (const folder of folders)
      expect(readFileSync(join(folder, name), "utf8")).toBe(stores[0]!.kept.get(name)!);
  }, 30_000);

  test("the same account deleted several times at once: one outcome, never a false one", async () => {
    const [me, other] = [await person(["a.png", "b.png"]), await person(["c.png"])];
    const answers = await Promise.all(Array.from({ length: 5 }, () => ask(me)));
    // A loser may find the session already gone (401); nobody may be told it failed halfway.
    for (const a of answers)
      expect([a["status"], a["error"]]).toBeOneOf([
        ["completed", undefined],
        [undefined, "Sign in again to delete your account."],
      ]);
    expect(answers.some((a) => a["status"] === "completed")).toBe(true);
    expect((await admin.rpc("account_footprint", { p_user: me.id })).data).toEqual({});
    expect((await exportSource(other.db, other.id).files()).length).toBe(1);
  }, 30_000);

  test("a deletion that failed halfway is finished by running it again", async () => {
    const me = await person(["a.png"]);
    await make(
      `create function public.zz_no() returns trigger language plpgsql as $f$ begin raise exception 'no'; end $f$;
       create trigger zz_no before delete on public.strategies for each row execute function public.zz_no()`,
      "drop trigger if exists zz_no on public.strategies; drop function if exists public.zz_no()",
    );
    const first = await ask(me);
    expect(first).toMatchObject({ status: "incomplete", reason: "auth_delete_failed" });
    expect((await receipt(first["receiptId"]))["residual"]).toMatchObject({ "auth.users": 1 });
    await sql(undo.pop()!, "supabase_admin");
    expect(await ask(me)).toMatchObject({ status: "completed" });
    // The operator can run it once more without harm, long after the login has gone.
    expect((await tool("delete", "--user", me.id, ...recordArgs)).out).toContain("COMPLETED");
  }, 30_000);

  test("receipts: a finished one is final, and nobody signed in can use any of this", async () => {
    const me = await person();
    const { receiptId } = (await ask(me)) as { receiptId?: string };
    const change = await admin
      .from("account_deletion_receipts")
      .update({ status: "blocked" })
      .eq("id", receiptId!);
    expect(change.error?.message).toContain("cannot be changed");
    const other = await person();
    for (const [name, args] of [
      ["account_data_audit", { p_user: other.id }],
      ["account_identifiers", { p_user: other.id }],
      ["account_erase_login_traces", { p_user: other.id, p_identifiers: [] }],
      ["load_deletion_records", { p_records: [] }],
      ["deletion_replay_check", {}],
      ["personal_data_places", {}],
    ] as const)
      expect((await other.db.rpc(name, args)).error?.code).toBe("42501");
    expect((await other.db.from("personal_data_registry").select("name")).error?.code).toBe(
      "42501",
    );
    expect((await createClient(URL_, ANON, quiet).rpc("my_data_coverage")).error).not.toBeNull();
  }, 30_000);

  test("the operator's tool refuses anything ambiguous", async () => {
    const id = randomUUID();
    const empty = [0, 1].map(() => mkdtempSync(join(tmpdir(), "ff-empty-")));
    const two = empty.flatMap((f) => ["--records", f]);
    const no = async (args: string[], says: RegExp, env: Record<string, string> = {}) => {
      const { out, code } = await run(["bun", "scripts/ops/account-deletion.ts", ...args], {
        SUPABASE_URL: URL_,
        SUPABASE_SERVICE_ROLE_KEY: SERVICE,
        ...env,
      });
      expect(out).toMatch(says);
      expect(code).toBe(2);
    };
    try {
      await Promise.all([
        no([], /Say check, delete/),
        no(["check", "--user", "me"], /account id/),
        no(["check", "--user", id], /--project example\.test/, {
          SUPABASE_URL: "https://example.test",
        }),
        no(["check", "--user", id, "--project", "other.test"], /--project example\.test/, {
          SUPABASE_URL: "https://example.test",
        }),
        no(["delete", "--user", id, "--records", empty[0]!], /two different folders/),
        no(
          ["delete", "--user", id, "--records", empty[0]!, "--records", empty[0]!],
          /two different/,
        ),
        no(["delete", "--user", id, "--records", empty[0]!, "--records", ROOT], /Git repository/),
        no(["replay", ...two], /no deletion records here/),
      ]);
      writeFileSync(join(empty[0]!, "x.json"), "{");
      await no(["replay", ...two], /damaged/);
      rmSync(join(empty[0]!, "x.json"));
      const text = (extra: object) =>
        recordText(recordOf({ id, subject_digest: "a".repeat(64), status: "completed", ...extra }));
      const [first, second] = empty.map((f) => join(f, `${id}.completed.json`));
      writeFileSync(first!, await text({}));
      await no(["replay", ...two], /1 of 1 records are not in every folder/);
      writeFileSync(second!, (await text({})).replace("aaa", "aab"));
      await no(["replay", ...two], /damaged/);
      writeFileSync(second!, await text({ files_deleted: 1 }));
      await no(["replay", ...two], /differs between the folders/);
    } finally {
      for (const f of empty) rmSync(f, { recursive: true, force: true });
    }
  }, 30_000);

  test("what the function kept and what the tool saves are the same record", async () => {
    const me = await person();
    const { receiptId } = (await ask(me)) as { receiptId?: string };
    expect((await tool("save", ...recordArgs)).out).toMatch(/OK +\d+ records are in all 2 folders/);
    const name = `${receiptId}.completed.json`;
    for (const folder of folders) {
      expect(readdirSync(folder)).toContain(name);
      expect(readFileSync(join(folder, name), "utf8")).toBe(stores[0]!.kept.get(name)!);
    }
  }, 30_000);
});
