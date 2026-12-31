/**
 * 0033 against people who mean harm and databases that went back, through the paths that are really
 * used: the `account-data` function over HTTP and the operator's tool as its own process, on real
 * local Auth, Storage and Postgres, with three outside stores that can lie.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { chainOf } from "../../supabase/functions/account-data/history.ts";
import {
  markerName,
  markerOf,
  recordName,
  recordText,
  type DeletionRecord,
} from "../../supabase/functions/account-data/records.ts";
import { custodian } from "../../scripts/e2e/test-witness.ts";
import { ANON, configured, SERVICE, URL_ } from "./edge-harness.ts";

const ROOT = join(import.meta.dir, "../..");
const ORIGIN = "http://127.0.0.1:4399";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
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

function store(n: number) {
  const token = `assure-token-${n}-`.padEnd(32, "x");
  const kept = new Map<string, string>();
  const state = { up: true };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const name = new URL(request.url).pathname.slice(1);
      if (!state.up) return new Response(null, { status: 503 });
      if (request.headers.get("authorization") !== `Bearer ${token}`)
        return new Response(null, { status: 401 });
      if (request.method === "PUT") {
        if (kept.has(name)) return new Response(null, { status: 409 });
        kept.set(name, await request.text());
        return new Response(null, { status: 201 });
      }
      return kept.has(name) ? new Response(kept.get(name)!) : new Response(null, { status: 404 });
    },
  });
  const setting = {
    url: `http://127.0.0.1:${server.port}`,
    token,
    provider: `test company ${n}`,
    administrator: `test custodian ${n}`,
    location: `test place ${n}`,
  };
  return { kept, state, server, setting };
}

(configured ? describe : describe.skip)("deletion assurance", () => {
  let admin: SupabaseClient;
  let container = "";
  let url = "";
  let server: Bun.Subprocess;
  const stores = [store(1), store(2), store(3)];
  const setting = JSON.stringify(stores.map((s) => s.setting));
  const witness = store(4);
  const by = custodian(new URL(URL_ || "http://none").host);
  witness.kept.set(...by.seal());
  const outside = {
    DELETION_RECORD_STORES: setting,
    DELETION_WITNESS: JSON.stringify({ ...witness.setting, key: by.key }),
    DELETION_CHECKPOINT_MAX_AGE_HOURS: "24",
  };
  const spare: string[] = [];
  const undo: (() => Promise<unknown>)[] = [];

  const sql = async (text: string, role = "supabase_admin") => {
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
  const folders = (n: number) =>
    Array.from({ length: n }, () => {
      const dir = mkdtempSync(join(tmpdir(), "ff-assure-"));
      spare.push(dir);
      return dir;
    });
  const at = (dirs: string[]) => dirs.flatMap((dir) => ["--records", dir]);
  const tool = (...args: string[]) =>
    run(["bun", "scripts/ops/account-deletion.ts", ...args], {
      SUPABASE_URL: URL_,
      SUPABASE_SERVICE_ROLE_KEY: SERVICE,
      ...outside,
    });

  beforeAll(async () => {
    admin = createClient(URL_, SERVICE, quiet);
    container = (await run(["docker", "ps", "--format", "{{.Names}}"])).out
      .split("\n")
      .find((name) => name.startsWith("supabase_db_"))!;
    // A history of its own, so that numbers mean something here.
    await sql("delete from public.account_deletion_receipts");
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    url = `http://127.0.0.1:${probe.port}`;
    await probe.stop(true);
    server = Bun.spawn(["bun", "scripts/e2e/serve-account-data.ts", new URL(url).port], {
      cwd: ROOT,
      stdout: "ignore",
      stderr: "ignore",
      env: { ...process.env, APP_ORIGIN: ORIGIN, ...outside },
    });
    for (let i = 0; i < 100; i += 1) {
      if (await fetch(url, { headers: { Origin: ORIGIN } }).catch(() => null)) break;
      await Bun.sleep(100);
    }
  }, 30_000);
  afterEach(async () => {
    for (const s of stores) s.state.up = true;
    while (undo.length > 0) await undo.pop()!();
  });
  afterAll(async () => {
    server?.kill();
    for (const s of [...stores, witness]) await s.server.stop(true);
    for (const dir of spare) rmSync(dir, { recursive: true, force: true });
  });

  async function person() {
    const login = {
      email: `assure-${randomUUID()}@fortaflow.example.test`,
      password: randomUUID(),
    };
    const made = await admin.auth.admin.createUser({ ...login, email_confirm: true });
    if (made.error) throw made.error;
    return { ...login, id: made.data.user.id };
  }
  type Person = Awaited<ReturnType<typeof person>>;
  const signIn = async (who: { email: string; password: string }) => {
    const db = createClient(URL_, ANON, quiet);
    const { data } = await db.auth.signInWithPassword(who);
    return { db, jwt: data.session?.access_token ?? "" };
  };
  const ask = async (who: Person, given?: string): Promise<Record<string, unknown>> => {
    const response = await fetch(url, {
      method: "POST",
      headers: { Origin: ORIGIN, Authorization: `Bearer ${given ?? (await signIn(who)).jwt}` },
      body: JSON.stringify({ action: "delete", confirmEmail: who.email }),
    });
    return { http: response.status, ...((await response.json()) as Record<string, unknown>) };
  };
  const exists = async (who: Person) =>
    (await admin.auth.admin.getUserById(who.id)).data.user !== null;
  const last = async () =>
    JSON.parse(
      await sql(
        "select row_to_json(r) from public.account_deletion_receipts r where deletion_no is not null order by deletion_no desc limit 1",
      ),
    ) as { id: string; deletion_no: number; chain: string; record_places: string[] };
  /** What the operator writes down. */
  const code = async () => {
    const { deletion_no, chain } = await last();
    return `${deletion_no}:${chain.slice(0, 32)}`;
  };

  test("a stolen session cannot set a password and then pass for the person", async () => {
    const me = await person();
    const stolen = (await signIn(me)).db;
    await sql(
      `update auth.mfa_amr_claims set created_at = now() - interval '3 days', updated_at = now() - interval '3 days'
         where session_id in (select id from auth.sessions where user_id = '${me.id}');
       update auth.sessions set created_at = now() - interval '3 days' where user_id = '${me.id}'`,
    );
    const mine = "set-by-a-thief-1";
    expect((await stolen.auth.updateUser({ password: mine })).error).toBeNull();
    const thief = await signIn({ email: me.email, password: mine });
    expect(thief.jwt).not.toBe("");
    const refused = { http: 403, code: "credentials_changed_recently" };
    expect(await ask(me, thief.jwt)).toMatchObject(refused);
    expect(await exists(me)).toBe(true);
    // Refused without using up the sign-in, and still so just before the day is over.
    await sql(
      `update public.account_credential_changes set changed_at = now() - interval '23 hours 59 minutes' where user_id = '${me.id}'`,
    );
    expect(await ask(me, thief.jwt)).toMatchObject(refused);
    // The person had a day to notice. Then it is an ordinary sign-in again.
    await sql(
      `update public.account_credential_changes set changed_at = now() - interval '25 hours' where user_id = '${me.id}'`,
    );
    expect(await ask({ ...me, password: mine })).toMatchObject({ status: "completed" });
  }, 30_000);

  test("wrong password, expired token, signed out, token of a deleted person: all refused", async () => {
    const me = await person();
    expect((await signIn({ ...me, password: "wrong" })).jwt).toBe("");

    const { db, jwt } = await signIn(me);
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const claims = JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString());
    const signed = (change: object) => {
      const text = `${part({ alg: "HS256", typ: "JWT" })}.${part({ ...claims, ...change })}`;
      const secret = process.env["LOCAL_SUPABASE_JWT_SECRET"]!;
      return `${text}.${createHmac("sha256", secret).update(text).digest("base64url")}`;
    };
    const who = async (token: string) => (await admin.auth.getUser(token)).data.user?.id;
    // Auth takes a token signed like this, so what refuses the next one is its time.
    expect(await who(signed({}))).toBe(me.id);
    const now = Math.floor(Date.now() / 1000);
    expect(await ask(me, signed({ iat: now - 3700, exp: now - 100 }))).toMatchObject({ http: 401 });

    await db.auth.signOut({ scope: "global" });
    expect(await ask(me, jwt)).toMatchObject({ http: 401 });
    expect(await exists(me)).toBe(true);

    const again = (await signIn(me)).jwt;
    const spareToken = (await signIn(me)).jwt;
    expect(await ask(me, again)).toMatchObject({ status: "completed" });
    for (const token of [again, spareToken])
      expect(await ask(me, token)).toMatchObject({ http: 401 });
  }, 30_000);

  test("an upload link made before does not work after a deletion that stopped halfway", async () => {
    const [me, other] = [await person(), await person()];
    const link = async (who: Person) => {
      const { db } = await signIn(who);
      const path = `${who.id}/${randomUUID()}.png`;
      const { data } = await db.storage.from("journal-images").createSignedUploadUrl(path);
      return () =>
        createClient(URL_, ANON, quiet)
          .storage.from("journal-images")
          .uploadToSignedUrl(path, data!.token, PNG, { contentType: "image/png" });
    };
    const [mine, control, theirs] = [await link(me), await link(me), await link(other)];
    expect((await control()).error).toBeNull();
    await sql(
      `create function public.zz_no() returns trigger language plpgsql as $f$ begin raise exception 'no'; end $f$;
       create trigger zz_no before delete on public.profiles for each row execute function public.zz_no()`,
    );
    undo.push(() =>
      sql(
        "drop trigger if exists zz_no on public.profiles; drop function if exists public.zz_no()",
      ),
    );
    expect(await ask(me)).toMatchObject({ status: "incomplete", reason: "auth_delete_failed" });
    expect((await mine()).error).not.toBeNull();
    expect((await theirs()).error).toBeNull();
    const files = await admin.storage.from("journal-images").list(me.id);
    expect(files.data).toEqual([]);
    await undo.pop()!();
    expect(await ask(me)).toMatchObject({ status: "completed" });
  }, 30_000);

  test("a database put back in place cannot give a lost deletion's number away", async () => {
    const [gone, me] = [await person(), await person()];
    expect(await ask(gone)).toMatchObject({ status: "completed" });
    const lost = await last();
    expect(lost.record_places).toHaveLength(4); // three stores and the witness
    const saved = await sql(
      `select row_to_json(r) from public.account_deletion_receipts r where id = '${lost.id}'`,
    );
    const back = () =>
      sql(
        `insert into public.account_deletion_receipts select * from json_populate_record(null::public.account_deletion_receipts, $j$${saved}$j$) on conflict do nothing`,
      );
    await sql(`delete from public.account_deletion_receipts where id = '${lost.id}'`);
    undo.push(back);
    expect(await ask(me)).toMatchObject({ status: "blocked", reason: "records_conflict" });
    // With two of three down there are too few to go on, and the one that is up still tells.
    stores[0]!.state.up = stores[1]!.state.up = false;
    expect(await ask(me)).toMatchObject({ status: "blocked", reason: "records_conflict" });
    stores[0]!.state.up = stores[1]!.state.up = true;
    expect(await exists(me)).toBe(true);
    // The refused ones took no number, and nothing changed outside.
    expect((await last()).deletion_no).toBe(lost.deletion_no - 1);
    const look = await tool("verify", "--stores");
    expect(look.code).toBe(1);
    expect(look.out).toContain(`deletion ${lost.deletion_no} is not in the database`);
    const save = await tool("save", "--stores");
    expect(save.code).toBe(0); // it can add nothing wrong: older ones are the same

    await back();
    expect(await ask(me)).toMatchObject({ status: "completed" });
    expect((await tool("verify", "--stores", "--known-last", await code())).out).toContain("OK ");
  }, 40_000);

  test("three stores: any one may be down, and is filled later; one that lost a record stops it", async () => {
    const people = await Promise.all([person(), person(), person(), person()]);
    stores[2]!.state.up = false;
    expect(await ask(people[0]!)).toMatchObject({ status: "completed" });
    const missed = await last();
    expect(missed.record_places).toHaveLength(3);
    stores[2]!.state.up = true;
    expect(stores[2]!.kept.has(markerName(missed.deletion_no))).toBe(false);
    expect(await ask(people[1]!)).toMatchObject({ status: "completed" });
    expect(stores[2]!.kept.has(markerName(missed.deletion_no))).toBe(true);
    expect((await tool("verify", "--stores")).out).toContain("OK ");

    // Two down is one too many.
    stores[0]!.state.up = stores[2]!.state.up = false;
    expect(await ask(people[2]!)).toMatchObject({ status: "blocked", reason: "record_failed" });
    stores[0]!.state.up = stores[2]!.state.up = true;
    // The refused one had a number, and is in one store. The next deletion fills the others.
    expect(await ask(people[2]!)).toMatchObject({ status: "completed" });

    // One store was put back to an older state, or somebody removed the latest.
    const { id, deletion_no } = await last();
    const before = new Map(stores[1]!.kept);
    undo.push(async () => before.forEach((text, name) => stores[1]!.kept.set(name, text)));
    for (const name of before.keys())
      if (name.startsWith(id) || name === markerName(deletion_no)) stores[1]!.kept.delete(name);
    expect(await ask(people[3]!)).toMatchObject({ status: "blocked", reason: "records_conflict" });
    expect(await exists(people[3]!)).toBe(true);
    const look = await tool("verify", "--stores");
    expect(look.out).toContain(`deletion ${deletion_no} is missing`);
    expect(look.code).toBe(1);
    await undo.pop()!();
    expect(await ask(people[3]!)).toMatchObject({ status: "completed" });
  }, 40_000);

  test("two deletions at once each get their own number, and the history stays whole", async () => {
    const people = await Promise.all(Array.from({ length: 5 }, person));
    const from = (await last()).deletion_no;
    const answers = await Promise.all(people.map((who) => ask(who)));
    expect(answers.map((a) => a["status"])).toEqual(people.map(() => "completed"));
    expect((await last()).deletion_no).toBe(from + 5);
    expect((await tool("verify", "--stores", "--known-last", await code())).out).toContain("OK ");
  }, 40_000);

  test("everything outside is read back, and what was tampered with is told from what is whole", async () => {
    const dirs = folders(3);
    const got = await tool("collect", ...at(dirs));
    expect([got.code, got.out]).toEqual([0, expect.stringContaining("OK ")]);
    for (const [i, dir] of dirs.entries())
      expect(readdirSync(dir).sort()).toEqual([...stores[i]!.kept.keys()].sort());
    for (const dir of dirs)
      for (const name of readdirSync(dir)) {
        const text = readFileSync(join(dir, name), "utf8");
        expect(text).not.toMatch(/@|user_id|rows_before|record_places/);
      }
    const proof = await code();
    expect((await tool("verify", ...at(dirs), "--known-last", proof)).code).toBe(0);

    /** The same change in every folder, as somebody would who can write to all. */
    const changed = async (change: (files: Map<string, string>) => Promise<void> | void) => {
      const copies = folders(2);
      for (const [i, copy] of copies.entries()) {
        cpSync(dirs[i]!, copy, { recursive: true });
        const files = new Map(
          readdirSync(copy).map((n) => [n, readFileSync(join(copy, n), "utf8")]),
        );
        for (const name of files.keys()) rmSync(join(copy, name));
        await change(files);
        for (const [name, text] of files) writeFileSync(join(copy, name), text);
      }
      return at(copies);
    };
    const recordsIn = (files: Map<string, string>) =>
      [...files]
        .filter(([name]) => !name.startsWith("no-"))
        .map(([, text]) => (JSON.parse(text) as { record: DeletionRecord }).record);
    const put = async (files: Map<string, string>, record: DeletionRecord) => {
      files.set(recordName(record), await recordText(record));
      files.set(markerName(Number(record["deletion_no"])), markerOf(record));
    };
    const top = await last();
    const madeUp = randomUUID();
    const cases: [string, RegExp, (files: Map<string, string>) => Promise<void> | void][] = [
      [
        "the latest is gone, with its number",
        /was written down and has no record here/,
        (files) => {
          for (const [name, text] of [...files])
            if (name.startsWith(top.id) || text.includes(top.id)) files.delete(name);
        },
      ],
      [
        "somebody else in a record, with a right checksum",
        /record_changed/,
        async (files) => {
          for (const r of recordsIn(files))
            if (r["deletion_no"] === top.deletion_no - 1)
              await put(files, { ...r, subject_digest: "f".repeat(64) });
        },
      ],
      [
        "and with a link that fits again",
        /chain_broken/,
        async (files) => {
          for (const r of recordsIn(files)) {
            if (r["deletion_no"] !== top.deletion_no - 1) continue;
            const other = { ...r, subject_digest: "f".repeat(64) };
            await put(files, { ...other, chain: await chainOf(other) });
          }
        },
      ],
      [
        "all links made again from there on",
        /is not the one that was written down/,
        async (files) => {
          const all = recordsIn(files).sort(
            (a, b) => Number(a["deletion_no"]) - Number(b["deletion_no"]),
          );
          const chains = new Map<number, string>();
          for (const r of all) {
            const no = Number(r["deletion_no"]);
            const other: DeletionRecord = {
              ...r,
              ...(no === 2 ? { subject_digest: "f".repeat(64) } : {}),
              previous_chain: chains.get(no - 1) ?? null,
            };
            const chain = await chainOf(other);
            chains.set(no, chain);
            await put(files, { ...other, chain });
          }
        },
      ],
      [
        "a customer added at the end, linked as it should be",
        /1 deletions are later than the one written down/,
        async (files) => {
          const it = recordsIn(files).find((r) => r.id === top.id)!;
          const made: DeletionRecord = {
            ...it,
            id: madeUp,
            subject_digest: "d".repeat(64),
            status: "completed",
            deletion_no: top.deletion_no + 1,
            previous_chain: top.chain,
          };
          await put(files, { ...made, chain: await chainOf(made) });
        },
      ],
    ];
    const loaded = () =>
      sql("select count(*) from public.account_deletion_receipts where loaded_at is not null");
    for (const [what, says, change] of cases) {
      const { out, code: exit } = await tool(
        "replay",
        ...(await changed(change)),
        "--known-last",
        proof,
        "--delete",
      );
      expect([what, out]).toEqual([what, expect.stringMatching(says)]);
      expect([what, exit]).toEqual([what, 2]);
    }
    expect(await loaded()).toBe("0");
    // Whole records on a database that is open: it says so, and loads nothing.
    const [seen] = folders(1);
    expect((await tool("collect", ...at(folders(3)), "--witness", seen!)).code).toBe(0);
    const [here, with_] = [at(dirs.slice(0, 2)), ["--witness", seen!, "--key", by.key]];
    const without = await tool("replay", ...here, "--known-last", proof);
    expect([without.code, without.out]).toEqual([2, expect.stringContaining("Give --witness")]);
    const open = await tool("replay", ...here, "--known-last", proof, ...with_);
    expect([open.code, open.out]).toEqual([2, expect.stringContaining("it is not closed")]);
    expect(await loaded()).toBe("0");
  }, 60_000);

  test("a store that is down or damaged is never mistaken for one that is empty", async () => {
    const dirs = folders(3);
    stores[0]!.state.up = false;
    const name = [...stores[1]!.kept.keys()].find((n) => n.endsWith("completed.json"))!;
    const good = stores[1]!.kept.get(name)!;
    stores[1]!.kept.set(name, good.replace("completed", "blocked"));
    undo.push(async () => void stores[1]!.kept.set(name, good));
    const { out, code: exit } = await tool("collect", ...at(dirs));
    expect(exit).toBe(1);
    expect(out).toMatch(/FAILED +127\.0\.0\.1:\d+: the store answered 503/);
    expect(out).toContain(`${name}: not copied`);
    expect(readdirSync(dirs[1]!)).not.toContain(name);
    expect(readdirSync(dirs[2]!).length).toBe(stores[2]!.kept.size);
    const look = await tool("verify", "--stores");
    expect(look.code).toBe(1);
    expect(look.out).toMatch(/cannot be read: the store answered 503/);
    expect(look.out).toContain(`${name} is damaged`);
  }, 30_000);

  test("the tool wants whole proofs and the right places", async () => {
    const dirs = folders(2);
    const no = async (args: string[], says: RegExp) => {
      const { out, code: exit } = await tool(...args);
      expect([args[0], out]).toEqual([args[0], expect.stringMatching(says)]);
      expect(exit).toBe(2);
    };
    await Promise.all([
      no(["replay", ...at(dirs), "--stores"], /replay reads folders/),
      no(["recover", ...at(dirs), "--stores"], /recover reads folders/),
      no(["collect", ...at(dirs)], /--records 3 times/),
      no(["verify"], /two different folders/),
      no(["verify", "--stores", "--known-last", "3"], /as it was printed/),
      no(["verify", "--stores", "--known-last", "1:abc"], /as it was printed/),
      no(["verify", "--stores", "--known-last", `1:${"0".repeat(32)}`], /not the one/),
      no(["verify", "--stores", "--known-last", `999:${"0".repeat(32)}`], /latest are missing/),
    ]);
  }, 30_000);
});
