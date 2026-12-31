#!/usr/bin/env node
/**
 * Waits until the LOCAL PostgREST serves the schema the database actually has.
 *
 * After `supabase db reset`, PostgREST can keep a schema cache it loaded part-way through
 * the migrations. A write naming a newer column then fails with PGRST204 although the
 * column exists (CI run 51197547541: the seed failed on 0023's `lineage` after every
 * migration had been applied). Nothing about the database is wrong, so the fix is to ask
 * for a reload and PROVE it happened, by comparing every public table column, instead of
 * sleeping or retrying the seed.
 *
 *   node scripts/local-supabase/api-schema.mjs <db container>
 */
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

/** "table.column" names present on one side only. Both empty: the cache is current. */
export function schemaDifferences(databaseColumns, openapi) {
  const api = new Set();
  for (const [table, definition] of Object.entries(openapi?.definitions ?? {})) {
    for (const column of Object.keys(definition?.properties ?? {})) api.add(`${table}.${column}`);
  }
  const database = new Set(databaseColumns);
  return {
    missingFromApi: [...database].filter((c) => !api.has(c)).sort(),
    unknownToDatabase: [...api].filter((c) => !database.has(c)).sort(),
  };
}

const COLUMNS_SQL = `select c.relname || '.' || a.attname
  from pg_class c join pg_attribute a on a.attrelid = c.oid
  where c.relnamespace = 'public'::regnamespace and c.relkind in ('r','v','m','p','f')
    and a.attnum > 0 and not a.attisdropped`;

async function main(container) {
  const { localSupabaseEnv } = await import("./env.mjs");
  const env = localSupabaseEnv();
  const psql = (sql) =>
    execFileSync("docker", ["exec", container, "psql", "-U", "postgres", "-tAc", sql], {
      encoding: "utf8",
    });
  const columns = psql(COLUMNS_SQL).split("\n").filter(Boolean);
  if (columns.length === 0) throw new Error("the local database has no public tables");

  const deadline = Date.now() + 60_000;
  let last = "no answer from the API";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${env.url}/rest/v1/`, {
        headers: { apikey: env.serviceKey, authorization: `Bearer ${env.serviceKey}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (res.ok) {
        const diff = schemaDifferences(columns, await res.json());
        if (diff.missingFromApi.length === 0 && diff.unknownToDatabase.length === 0) {
          console.log(`api schema ok: ${columns.length} columns match the database`);
          return;
        }
        last = JSON.stringify(diff).slice(0, 400);
      } else {
        last = `HTTP ${res.status}`;
      }
    } catch (error) {
      last = String(error);
    }
    psql("notify pgrst, 'reload schema'");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  throw new Error(`PostgREST's schema never matched the database: ${last}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (!process.argv[2]) throw new Error("usage: api-schema.mjs <db container>");
  await main(process.argv[2]);
}
