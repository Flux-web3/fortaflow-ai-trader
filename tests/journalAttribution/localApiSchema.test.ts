import { describe, expect, test } from "bun:test";
import { join } from "node:path";

/**
 * CI run 51197547541: after `stack.sh reset` the seed ran against a PostgREST schema cache
 * loaded part-way through the migrations. stack.sh now waits for the cache to match.
 */
const ROOT = join(import.meta.dir, "../..");
type Diff = { missingFromApi: string[]; unknownToDatabase: string[] };
const { schemaDifferences } = (await import(
  join(ROOT, "scripts/local-supabase/api-schema.mjs")
)) as { schemaDifferences: (columns: string[], openapi: unknown) => Diff };

const db = ["strategy_versions.id", "strategy_versions.lineage", "journal_entries.id"];
const api = (tables: Record<string, string[]>) => ({
  definitions: Object.fromEntries(
    Object.entries(tables).map(([t, cols]) => [
      t,
      { properties: Object.fromEntries(cols.map((c) => [c, {}])) },
    ]),
  ),
});

describe("schemaDifferences", () => {
  test("the CI failure: a column the cache does not know yet", () => {
    const stale = api({ strategy_versions: ["id"], journal_entries: ["id"] });
    expect(schemaDifferences(db, stale).missingFromApi).toEqual(["strategy_versions.lineage"]);
  });
  test("a rebuild at an earlier migration: the cache still knows a dropped column", () => {
    const stale = api({
      strategy_versions: ["id", "lineage"],
      journal_entries: ["id", "entered_at"],
    });
    expect(schemaDifferences(db, stale).unknownToDatabase).toEqual(["journal_entries.entered_at"]);
  });
  test("a matching cache has no differences; an empty answer is not a match", () => {
    const current = api({ strategy_versions: ["id", "lineage"], journal_entries: ["id"] });
    expect(schemaDifferences(db, current)).toEqual({ missingFromApi: [], unknownToDatabase: [] });
    expect(schemaDifferences(db, {}).missingFromApi).toHaveLength(3);
  });
});

test("stack.sh never seeds without waiting for the API schema first", async () => {
  const text = await Bun.file(join(ROOT, "scripts/local-supabase/stack.sh")).text();
  const seeds = text
    .split("\n")
    .filter((l) => l.includes("seed.mjs") && !l.trim().startsWith("#") && !l.includes("--check"));
  expect(seeds).toHaveLength(1);
  expect(text).toMatch(
    /api-schema\.mjs "\$\(db_container\)"\n\s*node scripts\/local-supabase\/seed\.mjs/,
  );
});
