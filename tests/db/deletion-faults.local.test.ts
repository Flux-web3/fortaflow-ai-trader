/**
 * Break every request of a real deletion, one at a time: once so that it never arrives, and once
 * so that it takes effect and the answer is lost. "Completed" may only be said when an independent
 * look finds nothing and two outside records say so; and running it again always finishes it.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { deleteAccount, type DeletionPorts } from "../../supabase/functions/account-data/core.ts";
import { httpStore, type RecordStore } from "../../supabase/functions/account-data/records.ts";
import { custodian } from "../../scripts/e2e/test-witness.ts";
import { ANON, configured, SERVICE, URL_ } from "./edge-harness.ts";

// By path: check:edge types the adapter against the real client; other configs have only a stub.
import type { Witness } from "../../supabase/functions/account-data/witness.ts";

const { deletionPorts } = (await import(
  join(import.meta.dir, "../../supabase/functions/account-data/adapter.ts")
)) as {
  deletionPorts: (
    db: SupabaseClient,
    remove: (id: string) => Promise<void>,
    stores: readonly RecordStore[],
    witness: Witness,
  ) => DeletionPorts;
};
const quiet = { auth: { persistSession: false, autoRefreshToken: false } };
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

(configured ? describe : describe.skip)("every request of a deletion can fail", () => {
  const kept = [new Map<string, string>(), new Map<string, string>()];
  // The witness can break like the stores, so it is one more of these.
  const by = custodian("this project");
  const servers = [...kept, new Map([by.seal()])].map((map) =>
    Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        const name = new URL(request.url).pathname.slice(1);
        if (request.method === "PUT") map.set(name, await request.text());
        return new Response(map.get(name), { status: map.has(name) ? 200 : 404 });
      },
    }),
  );
  let admin: SupabaseClient;
  beforeAll(() => {
    admin = createClient(URL_, SERVICE, quiet);
    // A history of its own. The first deletion would also copy the records that other files left to these
    // empty stores, and every one of those requests would be counted below as one to break.
    const names = Bun.spawnSync(["docker", "ps", "--format", "{{.Names}}"]).stdout.toString();
    const container = names.split("\n").find((name) => name.startsWith("supabase_db_"))!;
    const forget = "delete from public.account_deletion_receipts";
    const done = Bun.spawnSync([
      "docker",
      "exec",
      container,
      "psql",
      "-U",
      "postgres",
      "-v",
      "ON_ERROR_STOP=1",
      "-c",
      forget,
    ]);
    if (done.exitCode !== 0) throw new Error(done.stderr.toString());
  });
  afterAll(async () => {
    for (const server of servers) await server.stop(true);
  });

  async function person() {
    const login = { email: `fault-${randomUUID()}@fortaflow.example.test`, password: randomUUID() };
    const made = await admin.auth.admin.createUser({ ...login, email_confirm: true });
    if (made.error) throw made.error;
    const db = createClient(URL_, ANON, quiet);
    await db.auth.signInWithPassword(login);
    const id = made.data.user.id;
    const { error } = await db.storage
      .from("journal-images")
      .upload(`${id}/a.png`, PNG, { contentType: "image/png" });
    if (error) throw error;
    return { id, email: login.email };
  }
  const left = async (who: { id: string; email: string }) =>
    (await admin.rpc("account_data_audit", { p_user: who.id, p_identifiers: [who.email] })).data
      .held as Record<string, number>;

  /** A deletion whose `at`-th request breaks. Returns what it said, and how many it made. */
  async function attempt(id: string, at: number, how: "never sent" | "answer lost") {
    let n = 0;
    let broke = "";
    const send = (async (input: RequestInfo | URL, init?: RequestInit) => {
      n += 1;
      if (n !== at) return fetch(input, init);
      const url = new URL(input instanceof Request ? input.url : String(input));
      broke = `${init?.method ?? "GET"} ${url.pathname.replace(id, "<id>")}`;
      if (how === "answer lost") await (await fetch(input, init)).arrayBuffer();
      throw new Error("the connection broke");
    }) as typeof fetch;
    const db = createClient(URL_, SERVICE, { ...quiet, global: { fetch: send } });
    const [one, two, witness] = servers.map((s) =>
      httpStore(`http://127.0.0.1:${s.port}`, "t", send),
    );
    const seen = { store: witness!, key: by.key, project: "this project", maxAgeHours: 24 };
    const ports = deletionPorts(
      db,
      () => Promise.reject(new Error("no bridge")),
      [one!, two!],
      seen,
    );
    const said = await deleteAccount(ports, id, { proceedWithoutRemote: false }).catch(() => null);
    return { said, requests: n, broke };
  }

  test("nothing half done is ever called complete, and a second run finishes it", async () => {
    const whole = await person();
    const { said, requests } = await attempt(whole.id, 0, "never sent");
    expect(said).toMatchObject({ status: "completed" });
    expect(requests).toBeGreaterThan(25);

    const cases = Array.from({ length: requests }, (_, i) =>
      (["never sent", "answer lost"] as const).map((how) => [i + 1, how] as const),
    ).flat();
    const outcomes: string[] = [];
    const one = async ([at, how]: readonly [number, "never sent" | "answer lost"]) => {
      const who = await person();
      const { said, broke } = await attempt(who.id, at, how);
      expect([at, how, broke]).not.toEqual([at, how, ""]);
      const what = `request ${at} (${broke}) ${how}: ${said ? `${said.status} ${said.reason ?? ""}` : "an error"}`;
      outcomes.push(said?.status ?? "error");
      const remaining = await left(who);
      const login = (await admin.auth.admin.getUserById(who.id)).data.user !== null;
      if (said?.status === "completed") {
        expect([what, remaining]).toEqual([what, {}]);
        const name = `${said.receiptId}.completed.json`;
        expect([what, kept.map((map) => map.has(name))]).toEqual([what, [true, true]]);
      }
      // "Blocked" tells the person that they still have an account.
      if (said?.status === "blocked") expect([what, login]).toEqual([what, true]);
      // Once the login is gone, two places know that it was started.
      if (!login) {
        const digest = (await admin.rpc("account_subject_digest", { p_user: who.id })).data;
        for (const map of kept)
          expect([what, [...map.values()].some((t) => t.includes(String(digest)))]).toEqual([
            what,
            true,
          ]);
      }
      const again = await attempt(who.id, 0, "never sent");
      expect([what, again.said?.status]).toEqual([what, "completed"]);
      expect([what, await left(who)]).toEqual([what, {}]);
    };
    const queue = [...cases];
    await Promise.all(
      [0, 1, 2, 3].map(async () => {
        for (let next = queue.shift(); next; next = queue.shift()) await one(next);
      }),
    );
    // The breaks were real, and reached every kind of ending.
    for (const status of ["completed", "incomplete", "blocked", "error"])
      expect(outcomes).toContain(status);
  }, 120_000);
});
