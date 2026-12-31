/**
 * SPR-08: the journal attribution UI is OFF unless a build explicitly sets
 * VITE_JOURNAL_ATTRIBUTION_UI_ENABLED=true. Merging to main deploys to production, where
 * migration 0027 is not applied; with the flag off the app must behave exactly as before
 * and never name a 0027 table, column or function in a request.
 *
 * The test process has the variable unset, so the module-level values are the production
 * default. Enablement is proved in a child process with the variable set; end to end by
 * scripts/e2e/journal-attribution.mjs (flag on, DB with 0027) and
 * journal-attribution-disabled.mjs (flag off, DB WITHOUT 0027, watching the network).
 */
import { describe, expect, mock, test } from "bun:test";
import { isNotFound } from "@tanstack/react-router";
import { join } from "node:path";

const supabaseCalls: string[] = [];
const ROOT = join(import.meta.dir, "..", "..");

/* App modules by computed path: the tests' tsconfig has no "@/" alias (see vieAlerts). */
interface FlagModule {
  parseJournalAttributionUiFlag(raw: unknown): boolean;
  JOURNAL_ATTRIBUTION_UI_ENABLED: boolean;
  JOURNAL_ATTRIBUTION_DISABLED_MESSAGE: string;
  journalAttributionRouteGuard(enabled?: boolean): void;
  assertJournalAttributionUiEnabled(enabled?: boolean): void;
}
const load = async <T>(path: string): Promise<T> => (await import(join(ROOT, path))) as T;

const realClient = { ...(await load<Record<string, unknown>>("src/lib/supabase/client.ts")) };
mock.module("@/lib/supabase/client", () => ({
  ...realClient,
  getSupabase: () => {
    supabaseCalls.push("getSupabase");
    throw new Error("the attribution service reached Supabase while the UI is off");
  },
  requireUserId: async () => {
    supabaseCalls.push("requireUserId");
    return "00000000-0000-0000-0000-000000000001";
  },
}));

const flag = await load<FlagModule>("src/lib/journalAttribution/flag.ts");
const { journalAttributionService } = await load<{
  journalAttributionService: Record<string, (...args: unknown[]) => Promise<unknown>>;
}>("src/lib/services/journalAttributionService.ts");

/** Every name migration 0027 adds that a request could carry. */
const NAMES_0027 = [
  "strategy_version_id",
  "entered_local",
  "exited_local",
  "time_zone_kind",
  "time_zone",
  "entered_at",
  "exited_at",
  "entered_offset_seconds",
  "exited_offset_seconds",
  "actual_risk_pct",
  "stop_price",
  "import_batch_id",
  "import_row_fingerprint",
  "journal_import_batches",
  "journal_import_rows",
  "journal_entry_events",
  "import_journal_batch",
  "journal_resolve_local_time",
  "journal_attribution_problem",
];

describe("parsing: only an explicit 'true' enables the UI", () => {
  test.each([
    undefined,
    null,
    "",
    " ",
    "false",
    "0",
    "1",
    "yes",
    "on",
    "TRUE",
    "True",
    "true!",
    1,
    true,
  ])("%p is disabled", (raw) => {
    expect(flag.parseJournalAttributionUiFlag(raw)).toBe(false);
  });
  test.each(["true", " true ", "true\n"])("%p is enabled", (raw) => {
    expect(flag.parseJournalAttributionUiFlag(raw)).toBe(true);
  });
});

describe("disabled by default (the build with the variable unset)", () => {
  test("the flag is off", () => {
    expect(process.env["VITE_JOURNAL_ATTRIBUTION_UI_ENABLED"]).toBeUndefined();
    expect(flag.JOURNAL_ATTRIBUTION_UI_ENABLED).toBe(false);
  });

  test("the route guard answers 'not found' and the assertion refuses", () => {
    let thrown: unknown = null;
    try {
      flag.journalAttributionRouteGuard();
    } catch (e) {
      thrown = e;
    }
    expect(isNotFound(thrown)).toBe(true);
    expect(() => flag.assertJournalAttributionUiEnabled()).toThrow(
      flag.JOURNAL_ATTRIBUTION_DISABLED_MESSAGE,
    );
  });

  test("the attribution service refuses before any Supabase call", async () => {
    supabaseCalls.length = 0;
    const methods = Object.entries(journalAttributionService);
    // Every method: a new one must be added here (and is gated by construction).
    expect(methods.map(([name]) => name).sort()).toEqual([
      "attributedTrades",
      "attributionIndex",
      "attributionOf",
      "commitImport",
      "correct",
      "createManual",
      "events",
      "previewImport",
      "recentBatches",
      "setAttribution",
    ]);
    for (const [name, fn] of methods) {
      let error: unknown = null;
      try {
        await fn("00000000-0000-4000-8000-000000000001", {}, []);
      } catch (e) {
        error = e;
      }
      expect([name, (error as Error | null)?.message]).toEqual([
        name,
        flag.JOURNAL_ATTRIBUTION_DISABLED_MESSAGE,
      ]);
    }
    expect(supabaseCalls).toEqual([]);
  });

  test("the import page is the legacy importer", async () => {
    const { Route } = (await import(join(ROOT, "src/routes/journal.import.tsx"))) as {
      Route: { options: { component: { name: string } } };
    };
    expect(Route.options.component.name).toBe("ImportTrades");
  });

  test("the legacy journal reads and writes name no 0027 column", async () => {
    const rows = await load<{
      JOURNAL_ENTRY_COLUMNS: string;
      toJournalEntryInsert: (...a: unknown[]) => object;
    }>("src/lib/supabase/rows.ts");
    const columns = rows.JOURNAL_ENTRY_COLUMNS.split(/[\s,()]+/).filter(Boolean);
    expect(columns.filter((c) => NAMES_0027.includes(c))).toEqual([]);
  });

  test("only the attribution service names a 0027 table, column or function", async () => {
    const allowed = new Set([
      "lib/services/journalAttributionService.ts",
      // pure libraries: name them in comments and in the RPC payload they build
      "lib/journalAttribution/csvBatch.ts",
      "lib/journalAttribution/localTime.ts",
      "lib/journalAttribution/fingerprint.ts",
      "lib/journalAttribution/attribution.ts",
      "lib/journalAttribution/plannedVsActual.ts",
      "lib/journalAttribution/flag.ts",
      "components/journal/attribution/AttributedImport.tsx",
      // other tables that happen to share a column name (backtest trades, broker orders)
      "lib/supabase/rows.ts",
      "lib/supabase/providerRows.ts",
      "routeTree.gen.ts",
      // SPR-09 account export: reads every table a person has, skips the ones a database
      // lacks, and is reachable only behind its own switch (next test).
      "lib/account/exportRegistry.ts",
      "lib/account/exportSource.ts",
    ]);
    const tables = [
      "journal_import_batches",
      "journal_import_rows",
      "journal_entry_events",
      "import_journal_batch",
    ];
    const offenders: string[] = [];
    for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan(join(ROOT, "src"))) {
      if (allowed.has(file)) continue;
      const text = await Bun.file(join(ROOT, "src", file)).text();
      if (tables.some((t) => text.includes(t))) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });

  test("the account export is reachable only through the service that checks its own switch", async () => {
    const importers: string[] = [];
    for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan(join(ROOT, "src"))) {
      const text = await Bun.file(join(ROOT, "src", file)).text();
      if (/from "[^"]*(account\/)?(exportSource|exportRegistry)"/.test(text)) importers.push(file);
    }
    expect(importers.sort()).toEqual([
      "lib/account/buildExport.ts",
      "lib/account/exportSource.ts",
      "lib/services/accountDataService.ts",
    ]);
    const service = await Bun.file(join(ROOT, "src/lib/services/accountDataService.ts")).text();
    expect(service).toMatch(/async exportAll\(\)[^{]*\{[^}]*\}> \{\s*assertEnabled\(\);/);
  });

  test("every file that uses the attribution service or components is gated by the flag", async () => {
    const offenders: string[] = [];
    for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan(join(ROOT, "src"))) {
      if (
        file.startsWith("components/journal/attribution/") ||
        file.startsWith("lib/journalAttribution/")
      )
        continue;
      if (file === "lib/services/journalAttributionService.ts" || file === "routeTree.gen.ts")
        continue;
      const text = await Bun.file(join(ROOT, "src", file)).text();
      const uses = /journalAttributionService|components\/journal\/attribution\//.test(text);
      if (uses && !text.includes("JOURNAL_ATTRIBUTION_UI_ENABLED")) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});

describe("explicit enablement (a build with VITE_JOURNAL_ATTRIBUTION_UI_ENABLED=true)", () => {
  test("the flag reads true and the import page is the attributed importer", () => {
    const script = `
      const flag = await import("./src/lib/journalAttribution/flag.ts");
      const { Route } = await import("./src/routes/journal.import.tsx");
      let guard = "passed";
      try { flag.journalAttributionRouteGuard(); } catch { guard = "threw"; }
      console.log(JSON.stringify({
        enabled: flag.JOURNAL_ATTRIBUTION_UI_ENABLED,
        importer: Route.options.component.name,
        guard,
      }));`;
    const run = Bun.spawnSync({
      cmd: [process.execPath, "-e", script],
      cwd: ROOT,
      env: { ...process.env, VITE_JOURNAL_ATTRIBUTION_UI_ENABLED: "true" },
    });
    const out = run.stdout.toString().trim().split("\n").pop() ?? "";
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect(JSON.parse(out)).toEqual({
      enabled: true,
      importer: "AttributedImport",
      guard: "passed",
    });
  });

  test("the guards pass when enabled", () => {
    expect(() => flag.journalAttributionRouteGuard(true)).not.toThrow();
    expect(() => flag.assertJournalAttributionUiEnabled(true)).not.toThrow();
  });
});
