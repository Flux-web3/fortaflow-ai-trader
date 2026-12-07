/**
 * FFB-134 — the gateway manager's configuration fails closed and never echoes a secret.
 */
import { describe, expect, test } from "bun:test";

import { configFromEnv } from "../../gateway/src/managerMain";

const SERVICE = "svc-role-SECRET-value-123";
const JWK = JSON.stringify({ kty: "EC", crv: "P-256", x: "x", y: "y", d: "PRIVATE-d" });
const base = {
  MT_GATEWAY_SUPABASE_URL: "https://example.supabase.co/",
  MT_GATEWAY_SERVICE_ROLE_KEY: SERVICE,
  MT_GATEWAY_OPEN_JWK: JWK,
  MT_GATEWAY_INGEST_URL: "https://example.supabase.co/functions/v1/connector",
  MT_GATEWAY_TEMPLATE_DIR: "/opt/mt5-template",
  MT_GATEWAY_DATA_ROOT: "/var/lib/fortaflow-gateway",
};

const err = (env: Record<string, string | undefined>) => {
  try {
    configFromEnv(env);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("expected configFromEnv to throw");
};

describe("gateway manager configuration", () => {
  test("a complete production configuration defaults to the Wine runtime and freemium limits", () => {
    const c = configFromEnv(base);
    expect(c.runtime).toBe("wine-mt5");
    expect(c.supabaseUrl).toBe("https://example.supabase.co");
    expect(c.limits.maxTerminals).toBe(2);
    expect(c.requestedHistoryDays).toBe(90);
  });

  test("every required setting is required, and errors never contain a secret", () => {
    for (const k of Object.keys(base)) {
      const m = err({ ...base, [k]: undefined });
      expect(m).toContain(k);
      expect(m).not.toContain(SERVICE);
      expect(m).not.toContain("PRIVATE-d");
    }
    expect(err({ ...base, MT_GATEWAY_OPEN_JWK: "{not json PRIVATE-d" })).toBe(
      "MT_GATEWAY_OPEN_JWK is not valid JSON",
    );
  });

  test("refuses plain http (except loopback), relative data roots and out-of-range limits", () => {
    expect(err({ ...base, MT_GATEWAY_INGEST_URL: "http://evil.example/x" })).toMatch(/https/);
    expect(
      configFromEnv({ ...base, MT_GATEWAY_SUPABASE_URL: "http://127.0.0.1:54321" }).supabaseUrl,
    ).toBe("http://127.0.0.1:54321");
    expect(err({ ...base, MT_GATEWAY_DATA_ROOT: "data" })).toMatch(/absolute/);
    expect(err({ ...base, MT_GATEWAY_HISTORY_DAYS: "365" })).toMatch(/1\.\.90/);
    expect(err({ ...base, MT_GATEWAY_MAX_TERMINALS: "0" })).toMatch(/MAX_TERMINALS/);
  });

  test("the simulated broker can never be switched on by accident", () => {
    expect(err({ ...base, MT_GATEWAY_RUNTIME: "simulated" })).toMatch(/ALLOW_SIMULATED/);
    expect(err({ ...base, MT_GATEWAY_RUNTIME: "metaapi" })).toMatch(/wine-mt5 or simulated/);
    expect(
      configFromEnv({ ...base, MT_GATEWAY_RUNTIME: "simulated", MT_GATEWAY_ALLOW_SIMULATED: "1" })
        .runtime,
    ).toBe("simulated");
  });
});
