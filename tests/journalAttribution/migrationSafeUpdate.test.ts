/**
 * SPR-08: every UPDATE and DELETE in migration 0027 has a WHERE clause.
 *
 * Supabase's PostgREST connections preload pg-safeupdate (session_preload_libraries on the
 * authenticator role), which refuses an UPDATE or DELETE without one, even on a temporary
 * table inside a SECURITY DEFINER function. The SQL suites run through psql, where the
 * library is not loaded, so they cannot see this; the flag-on E2E found it, and this test
 * keeps it from coming back.
 */
import { expect, test } from "bun:test";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..", "..");

test("no UPDATE or DELETE statement in 0027 lacks a WHERE clause", async () => {
  const sql = await Bun.file(join(ROOT, "supabase/migrations/0027_journal_attribution.sql")).text();
  const code = sql.replace(/--[^\n]*/g, "");
  const offenders: string[] = [];
  // Statements that start with UPDATE/DELETE (not trigger clauses like "before update on").
  for (const m of code.matchAll(
    /(?:^|;|\bthen\b|\bloop\b|\bbegin\b)\s*(update|delete\s+from)\s+[^;]*;/gis,
  )) {
    const statement = m[0].replace(/^[;\s]*(then|loop|begin)?/i, "").trim();
    if (!/\bwhere\b/i.test(statement)) offenders.push(statement.replace(/\s+/g, " ").slice(0, 120));
  }
  expect(offenders).toEqual([]);
});
