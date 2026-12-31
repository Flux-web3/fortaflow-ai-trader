/**
 * The operator's own connection (scripts/ops/operator-db.ts) says the same as the API client, which
 * the tool and the function's adapter were written for, and connects to nothing it should not.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { SQL } from "bun";
import { connect, overDatabase } from "../../scripts/ops/operator-db.ts";
import { configured, SERVICE, URL_ } from "./edge-harness.ts";

const docker = (...args: string[]) => {
  const { stdout, stderr, exitCode } = Bun.spawnSync(["docker", ...args]);
  if (exitCode !== 0) throw new Error(stderr.toString());
  return stdout.toString().trim();
};
const portOf = (container: string) => /:(\d+)$/m.exec(docker("port", container, "5432/tcp"))![1]!;

(configured ? describe : describe.skip)("the operator's connection", () => {
  let api: SupabaseClient;
  let direct: SupabaseClient;
  let sql: SQL;
  let container = "";
  const digest = randomUUID().replaceAll("-", "").repeat(2);

  beforeAll(() => {
    container = docker("ps", "--format", "{{.Names}}")
      .split("\n")
      .find((name) => name.startsWith("supabase_db_"))!;
    api = createClient(URL_, SERVICE, { auth: { persistSession: false } });
    sql = connect(
      `postgresql://postgres:postgres@127.0.0.1:${portOf(container)}/postgres`,
      new URL(URL_),
    );
    direct = overDatabase(api, sql);
  });
  afterAll(async () => {
    await sql.unsafe("delete from public.account_deletion_receipts where subject_digest = $1", [
      digest,
    ]);
    await sql.close();
  });
  const both = async (ask: (db: SupabaseClient) => PromiseLike<unknown>) => {
    const pick = (answer: unknown) => {
      const { data, error, count } = answer as {
        data: unknown;
        error: { code?: string } | null;
        count: number | null;
      };
      return { data, failed: error !== null, count };
    };
    return [pick(await ask(direct)), pick(await ask(api))];
  };

  test("writes and reads the same rows as the API", async () => {
    const receipts = (db: SupabaseClient) => db.from("account_deletion_receipts");
    const made = await receipts(direct)
      .insert({ subject_digest: digest })
      .select("id, status")
      .single();
    expect(made).toMatchObject({ error: null, data: { status: "started" } });
    const id = String(made.data!.id);
    await receipts(api).insert({ subject_digest: digest, id: randomUUID() });
    const changed = await receipts(direct)
      .update({
        status: "blocked",
        reason_code: "record_failed",
        finished_at: new Date().toISOString(),
        blockers: [{ place: "a'b\"", problem: "$1" }],
      })
      .eq("id", id);
    expect(changed).toMatchObject({ error: null, data: null });

    for (const ask of [
      (db: SupabaseClient) => receipts(db).select("*").eq("id", id).single(),
      (db: SupabaseClient) => receipts(db).select("*").eq("subject_digest", digest).order("id"),
      (db: SupabaseClient) =>
        receipts(db)
          .select("id")
          .eq("subject_digest", digest)
          .order("id", { ascending: false })
          .limit(1),
      (db: SupabaseClient) =>
        receipts(db)
          .select("id", { count: "exact", head: true })
          .eq("subject_digest", digest)
          .neq("status", "started"),
      (db: SupabaseClient) =>
        receipts(db).select("id").eq("subject_digest", digest).not("reason_code", "is", null),
      (db: SupabaseClient) =>
        receipts(db)
          .select("deletion_no")
          .gt("deletion_no", 0)
          .lte("deletion_no", 5)
          .order("deletion_no"),
      (db: SupabaseClient) => receipts(db).select("id").eq("subject_digest", digest).single(), // two, not one
      (db: SupabaseClient) => receipts(db).select("id").eq("id", "' or true --"),
      (db: SupabaseClient) => receipts(db).insert({ subject_digest: "x" }),
      (db: SupabaseClient) => db.rpc("account_subject_digest", { p_user: id }),
      (db: SupabaseClient) => db.rpc("account_identifiers", { p_user: id }),
      (db: SupabaseClient) => db.rpc("deletion_history_check"),
      (db: SupabaseClient) => db.rpc("account_credentials_changed_at", { p_user: id }),
      (db: SupabaseClient) => db.rpc("account_subject_digest", { p_user: "no uuid" }),
    ]) {
      const [here, there] = await both(ask);
      expect([String(ask), here]).toEqual([String(ask), there]);
    }
  });

  test("answers no question it does not know", async () => {
    const table = direct.from("account_deletion_receipts");
    expect(() => table.select("id; drop table x")).toThrow("not a name");
    expect(() => table.select("id").not("id", "in", null)).toThrow("only: not is null");
    expect((await direct.rpc("no_such_function")).error).not.toBeNull();
    expect((await direct.rpc("account_subject_digest", { other: 1 })).error).not.toBeNull();
    expect((await direct.from('x" where true; --').select("id")).error).not.toBeNull();
  });

  test("only to the project's own database", () => {
    const hosted = new URL("https://abcdefghijklmnopqrst.supabase.co");
    const was = process.env["PGSSLROOTCERT"];
    try {
      delete process.env["PGSSLROOTCERT"];
      for (const [address, at, why] of [
        ["postgresql://postgres:x@db.other.supabase.co:5432/postgres", hosted, "is not of project"],
        [
          "postgresql://postgres.other:x@aws-0.pooler.supabase.com:5432/postgres",
          hosted,
          "is not of project",
        ],
        ["postgresql://postgres:x@127.0.0.1:5432/postgres", hosted, "is not of project"],
        [
          "postgresql://postgres:x@db.abcdefghijklmnopqrst.supabase.co:5432/postgres?sslmode=disable",
          hosted,
          "PGSSLROOTCERT",
        ],
        [
          "postgresql://postgres:x@db.abcdefghijklmnopqrst.supabase.co:5432/postgres",
          new URL(URL_),
          "not the local stack",
        ],
      ] as const)
        expect(() => connect(address, at)).toThrow(why);
    } finally {
      if (was !== undefined) process.env["PGSSLROOTCERT"] = was;
    }
  });

  test("hosted: over TLS, to a server that proves its name, or not at all", async () => {
    const dir = mkdtempSync(join(tmpdir(), "ff-tls-"));
    const name = `ff-tls-${randomUUID().slice(0, 8)}`;
    const image = docker("inspect", "--format", "{{.Config.Image}}", container);
    const openssl = (...args: string[]) => {
      const { exitCode, stderr } = Bun.spawnSync(["openssl", ...args], { cwd: dir });
      if (exitCode !== 0) throw new Error(stderr.toString());
    };
    const was = process.env["PGSSLROOTCERT"];
    try {
      const subject = ["-subj", "/CN=test", "-days", "2", "-nodes"];
      for (const ca of ["ca", "other"])
        openssl(
          ..."req -x509 -newkey rsa:2048 -keyout".split(" "),
          `${ca}.key`,
          "-out",
          `${ca}.pem`,
          ...subject,
        );
      for (const host of ["localhost", "elsewhere.test"]) {
        openssl(
          ..."req -newkey rsa:2048 -keyout".split(" "),
          `${host}.key`,
          "-out",
          `${host}.csr`,
          "-nodes",
          "-subj",
          `/CN=${host}`,
        );
        await Bun.write(join(dir, "ext"), `subjectAltName=DNS:${host}`);
        openssl(
          "x509",
          "-req",
          "-in",
          `${host}.csr`,
          "-CA",
          "ca.pem",
          "-CAkey",
          "ca.key",
          "-CAcreateserial",
          "-days",
          "2",
          "-extfile",
          "ext",
          "-out",
          `${host}.crt`,
        );
      }
      // A server of its own: the stack's one must stay as it is.
      docker(
        "run",
        "-d",
        "--name",
        name,
        "-p",
        "127.0.0.1::5432",
        "--entrypoint",
        "sleep",
        image,
        "600",
      );
      docker("cp", `${dir}/.`, `${name}:/tls`);
      const inside = (script: string) => docker("exec", name, "bash", "-c", script);
      inside(`mkdir -p /tmp/run && chown -R postgres /tls /tmp/run && chmod 600 /tls/*.key`);
      const asPostgres = (script: string) =>
        docker(
          "exec",
          "-u",
          "postgres",
          name,
          "bash",
          "-c",
          `export PATH=$PATH:$(dirname $(readlink -f $(command -v postgres))) ; ${script}`,
        );
      asPostgres(
        `printf secret > /tmp/run/pw && initdb -D /tmp/run/db -U 'postgres.abcdefghijklmnopqrst' --pwfile=/tmp/run/pw -A scram-sha-256 >/dev/null && echo "hostssl all all all scram-sha-256" >> /tmp/run/db/pg_hba.conf && echo "hostnossl all all all scram-sha-256" >> /tmp/run/db/pg_hba.conf`,
      );
      const serve = (more: string) =>
        asPostgres(
          `pg_ctl -D /tmp/run/db stop -m fast >/dev/null 2>&1; pg_ctl -D /tmp/run/db -w -l /tmp/run/log -o "-c listen_addresses='*' -c unix_socket_directories=/tmp/run ${more}" start >/dev/null`,
        );
      const port = portOf(name);
      const ask = async (authority: string) => {
        process.env["PGSSLROOTCERT"] = join(dir, authority);
        const db = connect(
          `postgresql://postgres.abcdefghijklmnopqrst:secret@localhost:${port}/postgres?sslmode=disable`,
          new URL("https://abcdefghijklmnopqrst.supabase.co"),
        );
        try {
          const rows = (await db.unsafe(
            "select ssl from pg_stat_ssl where pid = pg_backend_pid()",
          )) as { ssl: boolean }[];
          return rows[0]!.ssl ? "encrypted" : "open";
        } catch {
          return "refused";
        } finally {
          await db.close();
        }
      };
      const tls = (host: string) =>
        `-c ssl=on -c ssl_cert_file=/tls/${host}.crt -c ssl_key_file=/tls/${host}.key`;
      serve(tls("localhost"));
      expect(await ask("ca.pem")).toBe("encrypted");
      expect(await ask("other.pem")).toBe("refused");
      serve(tls("elsewhere.test"));
      expect(await ask("ca.pem")).toBe("refused");
      serve("-c ssl=off");
      expect(await ask("ca.pem")).toBe("refused");
    } finally {
      if (was === undefined) delete process.env["PGSSLROOTCERT"];
      else process.env["PGSSLROOTCERT"] = was;
      Bun.spawnSync(["docker", "rm", "-f", name]);
      rmSync(dir, { recursive: true });
    }
  }, 60_000);
});
