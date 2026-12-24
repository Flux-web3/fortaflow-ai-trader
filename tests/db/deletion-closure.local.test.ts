/**
 * A closed database, changed ways to sign in, a history somebody rewrote, and everything that could
 * still add to a deleted account (0034). On real local Auth, Storage, PostgREST and Postgres, with the
 * real functions over HTTP. The restore itself is in scripts/ops/replay-drill.ts.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createHmac, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { custodian } from "../../scripts/e2e/test-witness.ts";
import { markerName } from "../../supabase/functions/account-data/records.ts";
import { sha256 } from "../../supabase/functions/account-data/witness.ts";
import { ANON, configured, SERVICE, startEdge, URL_ } from "./edge-harness.ts";

const ROOT = join(import.meta.dir, "../..");
const ORIGIN = "http://127.0.0.1:4399";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const HOUR = 3_600_000;
const quiet = { auth: { persistSession: false, autoRefreshToken: false } };
const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** A token exactly as the local Auth and Storage sign them. */
const signed = (claims: object) => {
  const text = `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}`;
  const secret = process.env["LOCAL_SUPABASE_JWT_SECRET"]!;
  return `${text}.${createHmac("sha256", secret).update(text).digest("base64url")}`;
};
const claimsIn = (jwt: string) =>
  JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;

/** The six digits an authenticator app shows (RFC 6238). */
function totp(secret: string, at = Date.now()): string {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  const bits = [...secret.replace(/=+$/, "")]
    .map((c) => alphabet.indexOf(c).toString(2).padStart(5, "0"))
    .join("");
  const key = Buffer.from(bits.match(/.{8}/g)!.map((b) => parseInt(b, 2)));
  const step = Buffer.alloc(8);
  step.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const mac = createHmac("sha1", key).update(step).digest();
  const from = mac.at(-1)! & 15;
  return String((mac.readUInt32BE(from) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

function store(n: number, kept = new Map<string, string>()) {
  const token = `closure-token-${n}-`.padEnd(32, "x");
  const state = { up: true };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const name = new URL(request.url).pathname.slice(1);
      if (!state.up) return new Response(null, { status: 503 });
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
    provider: `closure company ${n}`,
    administrator: `closure custodian ${n}`,
    location: `closure place ${n}`,
  };
  return { kept, state, server, setting };
}

(configured ? describe : describe.skip)("closed, changed, rewritten, and too late", () => {
  let admin: SupabaseClient;
  let container = "";
  const children: Bun.Subprocess[] = [];
  const stores = [store(1), store(2)];
  const witness = store(3);
  const by = custodian(new URL(URL_ || "http://none").host);
  const undo: (() => unknown)[] = [];
  let url = "";

  async function psql(input: string, role = "supabase_admin") {
    const child = Bun.spawn(
      [
        ..."docker exec -i -e PGPASSWORD=postgres".split(" "),
        container,
        ..."psql -h 127.0.0.1 -d postgres -XqAt -v ON_ERROR_STOP=1 -U".split(" "),
        role,
      ],
      { stdin: new Blob([input]), stdout: "pipe", stderr: "pipe" },
    );
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if (code !== 0) throw new Error(err);
    return out.trim();
  }
  const script = (name: string) => readFileSync(join(ROOT, `scripts/ops/${name}.sql`), "utf8");
  /** Close as an operator does. Opened again after the test whatever happens. */
  const close = async () => {
    undo.push(reopen);
    await psql(script("restore-close"), "postgres");
  };
  async function reopen() {
    const isClosed = await psql(
      "select count(*) from pg_policies where policyname like 'closed after a restore %'",
    );
    if (isClosed !== "0") {
      await psql(
        `set fortaflow.no_deletions_ever = 'on';\nset fortaflow.restore_accept = '${await exceptions()}';\n${script("restore-open")}`,
        "postgres",
      );
    }
    // The first call after the connections were ended may fail.
    for (let i = 0; i < 40; i += 1) {
      const { error } = await admin.auth.admin.listUsers({ perPage: 1 });
      if (!error && !(await admin.storage.listBuckets()).error) return;
      await Bun.sleep(250);
    }
  }
  /** Other suites leave receipts that do not fit together; they are not what this is about. */
  const exceptions = () =>
    psql(`select coalesce(string_agg(x, ','), '') from (
      select p ->> 'place' x from jsonb_array_elements(public.deletion_replay_check() -> 'problems' || public.deletion_history_check()) p
      union select u from jsonb_array_elements_text(public.deletion_replay_check() -> 'undecided') u) s`);

  async function serve(change: Record<string, string> = {}) {
    const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
    const at = `http://127.0.0.1:${probe.port}`;
    await probe.stop(true);
    children.push(
      Bun.spawn(["bun", "scripts/e2e/serve-account-data.ts", new URL(at).port], {
        cwd: ROOT,
        stdout: "ignore",
        stderr: "ignore",
        env: {
          ...process.env,
          APP_ORIGIN: ORIGIN,
          DELETION_RECORD_STORES: JSON.stringify(stores.map((s) => s.setting)),
          DELETION_WITNESS: JSON.stringify({ ...witness.setting, key: by.key }),
          DELETION_CHECKPOINT_MAX_AGE_HOURS: "24",
          ...change,
        },
      }),
    );
    for (let i = 0; i < 100; i += 1) {
      if (await fetch(at, { headers: { Origin: ORIGIN } }).catch(() => null)) break;
      await Bun.sleep(100);
    }
    return at;
  }

  beforeAll(async () => {
    admin = createClient(URL_, SERVICE, quiet);
    const names = Bun.spawnSync(["docker", "ps", "--format", "{{.Names}}"]).stdout.toString();
    container = names.split("\n").find((name) => name.startsWith("supabase_db_"))!;
    await psql("delete from public.account_deletion_receipts");
    witness.kept.set(...by.seal());
    url = await serve();
  }, 30_000);
  afterEach(async () => {
    for (const s of [...stores, witness]) s.state.up = true;
    while (undo.length > 0) await undo.pop()!();
  }, 30_000);
  /** People that the edge harness made. */
  const made: string[] = [];
  afterAll(async () => {
    for (const child of children) child.kill();
    for (const s of [...stores, witness]) await s.server.stop(true);
    // The SQL suites that run next count rows.
    await psql("delete from auth.users where email like 'close-%@fortaflow.example.test'");
    for (const id of made) await psql(`delete from auth.users where id = '${id}'`);
  });

  async function person() {
    const login = {
      email: `close-${randomUUID()}@fortaflow.example.test`,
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
    return {
      db,
      jwt: data.session?.access_token ?? "",
      refresh: data.session?.refresh_token ?? "",
    };
  };
  const ask = async (who: Person, given?: string, at = url): Promise<Record<string, unknown>> => {
    const response = await fetch(at, {
      method: "POST",
      headers: { Origin: ORIGIN, Authorization: `Bearer ${given ?? (await signIn(who)).jwt}` },
      body: JSON.stringify({ action: "delete", confirmEmail: who.email }),
    });
    return { http: response.status, ...((await response.json()) as Record<string, unknown>) };
  };
  const exists = async (who: Person) =>
    (await admin.auth.admin.getUserById(who.id)).data.user !== null;
  const link = async (who: Person, db: SupabaseClient) => {
    const path = `${who.id}/${randomUUID()}.png`;
    const { data, error } = await db.storage.from("journal-images").createSignedUploadUrl(path);
    if (error) throw error;
    return { path, token: data.token };
  };
  const upload = ({ path, token }: { path: string; token: string }) =>
    createClient(URL_, ANON, quiet)
      .storage.from("journal-images")
      .uploadToSignedUrl(path, token, PNG, { contentType: "image/png" });
  const changedAt = (who: Person) =>
    psql(`select public.account_credentials_changed_at('${who.id}')`);

  // --- Closure ------------------------------------------------------------------------------

  /** Close by hand, and as a restored copy closes itself. */
  const ways: [string, () => Promise<unknown>][] = [
    ["closed by hand", close],
    [
      "another database than the one that was opened",
      async () => {
        undo.push(() =>
          psql("update public.database_gate set identity = public.database_identity()"),
        );
        await psql("update public.database_gate set identity = 'a restored copy'");
      },
    ],
  ];
  test.each(ways)(
    "%s: every function with the service key is refused, and unharmed",
    async (_, shut) => {
      const edge = await startEdge();
      undo.push(() => edge.stop());
      const secret = "scheduler-secret-of-this-test";
      const [broker, alerts, jobs] = await Promise.all([
        edge.start("broker", { CTRADER_CLIENT_ID: "x", CTRADER_CLIENT_SECRET: "y" }),
        edge.start("vie-alerts", {
          VIE_ALERTS_ENABLED: "true",
          VIE_ALERTS_ENVIRONMENT: "local",
          VIE_ALERTS_MIN_SAMPLES: "2",
          VIE_ALERTS_MAX_LAG_SECONDS: "60",
          VIE_ALERTS_SLOT_POLICY: "all_windows",
          VIE_ALERTS_RUN_SECRET: secret,
        }),
        edge.start("integrations", { RUN_JOBS_SECRET: secret }),
      ]);
      const user = await edge.user();
      made.push(user.id);
      const connectionId = (
        await edge.api(user, { action: "connect", providerId: "metatrader5", credentials: {} })
      ).body.connectionId as string;
      const { code } = (await edge.api(user, { action: "connector-pair", connectionId })).body;
      const device = { label: "Desk PC", platform: "mt5" };
      const token = (await edge.connector(null, { action: "pair", code, device })).body
        .deviceToken as string;
      const beat = () => edge.connector(token, { action: "heartbeat" });
      expect((await beat()).status).toBe(200);
      const me = await person();
      const { jwt, refresh, db } = await signIn(me);
      // Auth makes a second renewal within seconds without a new row.
      expect((await db.auth.refreshSession({ refresh_token: refresh })).error).toBeNull();
      const post = async (at: string, body: object, headers: Record<string, string>) => {
        const response = await fetch(at, {
          method: "POST",
          headers: { "content-type": "application/json", ...headers },
          body: JSON.stringify(body),
        });
        return { status: response.status, text: await response.text() };
      };
      const count = () =>
        psql(`select string_agg(n || ' ' || (xpath('/row/c/text()', query_to_xml('select count(*) c from public.' || n, false, true, '')))[1]::text, ',' order by n)
            from unnest(array['provider_connections','provider_credentials','connector_devices','broker_connections','vie_alert_runs','account_deletion_receipts','provider_sync_jobs']) n`);
      const before = await count();

      await shut();
      edge.requests();
      const [mine, theirs] = [
        { authorization: `Bearer ${jwt}` },
        { authorization: `Bearer ${user.jwt}` },
      ];
      const now = new Date().toISOString();
      const answers = {
        heartbeat: (await beat()).status,
        ingest: (
          await edge.connector(token, {
            action: "ingest",
            runId: "r",
            window: { from: now, to: now },
            final: true,
            account: { login: 5, server: "D", currency: "USD", balance: 1, equity: 1 },
          })
        ).status,
        pair: (await edge.connector(null, { action: "pair", code: "ABCD-EFGH", device })).status,
        unpair: (await edge.connector(token, { action: "unpair" })).status,
        list: (await edge.api(user, { action: "connections" })).status,
        connect: (
          await edge.api(user, {
            action: "connect",
            providerId: "bybit",
            credentials: { apiKey: "k".repeat(18), apiSecret: "s".repeat(36) },
          })
        ).status,
        jobs: (await post(jobs, { action: "run-jobs" }, { "x-run-jobs-secret": secret })).status,
        sync: (await post(broker, { action: "sync", connectionId }, theirs)).status,
        ctrader: (
          await post(
            broker,
            { action: "connect-ctrader", code: "c", redirectUri: "http://x" },
            mine,
          )
        ).status,
        evaluate: (await post(alerts, { action: "tick" }, { "x-vie-alerts-secret": secret }))
          .status,
        purge: (await post(alerts, { action: "purge" }, { "x-vie-alerts-secret": secret })).status,
        deletion: (await ask(me, jwt))["http"],
      };
      // 5xx: "not now". A 401 would make a computer forget its pairing, and a 404 is a lie.
      expect(Object.entries(answers).filter(([, status]) => !(Number(status) >= 500))).toEqual([]);
      // Nobody outside was asked for anything on behalf of an account that may be a deleted one.
      expect(edge.requests().filter((line) => !/ \/(rest|auth|storage)\/v1\//.test(line))).toEqual(
        [],
      );
      expect(await count()).toBe(before);
      const anew = createClient(URL_, ANON, quiet).auth;
      expect((await anew.signInWithPassword(me)).error).not.toBeNull();
      expect((await anew.refreshSession({ refresh_token: refresh })).error).not.toBeNull();
      const email = `new-${randomUUID()}@fortaflow.example.test`;
      expect((await anew.signUp({ email, password: randomUUID() })).error).not.toBeNull();

      await undo.pop()!();
      expect((await beat()).status).toBe(200);
      expect(await exists(me)).toBe(true);
    },
    60_000,
  );

  test("closing ends what had begun, and nobody gets in from then on", async () => {
    const me = await person();
    const { db, jwt, refresh } = await signIn(me);
    const links = await Promise.all([0, 1, 2, 3].map(() => link(me, db)));
    const [asMe, asServer] = [jwt, SERVICE].map((key) =>
      createClient(URL_, ANON, {
        ...quiet,
        global: { headers: { Authorization: `Bearer ${key}` } },
      }),
    );
    // Uploads that hang on the same lock hold Storage's tables: closing must not wait for them.
    // A write that has passed every check and waits for a lock when the database is closed.
    const holder = psql(
      `begin; select 1 from public.profiles where id = '${me.id}' for update; select pg_sleep(6); commit;`,
    );
    const until = async (query: string) => {
      for (let i = 0; i < 40 && (await psql(query)) !== "t"; i += 1) await Bun.sleep(50);
    };
    await until(
      "select exists (select 1 from pg_stat_activity where query like '%pg_sleep(6)%' and wait_event = 'PgSleep')",
    );
    const pending = asServer!
      .from("profiles")
      .update({ name: "written late" })
      .eq("id", me.id)
      .select("id")
      .then((r) => r);
    const waiting =
      "select exists (select 1 from pg_stat_activity where usename = 'authenticator' and wait_event_type = 'Lock')";
    await until(waiting);
    expect(await psql(waiting)).toBe("t");

    let closed = false;
    const inside: string[] = [];
    let asked = 0;
    let on = true;
    const tries: [string, () => PromiseLike<{ error: unknown }>][] = [
      ["read as the person", () => asMe!.from("profiles").select("id")],
      ["read as the server", () => asServer!.from("profiles").select("id").limit(1)],
      ["call as the server", () => asServer!.rpc("account_subject_digest", { p_user: me.id })],
      ["sign in", () => createClient(URL_, ANON, quiet).auth.signInWithPassword(me)],
      [
        "renew",
        () => createClient(URL_, ANON, quiet).auth.refreshSession({ refresh_token: refresh }),
      ],
      [
        "sign up",
        () =>
          createClient(URL_, ANON, quiet).auth.signUp({
            email: `new-${randomUUID()}@fortaflow.example.test`,
            password: randomUUID(),
          }),
      ],
      ["use an upload link", () => upload(links[0]!)],
      [
        "upload as the server",
        () =>
          asServer!.storage
            .from("journal-images")
            .upload(`${me.id}/${randomUUID()}.png`, PNG, { contentType: "image/png" }),
      ],
    ];
    const loops = tries.map(async ([what, go]) => {
      while (on) {
        const began = closed;
        const { error } = await go();
        if (began && !error) inside.push(what);
        asked += 1;
        await Bun.sleep(10);
      }
    });
    await Bun.sleep(300);
    const began = Date.now();
    await close();
    closed = true;
    expect(Date.now() - began).toBeLessThan(4000);
    await Bun.sleep(2500);
    on = false;
    await Promise.all(loops);
    await holder;
    expect((await pending).error).not.toBeNull();
    expect(await psql(`select name from public.profiles where id = '${me.id}'`)).not.toBe(
      "written late",
    );
    expect(inside).toEqual([]);
    expect(asked).toBeGreaterThan(100);
    await undo.pop()!();
    expect((await asMe!.from("profiles").select("id")).data).toHaveLength(1);
    expect((await upload(links[1]!)).error).toBeNull();
  }, 60_000);

  test("without a gate, or with one that nobody asks, nothing is deleted", async () => {
    const me = await person();
    // Without a gate Auth begins no session either, so this one is from before.
    const { jwt } = await signIn(me);
    const identity = await psql("delete from public.database_gate returning identity");
    undo.push(() =>
      psql(
        `insert into public.database_gate (identity) values ('${identity}') on conflict (singleton) do nothing`,
      ),
    );
    expect(await ask(me, jwt)).toMatchObject({ http: 503 });
    expect((await admin.from("profiles").select("id").limit(1)).error?.message).toBe(
      "closed after a restore",
    );
    await undo.pop()!();
    undo.push(() => psql(script("gate-arm"), "postgres"));
    await psql("alter role authenticator reset pgrst.db_pre_request");
    expect(await ask(me, jwt)).toMatchObject({ http: 503 });
    expect(await psql("select public.database_gate_state()")).toBe("unarmed");
    await undo.pop()!();
    undo.push(() => psql(script("gate-arm"), "postgres"));
    await psql("drop trigger refuse_while_closed on auth.sessions");
    expect(await ask(me)).toMatchObject({ http: 503 });
    await undo.pop()!();
    expect(await ask(me)).toMatchObject({ status: "completed" });
  }, 30_000);

  // --- Who is asking --------------------------------------------------------------------------

  test("a second factor: the password alone is not enough, and one just added waits", async () => {
    const me = await person();
    const { db } = await signIn(me);
    const made = await db.auth.mfa.enroll({ factorType: "totp" });
    if (made.error) throw made.error;
    const factorId = made.data.id;
    const secret = made.data.totp.secret;
    // Not finished: it protects nothing yet, and is no change.
    expect(await changedAt(me)).toBe("");
    expect(
      (await db.auth.mfa.challengeAndVerify({ factorId, code: totp(secret) })).error,
    ).toBeNull();
    expect(await changedAt(me)).not.toBe("");
    const jwtNow = (await db.auth.getSession()).data.session!.access_token;
    expect(await ask(me, jwtNow)).toMatchObject({
      http: 403,
      code: "credentials_changed_recently",
    });
    await psql(`delete from public.account_credential_changes where user_id = '${me.id}'`);

    const alone = await signIn(me);
    expect(claimsIn(alone.jwt)["aal"]).toBe("aal1");
    expect(await ask(me, alone.jwt)).toMatchObject({ http: 403, code: "recent_sign_in_required" });
    const wrong = await alone.db.auth.mfa.challengeAndVerify({ factorId, code: "000000" });
    expect(wrong.error).not.toBeNull();
    // Auth takes a code once, so the one of the next half minute.
    const both = await alone.db.auth.mfa.challengeAndVerify({
      factorId,
      code: totp(secret, Date.now() + 30_000),
    });
    expect(both.error).toBeNull();
    expect(await ask(me, both.data!.access_token)).toMatchObject({ status: "completed" });
    expect(await exists(me)).toBe(false);
  }, 30_000);

  test("Google: a recent sign-in deletes, an old one does not, and linking, replacing or unlinking waits", async () => {
    const me = await person();
    /** What Auth makes of somebody who came back from Google `age` seconds ago. */
    const fromGoogle = async (age: number) => {
      const { jwt } = await signIn(me);
      const claims = claimsIn(jwt);
      const timestamp = Math.floor(Date.now() / 1000) - age;
      return signed({ ...claims, amr: [{ method: "oauth", timestamp }] });
    };
    await psql(`insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at, last_sign_in_at)
      values ('g-${me.id}', '${me.id}', '{"sub": "g-${me.id}"}', 'google', now(), now(), now())`);
    // Made with the account: not a change. Neither is what every sign-in writes.
    expect(await changedAt(me)).toBe("");
    await psql(
      `update auth.identities set last_sign_in_at = now(), updated_at = now(), identity_data = identity_data || '{"picture": "new"}' where user_id = '${me.id}'`,
    );
    expect(await changedAt(me)).toBe("");
    expect(await ask(me, await fromGoogle(3600))).toMatchObject({
      http: 403,
      code: "recent_sign_in_required",
    });

    const waits = { http: 403, code: "credentials_changed_recently" };
    const changes = [
      `update auth.identities set provider_id = 'someone-else-${me.id}' where user_id = '${me.id}' and provider = 'google'`,
      `delete from auth.identities where user_id = '${me.id}' and provider = 'google'`,
      `update auth.users set created_at = now() - interval '1 day' where id = '${me.id}';
       insert into auth.identities (provider_id, user_id, identity_data, provider, created_at, updated_at) values ('again-${me.id}', '${me.id}', '{}', 'google', now(), now())`,
      `update auth.users set phone = '1555${String(Date.now()).slice(-7)}' where id = '${me.id}'`,
    ];
    for (const change of changes) {
      await psql(change);
      expect([change, await ask(me, await fromGoogle(5))]).toMatchObject([change, waits]);
      await psql(`delete from public.account_credential_changes where user_id = '${me.id}';
                  update auth.identities set created_at = created_at - interval '3 days' where user_id = '${me.id}'`);
    }
    // A second factor somebody took away.
    await psql(`insert into auth.mfa_factors (id, user_id, factor_type, status, created_at, updated_at, secret)
                values (gen_random_uuid(), '${me.id}', 'totp', 'verified', now(), now(), 'x')`);
    await psql(
      `delete from public.account_credential_changes where user_id = '${me.id}'; delete from auth.mfa_factors where user_id = '${me.id}'`,
    );
    expect(await ask(me, await fromGoogle(5))).toMatchObject(waits);
    await psql(
      `update public.account_credential_changes set changed_at = now() - interval '25 hours' where user_id = '${me.id}'`,
    );
    expect(await ask(me, await fromGoogle(5))).toMatchObject({ status: "completed" });
  }, 30_000);

  test("neither limit has a value until somebody sets it", async () => {
    const me = await person();
    for (const missing of [
      "ACCOUNT_DELETION_SIGN_IN_SECONDS",
      "ACCOUNT_DELETION_HOLD_HOURS",
      "DELETION_CHECKPOINT_MAX_AGE_HOURS",
      "DELETION_WITNESS",
    ]) {
      const at = await serve({ [missing]: "" });
      expect([missing, await ask(me, undefined, at)]).toMatchObject([missing, { http: 500 }]);
    }
    expect(await exists(me)).toBe(true);
  }, 40_000);

  // --- The history ----------------------------------------------------------------------------

  const last = async () =>
    JSON.parse(
      await psql(
        "select row_to_json(r) from public.account_deletion_receipts r where deletion_no is not null order by deletion_no desc limit 1",
      ),
    ) as { id: string; deletion_no: number; chain: string };
  /** The custodian signs what is there now, as if it had been read `hours` ago. */
  let newest = 1;
  const sealNow = async (hours = 0, change: object = {}) => {
    const { deletion_no: no, chain } = await last();
    const deletions = Number(
      await psql(
        "select count(*) from public.account_deletion_receipts where deletion_no is not null",
      ),
    );
    const previous = await sha256(witness.kept.get(`seal-${newest}.json`)!);
    newest += 1;
    const made_at = new Date(Date.now() - hours * HOUR).toISOString();
    return by.seal({ no: newest, previous, made_at, deletions, last: { no, chain }, ...change });
  };
  /** Take these files away until the end of the test. */
  const without = (from: Map<string, string>, names: string[]) => {
    const was = new Map(from);
    undo.push(() => was.forEach((text, name) => from.set(name, text)));
    for (const name of names) from.delete(name);
  };
  const about = (from: Map<string, string>, id: string) =>
    [...from].filter(([name, text]) => name.startsWith(id) || text.includes(id)).map(([n]) => n);

  test("everything put back together: the signed checkpoint still knows", async () => {
    const [gone, other, me] = [await person(), await person(), await person()];
    expect(await ask(gone)).toMatchObject({ status: "completed" });
    expect(await ask(other)).toMatchObject({ status: "completed" });
    witness.kept.set(...(await sealNow()));
    const conflict = { status: "blocked", reason: "records_conflict" };

    // The latest deletion taken out of the database, both stores and the witness's own notes.
    const top = await last();
    const saved = await psql(
      `select row_to_json(r) from public.account_deletion_receipts r where id = '${top.id}'`,
    );
    for (const place of [...stores, witness]) without(place.kept, about(place.kept, top.id));
    await psql(`delete from public.account_deletion_receipts where id = '${top.id}'`);
    undo.push(() =>
      psql(
        `insert into public.account_deletion_receipts select * from json_populate_record(null::public.account_deletion_receipts, $j$${saved}$j$) on conflict do nothing`,
      ),
    );
    expect(await ask(me)).toMatchObject(conflict);
    // And the checkpoint too: this function has seen it.
    without(witness.kept, [`seal-${newest}.json`]);
    // (The first request already remembers nothing: it was refused. So let it accept one first.)
    while (undo.length > 0) await undo.pop()!();
    expect(await ask(await person())).toMatchObject({ status: "completed" });
    without(witness.kept, [`seal-${newest}.json`]);
    expect(await ask(me)).toMatchObject(conflict);
    await undo.pop()!();

    // Only the stores: gone from both, and nothing in the database's favour.
    for (const s of stores) without(s.kept, [markerName(top.deletion_no)]);
    expect(await ask(me)).toMatchObject(conflict);
    while (undo.length > 0) await undo.pop()!();
    // Only the witness: its latest note.
    without(witness.kept, [markerName((await last()).deletion_no)]);
    expect(await ask(me)).toMatchObject(conflict);
    await undo.pop()!();
    expect(await exists(me)).toBe(true);
    expect(await ask(me)).toMatchObject({ status: "completed" });
  }, 60_000);

  test("a checkpoint that is old, from the future, forged, or for something else", async () => {
    const me = await person();
    const good = newest;
    const refusedWith = async (seal: [string, string] | null, reason: string) => {
      if (seal) {
        witness.kept.set(...seal);
        undo.push(() => witness.kept.delete(seal[0]));
      }
      expect(await ask(me)).toMatchObject({ status: "blocked", reason });
      while (undo.length > 0) await undo.pop()!();
      newest = good;
    };
    await refusedWith(await sealNow(24.1), "history_unproven");
    await refusedWith(await sealNow(-1), "history_unproven");
    await refusedWith(await sealNow(0, { project: "another.example.test" }), "records_conflict");
    await refusedWith(await sealNow(0, { deletions: 1 }), "records_conflict");
    await refusedWith(await sealNow(0, { previous: "0".repeat(64) }), "records_conflict");
    await refusedWith(await sealNow(0, { no: good + 2 }), "records_conflict"); // a gap
    // Signed by somebody else, or changed after it was signed.
    const thief = custodian(new URL(URL_).host);
    const [name, text] = await sealNow();
    const { seal } = JSON.parse(text) as { seal: object };
    await refusedWith(thief.seal(seal), "records_conflict");
    await refusedWith([name, text.replace(/"deletions":\d+/, '"deletions":0')], "records_conflict");
    await refusedWith([name, "{}"], "record_failed");
    // The witness cannot be asked. Two good stores do not make up for it.
    witness.state.up = false;
    await refusedWith(null, "record_failed");
    witness.state.up = true;
    expect(await exists(me)).toBe(true);
    expect(await ask(me)).toMatchObject({ status: "completed" });
  }, 60_000);

  test("old notes in the database cannot be exchanged for others", async () => {
    const at = { key_id: "0".repeat(16), made_at: new Date().toISOString() };
    const note = (no: number, fingerprint: string) =>
      admin.rpc("note_deletion_seal", {
        p_key: at.key_id,
        p_no: no,
        p_fingerprint: fingerprint.repeat(64),
        p_made_at: at.made_at,
      });
    expect((await note(5, "a")).error).toBeNull();
    expect((await note(5, "a")).error).toBeNull();
    for (const [no, print] of [
      [5, "b"],
      [4, "a"],
    ] as const)
      expect((await note(no, print)).error?.code).toBe("23505");
    for (const table of ["deletion_seals", "account_upload_holds", "database_gate"]) {
      const { error } = await admin
        .from(table)
        .delete()
        .not(
          table === "deletion_seals"
            ? "no"
            : table === "account_upload_holds"
              ? "began_at"
              : "identity",
          "is",
          null,
        );
      expect([table, error?.code]).toEqual([table, "42501"]);
    }
  });

  // --- Too late -------------------------------------------------------------------------------

  test("nothing about a receipt lifts the upload protection, and it ends by itself", async () => {
    const me = await person();
    const { db } = await signIn(me);
    const [early, late, after] = [await link(me, db), await link(me, db), await link(me, db)];
    await psql(
      `create function public.zz_no() returns trigger language plpgsql as $f$ begin raise exception 'no'; end $f$;
       create trigger zz_no before delete on public.profiles for each row execute function public.zz_no()`,
    );
    undo.push(() =>
      psql(
        "drop trigger if exists zz_no on public.profiles; drop function if exists public.zz_no()",
      ),
    );
    const { receiptId } = await ask(me);
    expect((await upload(early)).error).not.toBeNull();
    // What the service key can do to a receipt, and what only the owner can.
    await admin
      .from("account_deletion_receipts")
      .update({ status: "blocked", reason_code: "record_failed" })
      .eq("id", receiptId);
    expect((await upload(early)).error).not.toBeNull();
    const saved = await psql(
      `delete from public.account_deletion_receipts where id = '${String(receiptId)}' returning row_to_json(account_deletion_receipts)`,
    );
    undo.push(() =>
      psql(
        `insert into public.account_deletion_receipts select * from json_populate_record(null::public.account_deletion_receipts, $j$${saved}$j$)`,
      ),
    );
    expect((await upload(late)).error).not.toBeNull();
    expect((await admin.storage.from("journal-images").list(me.id)).data).toEqual([]);
    // Still there after two hours, gone after 2 h 10 min: longer than any link lives.
    const age = (minutes: number) =>
      psql(
        `update public.account_upload_holds set began_at = now() - interval '${minutes} minutes' where subject_digest = public.account_subject_digest('${me.id}')`,
      );
    await age(129);
    expect((await upload(late)).error).not.toBeNull();
    await age(131);
    expect((await upload(after)).error).toBeNull();
    while (undo.length > 0) await undo.pop()!();
    expect(await ask(me)).toMatchObject({ status: "completed" });
    expect((await admin.storage.from("journal-images").list(me.id)).data).toEqual([]);
  }, 40_000);

  test("links, sessions, resumable uploads and queued work after a deletion: nothing comes back", async () => {
    const me = await person();
    const { db, jwt, refresh } = await signIn(me);
    const links = await Promise.all(Array.from({ length: 12 }, () => link(me, db)));
    const [{ path, token }] = links as [{ path: string; token: string }];
    const now = Math.floor(Date.now() / 1000);
    // Signed like this one Storage takes it, so what refuses the next is that it has expired.
    const other = { ...claimsIn(token), url: `journal-images/${me.id}/other.png` };
    const [valid, expired] = [
      signed({ ...other, iat: now, exp: now + 7200 }),
      signed({ ...other, iat: now - 7300, exp: now - 100 }),
    ];
    const at = `${me.id}/other.png`;
    expect((await upload({ path: at, token: expired })).error).not.toBeNull();
    expect((await upload({ path: at, token: valid })).error).toBeNull();

    // An upload in parts, begun before.
    const resumable = `${URL_}/storage/v1/upload/resumable`;
    const meta = (values: Record<string, string>) =>
      Object.entries(values)
        .map(([k, v]) => `${k} ${Buffer.from(v).toString("base64")}`)
        .join(",");
    const tus = { "Tus-Resumable": "1.0.0", Authorization: `Bearer ${jwt}`, apikey: ANON };
    const begin = (name: string) =>
      fetch(resumable, {
        method: "POST",
        headers: {
          ...tus,
          "Upload-Length": "8",
          "Upload-Metadata": meta({
            bucketName: "journal-images",
            objectName: `${me.id}/${name}`,
            contentType: "image/png",
          }),
        },
      });
    const begun = await begin("parts.png");
    expect(begun.status).toBe(201);
    const half = (from: number) =>
      fetch(begun.headers.get("location")!.replace(/^https?:\/\/[^/]+/, URL_), {
        method: "PATCH",
        headers: {
          ...tus,
          "Upload-Offset": String(from),
          "Content-Type": "application/offset+octet-stream",
        },
        body: PNG.slice(from, from + 4),
      });
    expect((await half(0)).status).toBe(204);

    const connection = await admin
      .from("provider_connections")
      .insert({ user_id: me.id, provider_id: "bybit", label: "x", status: "connected" })
      .select("id")
      .single();
    if (connection.error) throw new Error(connection.error.message);
    const work = { user_id: me.id, connection_id: connection.data.id as string, mode: "initial" };
    const queued = await admin.from("provider_sync_jobs").insert(work).select("id").single();
    if (queued.error) throw new Error(queued.error.message);

    // Every link again and again, from before the deletion until after it.
    let running = true;
    const results: boolean[] = [];
    const senders = links.map(async (one) => {
      while (running) results.push(!(await upload(one)).error);
    });
    const answer = await ask(me);
    await Bun.sleep(500);
    running = false;
    await Promise.all(senders);
    expect(answer).toMatchObject({ status: "completed" });
    expect(results.length).toBeGreaterThan(links.length);

    expect((await upload({ path, token })).error).not.toBeNull();
    expect((await upload({ path: at, token: valid })).error).not.toBeNull();
    expect((await half(4)).status).toBeGreaterThanOrEqual(400);
    expect((await begin("new.png")).status).toBeGreaterThanOrEqual(400);
    expect((await db.auth.refreshSession({ refresh_token: refresh })).error).not.toBeNull();
    expect((await admin.from("provider_sync_jobs").insert(work)).error).not.toBeNull();
    expect(
      (await admin.from("provider_sync_jobs").select("id").eq("id", queued.data.id)).data,
    ).toEqual([]);
    const old = createClient(URL_, ANON, {
      ...quiet,
      global: { headers: { Authorization: `Bearer ${jwt}` } },
    });
    expect((await old.from("profiles").insert({ id: me.id, name: "back" })).error).not.toBeNull();
    const left = await admin.rpc("account_data_audit", {
      p_user: me.id,
      p_identifiers: [me.email],
    });
    expect(left.data.held).toEqual({});
    expect(await psql(`select count(*) from storage.objects where name like '${me.id}/%'`)).toBe(
      "0",
    );
  }, 60_000);
});
