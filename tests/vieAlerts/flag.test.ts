/**
 * FFR-070: the volume-alerts UI is OFF unless a build explicitly sets
 * VITE_VIE_ALERTS_UI_ENABLED=true. Merging to main deploys the app to production through
 * Vercel; until migration 0026 is applied there, the UI must neither link to the alert
 * pages nor send a single query for alert tables.
 *
 * The test process itself has the variable unset, so the module-level values below are the
 * production default. Enablement is proved in a child process with the variable set, and
 * end to end by scripts/e2e/vie-alerts.mjs (flag on) and vie-alerts-disabled.mjs (flag off,
 * real auth against a database that HAS the tables, watching the network).
 */
import { describe, expect, mock, test } from "bun:test";
import { isNotFound } from "@tanstack/react-router";
import { join } from "node:path";

const supabaseCalls: string[] = [];
const ROOT = join(import.meta.dir, "..", "..");

/*
 * App modules are imported by computed path and typed by the small surface used here:
 * the tests' tsconfig has no "@/" alias and no src/env.d.ts, so a static import would
 * type-check app code under the wrong settings. `tsc --noEmit` checks it properly.
 */
type NavItem = { to: string; label: string };
interface FlagModule {
  parseVieAlertsUiFlag(raw: unknown): boolean;
  VIE_ALERTS_UI_ENABLED: boolean;
  VIE_ALERTS_DISABLED_MESSAGE: string;
  vieAlertsRouteGuard(enabled?: boolean): void;
  assertVieAlertsUiEnabled(enabled?: boolean): void;
}
interface NavModule {
  primaryNav: readonly NavItem[];
  workspaceNav: readonly NavItem[];
  mobileTabNav: readonly NavItem[];
  navFor(flags: { vieAlertsUi: boolean }): readonly NavItem[];
}
const load = async <T>(path: string): Promise<T> => (await import(join(ROOT, path))) as T;

const realClient = { ...(await load<Record<string, unknown>>("src/lib/supabase/client.ts")) };
mock.module("@/lib/supabase/client", () => ({
  ...realClient,
  getSupabase: () => {
    supabaseCalls.push("getSupabase");
    throw new Error("the alert service reached Supabase while the UI is off");
  },
  requireUserId: async () => {
    supabaseCalls.push("requireUserId");
    return "00000000-0000-0000-0000-000000000001";
  },
}));

const flag = await load<FlagModule>("src/lib/vieAlerts/flag.ts");
const nav = await load<NavModule>("src/components/layout/nav.ts");
const { vieAlertService } = await load<{
  vieAlertService: Record<string, (...args: unknown[]) => Promise<unknown>>;
}>("src/lib/services/vieAlertService.ts");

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
    expect(flag.parseVieAlertsUiFlag(raw)).toBe(false);
  });
  test.each(["true", " true ", "true\n"])("%p is enabled", (raw) => {
    expect(flag.parseVieAlertsUiFlag(raw)).toBe(true);
  });
});

describe("disabled by default (the build with the variable unset)", () => {
  test("the flag is off", () => {
    expect(process.env["VITE_VIE_ALERTS_UI_ENABLED"]).toBeUndefined();
    expect(flag.VIE_ALERTS_UI_ENABLED).toBe(false);
  });

  test("navigation does not expose volume alerts", () => {
    expect(nav.primaryNav.some((i) => i.to.startsWith("/vie-alerts"))).toBe(false);
    expect(nav.primaryNav.some((i) => i.label === "Volume alerts")).toBe(false);
    expect(nav.workspaceNav.some((i) => i.to.startsWith("/vie-alerts"))).toBe(false);
    expect(nav.mobileTabNav.some((i) => i.to.startsWith("/vie-alerts"))).toBe(false);
    // ...and nothing else in the navigation changed.
    const paths = (items: readonly NavItem[]) => items.map((i) => i.to);
    expect(paths(nav.navFor({ vieAlertsUi: true })).filter((to) => to !== "/vie-alerts")).toEqual(
      paths(nav.primaryNav),
    );
  });

  test("every alert route answers 'not found' before it renders", async () => {
    const routes = [
      "vie-alerts.index.tsx",
      "vie-alerts.log.tsx",
      "vie-alerts.setup.tsx",
      "vie-alerts.$alertId.tsx",
    ];
    const onDisk = (
      await Array.fromAsync(new Bun.Glob("vie-alerts*.tsx").scan(join(ROOT, "src/routes")))
    ).sort();
    expect(onDisk).toEqual([...routes].sort()); // a new alert route must be added here (and gated)
    for (const file of routes) {
      const { Route } = (await import(join(ROOT, "src/routes", file))) as {
        Route: { options: { beforeLoad?: () => unknown } };
      };
      expect(typeof Route.options.beforeLoad).toBe("function");
      let thrown: unknown = null;
      try {
        Route.options.beforeLoad!();
      } catch (e) {
        thrown = e;
      }
      expect(isNotFound(thrown)).toBe(true);
    }
  });

  test("the alert service refuses before any Supabase call", async () => {
    supabaseCalls.length = 0;
    const methods = Object.entries(vieAlertService) as Array<
      [string, (...a: unknown[]) => unknown]
    >;
    expect(methods.length).toBeGreaterThanOrEqual(14);
    for (const [name, fn] of methods) {
      let error: unknown = null;
      try {
        await fn("00000000-0000-4000-8000-000000000001", {}, true);
      } catch (e) {
        error = e;
      }
      expect([name, (error as Error | null)?.message]).toEqual([
        name,
        flag.VIE_ALERTS_DISABLED_MESSAGE,
      ]);
    }
    expect(supabaseCalls).toEqual([]);
  });

  test("no other part of the app reaches the alert service or pages", async () => {
    const offenders: string[] = [];
    for await (const file of new Bun.Glob("**/*.{ts,tsx}").scan(join(ROOT, "src"))) {
      if (
        file.startsWith("routes/vie-alerts.") ||
        file.startsWith("components/vieAlerts/") ||
        file.startsWith("lib/vieAlerts/") ||
        file === "lib/services/vieAlertService.ts" ||
        file === "routeTree.gen.ts" ||
        file === "components/layout/nav.ts"
      )
        continue;
      const text = await Bun.file(join(ROOT, "src", file)).text();
      if (/vieAlertService|["'`]\/vie-alerts/.test(text)) offenders.push(file);
    }
    expect(offenders).toEqual([]);
  });
});

describe("explicit enablement (a build with VITE_VIE_ALERTS_UI_ENABLED=true)", () => {
  test("exposes the nav entry and lets the routes load, unchanged", () => {
    const script = `
      const flag = await import("./src/lib/vieAlerts/flag.ts");
      const nav = await import("./src/components/layout/nav.ts");
      const { Route } = await import("./src/routes/vie-alerts.index.tsx");
      let guard = "passed";
      try { Route.options.beforeLoad(); } catch { guard = "threw"; }
      console.log(JSON.stringify({
        enabled: flag.VIE_ALERTS_UI_ENABLED,
        nav: nav.primaryNav.filter((i) => i.to === "/vie-alerts").map((i) => i.label),
        guard,
      }));`;
    const run = Bun.spawnSync({
      cmd: [process.execPath, "-e", script],
      cwd: ROOT,
      env: { ...process.env, VITE_VIE_ALERTS_UI_ENABLED: "true" },
    });
    const out = run.stdout.toString().trim().split("\n").pop() ?? "";
    expect(run.exitCode, run.stderr.toString()).toBe(0);
    expect(JSON.parse(out)).toEqual({ enabled: true, nav: ["Volume alerts"], guard: "passed" });
  });

  test("the guards pass when enabled and the service reaches the data layer", () => {
    expect(() => flag.vieAlertsRouteGuard(true)).not.toThrow();
    expect(() => flag.assertVieAlertsUiEnabled(true)).not.toThrow();
    expect(nav.navFor({ vieAlertsUi: true }).map((i) => i.to)).toContain("/vie-alerts");
  });
});
