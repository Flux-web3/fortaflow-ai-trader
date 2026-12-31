/**
 * The operator's own connection to the database, for the time it is closed after a restore.
 *
 * A closed database gives nothing to the API, not even with the service key (restore-close.sql), so
 * account-deletion.ts cannot go that way. This answers the few kinds of query that it and the
 * `account-data` adapter use in the same words and shapes as the API client, over SUPABASE_DB_URL.
 * Anything else is an error, never a different query.
 */
import { readFileSync } from "node:fs";
import type { SupabaseClient } from "@supabase/supabase-js";
import { SQL } from "bun";

const NAME = /^[a-z_][a-z0-9_]*$/;
const name = (text: string) => {
  if (!NAME.test(text)) throw new Error(`not a name: ${text}`);
  return `"${text}"`;
};

/**
 * SUPABASE_DB_URL, checked: the same project as the API, and over TLS to a server whose certificate
 * was signed by the authority in PGSSLROOTCERT. Only the local stack may do without.
 */
export function connect(address: string, api: URL): SQL {
  const at = new URL(address);
  const local = api.hostname === "127.0.0.1";
  const max = { max: 1, idleTimeout: 0, connectionTimeout: 15 };
  if (local) {
    if (at.hostname !== "127.0.0.1") throw new Error("SUPABASE_DB_URL is not the local stack");
    return new SQL({ url: address, tls: false, ...max });
  }
  const project = api.hostname.split(".")[0]!;
  const user = decodeURIComponent(at.username);
  if (at.hostname !== `db.${project}.supabase.co` && user.split(".")[1] !== project) {
    throw new Error(`SUPABASE_DB_URL is not of project ${project}`);
  }
  const authority = process.env["PGSSLROOTCERT"];
  if (!authority) throw new Error("PGSSLROOTCERT must name the project's certificate authority");
  const ca = readFileSync(authority, "utf8");
  // The options here, never what the address says about them.
  at.search = "";
  return new SQL({
    url: at.href,
    tls: { ca, rejectUnauthorized: true, serverName: at.hostname },
    ...max,
  });
}

type Row = Record<string, unknown>;
interface Answer {
  data: unknown;
  error: { message: string; code?: string } | null;
  count: number | null;
}

class Query implements PromiseLike<Answer> {
  #where: string[] = [];
  #values: unknown[] = [];
  #order = "";
  #limit = "";
  #columns = "*";
  #count = false;
  #head = false;
  #single = false;
  #returns: boolean;

  constructor(
    private readonly sql: SQL,
    private readonly table: string,
    private readonly write: { kind: "insert" | "update"; row: Row } | null = null,
  ) {
    this.#returns = write === null;
  }

  select(columns = "*", options: { count?: "exact"; head?: boolean } = {}) {
    this.#columns =
      columns === "*"
        ? "*"
        : columns
            .split(",")
            .map((c) => name(c.trim()))
            .join();
    this.#count = options.count === "exact";
    this.#head = options.head === true;
    this.#returns = true;
    return this;
  }
  insert = (row: Row) => new Query(this.sql, this.table, { kind: "insert", row });
  update = (row: Row) => new Query(this.sql, this.table, { kind: "update", row });

  #compare(column: string, operator: string, value: unknown) {
    this.#values.push(String(value));
    // As the API does it: the text becomes whatever the column is.
    this.#where.push(`${name(column)} ${operator} $${this.#values.length}`);
    return this;
  }
  eq = (column: string, value: unknown) => this.#compare(column, "=", value);
  neq = (column: string, value: unknown) => this.#compare(column, "<>", value);
  gt = (column: string, value: unknown) => this.#compare(column, ">", value);
  lte = (column: string, value: unknown) => this.#compare(column, "<=", value);
  not(column: string, operator: string, value: unknown) {
    if (operator !== "is" || value !== null) throw new Error("only: not is null");
    this.#where.push(`${name(column)} is not null`);
    return this;
  }
  order(column: string, { ascending = true } = {}) {
    this.#order = ` order by ${name(column)} ${ascending ? "asc" : "desc"} nulls last`;
    return this;
  }
  limit(most: number) {
    this.#limit = ` limit ${Math.trunc(most)}`;
    return this;
  }
  single() {
    this.#single = true;
    return this;
  }

  async #run(): Promise<Answer> {
    const table = `public.${name(this.table)}`;
    const where = this.#where.length > 0 ? ` where ${this.#where.join(" and ")}` : "";
    const values = [...this.#values];
    const all = async (text: string) => (await this.sql.unsafe(text, values)) as Row[];
    let text = `select ${this.#columns} from ${table}${where}${this.#order}${this.#limit}`;
    if (this.write) {
      values.push(JSON.stringify(this.write.row));
      const given = `jsonb_populate_record(null::${table}, $${values.length}::text::jsonb) g`;
      const columns = Object.keys(this.write.row).map(name);
      text =
        this.write.kind === "insert"
          ? `insert into ${table} (${columns.join()}) select ${columns.map((c) => `g.${c}`).join()} from ${given}`
          : `update ${table} set ${columns.map((c) => `${c} = (select g.${c} from ${given})`).join()}${where}`;
      text += ` returning ${this.#columns}`;
    }
    const wrapped = this.#count
      ? `select count(*)::int as n from (${text}) q`
      : `with q as (${text}) select to_jsonb(q)::text as row from q${this.write ? "" : this.#order}`;
    const rows = await all(wrapped);
    if (this.#count) {
      if (!this.#head) throw new Error("only: a count without rows");
      return { data: null, error: null, count: Number(rows[0]!["n"]) };
    }
    const data = rows.map((r) => JSON.parse(String(r["row"])) as Row);
    if (this.#single && data.length !== 1) {
      return { data: null, error: { message: `${data.length} rows, not one` }, count: null };
    }
    return {
      data: this.#returns ? (this.#single ? data[0]! : data) : null,
      error: null,
      count: null,
    };
  }
  then<A, B>(
    done?: ((answer: Answer) => A | PromiseLike<A>) | null,
    failed?: ((reason: unknown) => B | PromiseLike<B>) | null,
  ): Promise<A | B> {
    return this.#run().catch(refusal).then(done, failed);
  }
}

function refusal(error: unknown): Answer {
  const { message, errno } = error as Error & { errno?: string };
  return { data: null, error: { message, ...(errno ? { code: errno } : {}) }, count: null };
}

async function rpc(sql: SQL, fn: string, args: Row): Promise<Answer> {
  const types = (await sql.unsafe(
    `select a.name, format_type(a.type, null) as type, p.proretset as many, p.prorettype = 'void'::regtype as nothing
       from pg_proc p left join lateral unnest(p.proargnames[1:p.pronargs], p.proargtypes::oid[]) a (name, type) on true
      where p.pronamespace = 'public'::regnamespace and p.proname = $1`,
    [fn],
  )) as { name: string | null; type: string; many: boolean; nothing: boolean }[];
  if (types.length === 0) throw new Error(`there is no function ${fn}`);
  if (types[0]!.many) throw new Error(`${fn} returns rows, which is not needed here`);
  const known = new Map(types.map((t) => [t.name, t.type]));
  const given = Object.keys(args);
  for (const arg of given) if (!known.has(arg)) throw new Error(`${fn} has no ${arg}`);
  const call = `public.${name(fn)}(${given.map((a) => `${name(a)} => a.${name(a)}`).join()})`;
  const from = given.length
    ? ` from jsonb_to_record($1::text::jsonb) as a (${given.map((a) => `${name(a)} ${known.get(a)}`).join()})`
    : "";
  const rows = (await sql.unsafe(
    types[0]!.nothing
      ? `select ${call}::text as answer${from}`
      : `select to_jsonb(${call})::text as answer${from}`,
    given.length ? [JSON.stringify(args)] : [],
  )) as { answer: string | null }[];
  const answer = rows[0]?.answer;
  const data = types[0]!.nothing || answer == null ? null : (JSON.parse(answer) as unknown);
  return { data, error: null, count: null };
}

/** The API client, with everything that would go to `public` going over the connection instead. */
export function overDatabase(client: SupabaseClient, sql: SQL): SupabaseClient {
  const direct = {
    from: (table: string) => new Query(sql, table),
    rpc: (fn: string, args: Row = {}) => rpc(sql, fn, args).catch(refusal),
    // Auth and Storage have connections of their own, and removing still works there.
    auth: client.auth,
    storage: client.storage,
  };
  return direct as unknown as SupabaseClient;
}
