/**
 * SPR-08 cross-user disclosure, through the REAL local API (GoTrue, PostgREST, Postgres).
 *
 * User A names a strategy version of user B, then a version that does not exist. The whole
 * HTTP answer (status, body, and the headers that describe it) must be the same, on every
 * path that takes a version id: the import RPC (preview and commit), insert, update, and the
 * check function itself. tests/sql/journal_attribution.sql B10 proves the same inside the
 * database.
 *
 * Skipped visibly without LOCAL_SUPABASE_*; a failure when REQUIRE_LOCAL_SUPABASE=1 (CI).
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";

const URL_ = process.env["LOCAL_SUPABASE_URL"] ?? "";
const ANON = process.env["LOCAL_SUPABASE_ANON_KEY"] ?? "";
const SERVICE = process.env["LOCAL_SUPABASE_SERVICE_ROLE_KEY"] ?? "";
const configured = Boolean(URL_ && ANON && SERVICE);
const required = process.env["REQUIRE_LOCAL_SUPABASE"] === "1";
if (configured && !["127.0.0.1", "localhost", "::1", "[::1]"].includes(new URL(URL_).hostname))
  throw new Error("journal-attribution.local.test.ts refuses a non-loopback Supabase URL");

const A = {
  id: "aaaaaaaa-0000-4000-8000-00000000000a",
  email: "trader.a@fortaflow.example.test",
  password: "local-only-trader-a-1",
};
const B = {
  id: "bbbbbbbb-0000-4000-8000-00000000000b",
  email: "trader.b@fortaflow.example.test",
  password: "local-only-trader-b-1",
};
const NO_SUCH = "0badc0de-0000-4000-8000-000000000000";

type Json = Record<string, unknown>;
interface Answer {
  status: number;
  contentType: string | null;
  proxyStatus: string | null;
  body: unknown;
}

async function call(token: string, method: string, path: string, body?: unknown): Promise<Answer> {
  const res = await fetch(`${URL_}${path}`, {
    method,
    headers: {
      apikey: token === SERVICE ? SERVICE : ANON,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      prefer: "return=representation",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await res.text();
  return {
    status: res.status,
    contentType: res.headers.get("content-type"),
    proxyStatus: res.headers.get("proxy-status"),
    body: text ? JSON.parse(text) : null,
  };
}

async function signIn(user: { email: string; password: string }): Promise<string> {
  const res = await fetch(`${URL_}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: ANON, "content-type": "application/json" },
    body: JSON.stringify({ email: user.email, password: user.password }),
  });
  if (!res.ok) throw new Error(`sign-in failed: HTTP ${res.status}`);
  return ((await res.json()) as { access_token: string }).access_token;
}

const trade = (over: Json) => ({
  traded_at: "2024-06-03T10:00:00Z",
  instrument: "EURUSD",
  direction: "long",
  entry_price: 1.1,
  exit_price: 1.2,
  pnl: 5,
  outcome: "win",
  session: "London",
  ...over,
});

const importOf = (label: string, strategy: string | null, version: string | null) => ({
  p_batch: {
    file_sha256: randomUUID().replaceAll("-", "").repeat(2),
    file_name: "probe.csv",
    byte_size: 10,
    account_label: label,
    mapping: {},
    date_order: "year-first",
    time_zone_kind: "utc",
    time_zone: "UTC",
    strategy_id: strategy,
    strategy_version_id: version,
  },
  p_rows: [
    {
      row_number: 2,
      cells: [label],
      entry: {
        instrument: "EURUSD",
        direction: "long",
        entry_price: 1.1,
        exit_price: 1.2,
        pnl: 5,
        session: "London",
        entered_local: "2024-06-03 09:00",
        exited_local: "2024-06-03 10:00",
      },
    },
  ],
});

/** The answer without the ids the database generated for this one call. */
function comparable(answer: Answer): Answer {
  const body = structuredClone(answer.body) as Json;
  delete body["batch_id"];
  for (const row of (body["rows"] ?? []) as Json[]) {
    delete row["entry_id"];
  }
  return { ...answer, body };
}
const attributions = (answer: Answer) =>
  ((answer.body as Json)["rows"] as Json[]).map((r) => r["attribution"]);

describe("local Supabase availability (journal attribution)", () => {
  test(configured ? "local stack configured" : "SKIPPED: local Supabase not configured", () => {
    if (required) expect(configured).toBe(true);
  });
});

const d = configured ? describe : describe.skip;

d("another user's strategy version is indistinguishable from one that does not exist", () => {
  const RPC = "/rest/v1/rpc/import_journal_batch";
  const label = `probe ${randomUUID()}`;
  let a = "";
  let b = "";
  let ownStrategy = "";
  let ownVersion = "";
  let foreignStrategy = "";
  let foreignVersion = "";
  let ownEntry = "";

  const versionOf = async (user: string) => {
    const r = await call(
      SERVICE,
      "GET",
      `/rest/v1/strategy_versions?user_id=eq.${user}&select=id,strategy_id&order=created_at&limit=1`,
    );
    const row = (r.body as { id: string; strategy_id: string }[])[0];
    if (!row) throw new Error("the seed has no strategy version for this user");
    return row;
  };
  const wipeA = () =>
    call(SERVICE, "DELETE", `/rest/v1/journal_entries?user_id=eq.${A.id}&notes=eq.${label}`);
  const wipeImports = () =>
    call(
      SERVICE,
      "DELETE",
      `/rest/v1/journal_entries?user_id=in.(${A.id},${B.id})&import_batch_id=not.is.null&traded_at=eq.2024-06-03T10:00:00Z&instrument=eq.EURUSD`,
    );

  beforeAll(async () => {
    [a, b] = await Promise.all([signIn(A), signIn(B)]);
    ({ id: ownVersion, strategy_id: ownStrategy } = await versionOf(A.id));
    ({ id: foreignVersion, strategy_id: foreignStrategy } = await versionOf(B.id));
    const entry = await call(
      a,
      "POST",
      "/rest/v1/journal_entries",
      trade({
        user_id: A.id,
        strategy_id: ownStrategy,
        notes: label,
        entered_local: "2024-06-03 09:00",
        time_zone_kind: "utc",
        time_zone: "UTC",
      }),
    );
    expect(entry.status).toBe(201);
    ownEntry = (entry.body as { id: string }[])[0]!.id;
  });
  afterAll(async () => {
    await wipeA();
    await wipeImports();
  });

  test("precondition: B's version exists, A cannot read it, and the other id does not exist", async () => {
    const read = (token: string, id: string) =>
      call(token, "GET", `/rest/v1/strategy_versions?id=eq.${id}&select=id`);
    expect((await read(SERVICE, foreignVersion)).body).toHaveLength(1);
    expect((await read(SERVICE, NO_SUCH)).body).toHaveLength(0);
    expect(await read(a, foreignVersion)).toEqual(await read(a, NO_SUCH));
  });

  test("import preview", async () => {
    const foreign = importOf(label, ownStrategy, foreignVersion);
    const missing = structuredClone(foreign);
    missing.p_batch.strategy_version_id = NO_SUCH;
    const x = await call(a, "POST", RPC, { ...foreign, p_commit: false });
    const y = await call(a, "POST", RPC, { ...missing, p_commit: false });
    expect(x.status).toBe(200);
    expect(attributions(x)).toEqual(["version-not-found"]);
    expect(x).toEqual(y);
    // Control: the check is live; A's own (unconfirmed) version gets a different answer.
    const own = structuredClone(foreign);
    own.p_batch.strategy_version_id = ownVersion;
    const z = await call(a, "POST", RPC, { ...own, p_commit: false });
    expect(attributions(z)).not.toEqual(["version-not-found"]);
  });

  test("import commit", async () => {
    const commit = async (version: string) => {
      const answer = await call(a, "POST", RPC, {
        ...importOf(label, ownStrategy, version),
        p_commit: true,
      });
      await wipeImports();
      return answer;
    };
    const x = await commit(foreignVersion);
    const y = await commit(NO_SUCH);
    expect((x.body as Json)["status"]).toBe("committed");
    expect(attributions(x)).toEqual(["version-not-found"]);
    expect(comparable(x)).toEqual(comparable(y));
  });

  test("import naming another user's strategy", async () => {
    const send = (strategy: string, version: string) =>
      call(a, "POST", RPC, { ...importOf(label, strategy, version), p_commit: false });
    const x = await send(foreignStrategy, foreignVersion);
    expect(x.status).toBe(403);
    expect(x).toEqual(await send(NO_SUCH, NO_SUCH));
  });

  test("insert and update", async () => {
    const insert = (version: string) =>
      call(
        a,
        "POST",
        "/rest/v1/journal_entries",
        trade({
          user_id: A.id,
          strategy_id: ownStrategy,
          strategy_version_id: version,
          entered_local: "2024-06-03 09:00",
          time_zone_kind: "utc",
          time_zone: "UTC",
        }),
      );
    const update = (version: string) =>
      call(a, "PATCH", `/rest/v1/journal_entries?id=eq.${ownEntry}`, {
        strategy_version_id: version,
      });
    for (const send of [insert, update]) {
      const x = await send(foreignVersion);
      expect(x.status).toBeGreaterThanOrEqual(400);
      expect((x.body as Json)["hint"]).toBe("version-not-found");
      expect(x).toEqual(await send(NO_SUCH));
    }
  });

  test("the check function, also when A poses as B", async () => {
    const ask = (user: string, version: string) =>
      call(a, "POST", "/rest/v1/rpc/journal_attribution_problem", {
        p_user: user,
        p_version: version,
        p_strategy: foreignStrategy,
        p_entered_at: "2024-06-03T09:00:00Z",
      });
    const answers = await Promise.all([
      ask(A.id, foreignVersion),
      ask(A.id, NO_SUCH),
      ask(B.id, foreignVersion),
      ask(B.id, NO_SUCH),
    ]);
    for (const answer of answers) expect(answer).toEqual(answers[0]!);
    expect(answers[0]!.body).toBe("version-not-found");
  });

  test("B's import record and event history are invisible to A and to anonymous callers", async () => {
    const mine = await call(b, "POST", RPC, { ...importOf(label, null, null), p_commit: true });
    const { batch_id: batch, rows } = mine.body as { batch_id: string; rows: Json[] };
    const entry = rows[0]!["entry_id"] as string;
    const paths = [
      `/rest/v1/journal_import_batches?id=eq.${batch}&select=id`,
      `/rest/v1/journal_import_rows?batch_id=eq.${batch}&select=batch_id`,
      `/rest/v1/journal_entry_events?entry_id=eq.${entry}&select=id`,
    ];
    for (const path of paths) {
      expect((await call(b, "GET", path)).body).toHaveLength(1);
      expect((await call(a, "GET", path)).body).toEqual([]);
      expect((await call(ANON, "GET", path)).status).toBe(401);
    }
  });
});
