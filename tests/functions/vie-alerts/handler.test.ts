/**
 * vie-alerts handler: scheduler authentication, fail-closed configuration, synthetic
 * gating and failure isolation. The store here is an in-memory FAKE (labelled); the real
 * store is exercised against Postgres in tests/db/vie-alerts.local.test.ts.
 */
import { describe, expect, test } from "bun:test";
import {
  readConfig,
  SECRET_HEADER,
  verifySecret,
} from "../../../supabase/functions/vie-alerts/core/config.ts";
import type { AlertStore } from "../../../supabase/functions/vie-alerts/core/run.ts";
import { runEvaluation } from "../../../supabase/functions/vie-alerts/core/run.ts";
import { handle } from "../../../supabase/functions/vie-alerts/handler.ts";
import { market, NOW, RULE, TEST_POLICY } from "./fixtures.ts";

const GOOD: Record<string, string> = {
  VIE_ALERTS_ENABLED: "true",
  VIE_ALERTS_ENVIRONMENT: "local",
  VIE_ALERTS_MIN_SAMPLES: "100",
  VIE_ALERTS_SLOT_POLICY: "all_windows",
  VIE_ALERTS_MAX_LAG_SECONDS: "120",
  VIE_ALERTS_ALERT_ENTITLEMENTS: "",
  VIE_ALERTS_RUN_SECRET: "test-secret-not-real",
};
const envOf = (over: Record<string, string | undefined> = {}) => {
  const e = { ...GOOD, ...over };
  return (n: string) => e[n];
};

/** FAKE store: no rules, records calls. */
function fakeStore(overrides: Partial<AlertStore> = {}): AlertStore & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    startRun: async () => (calls.push("startRun"), "run-1"),
    finishRun: async (_id, status) => void calls.push(`finishRun:${status}`),
    acquireLease: async () => true,
    renewLease: async () => true,
    releaseLease: async () => undefined,
    expireDue: async () => 0,
    enabledRules: async () => [],
    observations: async () => [],
    priorState: async () => ({ open: null, lastClosedAtMs: null }),
    priorEpisodes: async () => [],
    apply: async () => ({ status: "applied" }),
    claimDeliveries: async () => [],
    finishDelivery: async () => "ok",
    ...overrides,
  };
}

const req = (body: unknown, secret: string | null = "test-secret-not-real", method = "POST") =>
  new Request("http://local/vie-alerts", {
    method,
    headers: secret === null ? {} : { [SECRET_HEADER]: secret },
    body: method === "POST" ? JSON.stringify(body) : undefined,
  });

const deps = (env = envOf(), store = fakeStore()) => ({
  env,
  store: () => store,
  purge: async () => 0,
  now: () => NOW,
});

describe("scheduler authentication", () => {
  test("missing, wrong and unset secrets all get the same 401, before anything else runs", async () => {
    const store = fakeStore();
    for (const r of [
      await handle(req({ action: "tick" }, null), deps(envOf(), store)),
      await handle(req({ action: "tick" }, "wrong"), deps(envOf(), store)),
      await handle(
        req({ action: "tick" }),
        deps(envOf({ VIE_ALERTS_RUN_SECRET: undefined }), store),
      ),
    ]) {
      expect(r.status).toBe(401);
      expect(await r.json()).toEqual({ error: "unauthorized" });
    }
    expect(store.calls).toEqual([]);
  });

  test("constant-time verification over digests", async () => {
    expect(await verifySecret("abc", "abc")).toBe(true);
    expect(await verifySecret(" abc ", "abc")).toBe(true);
    expect(await verifySecret("abd", "abc")).toBe(false);
    expect(await verifySecret("abc", "")).toBe(false);
    expect(await verifySecret("", "")).toBe(false);
  });

  test("GET and unknown actions are refused", async () => {
    expect((await handle(req(null, "test-secret-not-real", "GET"), deps())).status).toBe(405);
    const bad = await handle(req({ action: "place_order" }), deps());
    expect(bad.status).toBe(400);
  });
});

describe("fail-closed configuration: no unapproved value is defaulted", () => {
  test("disabled unless VIE_ALERTS_ENABLED is exactly true", async () => {
    const r = await handle(req({ action: "tick" }), deps(envOf({ VIE_ALERTS_ENABLED: "1" })));
    expect(r.status).toBe(503);
    expect((await r.json()).error).toBe("disabled");
  });

  test("each missing policy value is named; no value is echoed", async () => {
    const r = await handle(
      req({ action: "evaluate" }),
      deps(
        envOf({
          VIE_ALERTS_MIN_SAMPLES: undefined,
          VIE_ALERTS_SLOT_POLICY: "",
          VIE_ALERTS_MAX_LAG_SECONDS: "0",
        }),
      ),
    );
    expect(r.status).toBe(503);
    const body = await r.json();
    expect(body.error).toBe("not_configured");
    expect(body.problems.join(" ")).toContain("VIE_ALERTS_MIN_SAMPLES");
    expect(body.problems.join(" ")).toContain("VIE_ALERTS_SLOT_POLICY");
    expect(body.problems.join(" ")).toContain("VIE_ALERTS_MAX_LAG_SECONDS");
    expect(JSON.stringify(body)).not.toContain("test-secret-not-real");
  });

  test("synthetic data can alert only in a local environment, whatever the flag says", () => {
    const local = readConfig(envOf({ VIE_ALERTS_ALLOW_SYNTHETIC: "true" }));
    const staging = readConfig(
      envOf({ VIE_ALERTS_ALLOW_SYNTHETIC: "true", VIE_ALERTS_ENVIRONMENT: "staging" }),
    );
    const prod = readConfig(
      envOf({ VIE_ALERTS_ALLOW_SYNTHETIC: "true", VIE_ALERTS_ENVIRONMENT: "production" }),
    );
    expect(local.ok && local.policy.allowSynthetic).toBe(true);
    expect(staging.ok && staging.policy.allowSynthetic).toBe(false);
    expect(prod.ok && prod.policy.allowSynthetic).toBe(false);
  });

  test("entitlements are only what is configured; malformed ids refused", () => {
    const c = readConfig(envOf({ VIE_ALERTS_ALERT_ENTITLEMENTS: " ent-a , ent-b " }));
    expect(c.ok && c.policy.alertEntitlements).toEqual(["ent-a", "ent-b"]);
    expect(readConfig(envOf({ VIE_ALERTS_ALERT_ENTITLEMENTS: "bad id;" })).ok).toBe(false);
  });
});

describe("a configured tick", () => {
  test("evaluates and delivers, and logs the run", async () => {
    const store = fakeStore();
    const r = await handle(req({ action: "tick" }), deps(envOf(), store));
    expect(r.status).toBe(200);
    const body = await r.json();
    expect(body.evaluation.status).toBe("succeeded");
    expect(body.delivery.stats).toEqual({ claimed: 0 });
    expect(store.calls).toEqual(["startRun", "finishRun:succeeded"]);
  });

  test("one failing rule x market is isolated: the run is partial and the rest continue", async () => {
    let applied = 0;
    const store = fakeStore({
      enabledRules: async () => [
        { rule: { ...RULE, id: "r-bad" }, markets: [market(["binance"])] },
        { rule: { ...RULE, id: "r-good" }, markets: [market(["okx"])] },
      ],
      priorState: async (ruleId) => {
        if (ruleId === "r-bad") throw new Error("simulated read failure");
        return { open: null, lastClosedAtMs: null };
      },
      apply: async () => (applied++, { status: "applied" }),
    });
    const report = await runEvaluation(store, { nowMs: NOW, policy: TEST_POLICY });
    expect(report.status).toBe("partial");
    expect(report.errors).toEqual(["rule r-bad market spot:BTC/USDT: simulated read failure"]);
    expect(applied).toBe(1);
    expect(store.calls.at(-1)).toBe("finishRun:partial");
  });

  test("a store outage fails the run and is still logged", async () => {
    const store = fakeStore({
      enabledRules: async () => {
        throw new Error("db down");
      },
    });
    const r = await handle(req({ action: "evaluate" }), deps(envOf(), store));
    expect(r.status).toBe(500);
    expect(store.calls.at(-1)).toBe("finishRun:failed");
  });
});
