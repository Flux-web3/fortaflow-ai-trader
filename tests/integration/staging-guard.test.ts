/**
 * The offline half of the staging QA tooling: the production guard, the fixture tags and
 * the redactor in scripts/qa/lib/staging-guard.mjs. These run in the default `bun test`,
 * because a guard that is only exercised when someone has staging credentials to hand is
 * a guard nobody has seen work.
 */

import { describe, expect, test } from "bun:test";
import {
  assertNotProductionApp,
  assertNotProductionSupabase,
  createFixtureRegistry,
  isSyntheticEmailFor,
  newRunId,
  PRODUCTION_SUPABASE_REF,
  redact,
  STAGING_SUPABASE_REF,
  syntheticEmail,
} from "../../scripts/qa/lib/staging-guard.mjs";

const STAGING_URL = `https://${STAGING_SUPABASE_REF}.supabase.co`;

const jwt = (claims: Record<string, unknown>) =>
  [{ alg: "HS256" }, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .join(".") + ".signature";

describe("production guard", () => {
  test("refuses the production Supabase URL, in any case", () => {
    for (const url of [
      `https://${PRODUCTION_SUPABASE_REF}.supabase.co`,
      `https://${PRODUCTION_SUPABASE_REF.toUpperCase()}.supabase.co`,
    ]) {
      expect(() => assertNotProductionSupabase({ url })).toThrow(/REFUSING TO RUN/);
    }
  });

  test("refuses a key issued for production even beside a staging URL, without echoing it", () => {
    const key = jwt({ ref: PRODUCTION_SUPABASE_REF, role: "service_role" });
    let message = "";
    try {
      assertNotProductionSupabase({
        url: STAGING_URL,
        keys: { STAGING_SERVICE_ROLE_KEY: key },
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("STAGING_SERVICE_ROLE_KEY belongs to the PRODUCTION project");
    expect(message).not.toContain(key);
  });

  test("refuses a key issued for any project other than staging", () => {
    expect(() =>
      assertNotProductionSupabase({
        url: STAGING_URL,
        keys: { STAGING_SUPABASE_ANON_KEY: jwt({ ref: "some-other-project" }) },
      }),
    ).toThrow(/different project than staging/);
  });

  test("is an allow-list: any Supabase URL that is not staging or local is refused", () => {
    for (const url of [
      "https://some-other-project.supabase.co",
      "https://db.fortaflow.example.com",
      `https://${STAGING_SUPABASE_REF}.supabase.co.attacker.example`,
      "not a url",
    ]) {
      expect(() => assertNotProductionSupabase({ url })).toThrow(/REFUSING TO RUN/);
    }
  });

  test("accepts staging and local targets", () => {
    expect(() =>
      assertNotProductionSupabase({
        url: STAGING_URL,
        keys: { STAGING_SUPABASE_ANON_KEY: jwt({ ref: STAGING_SUPABASE_REF, role: "anon" }) },
      }),
    ).not.toThrow();
    expect(() => assertNotProductionSupabase({ url: "http://127.0.0.1:54321" })).not.toThrow();
    expect(() =>
      assertNotProductionSupabase({ url: "http://localhost:54329", keys: { K: "selftest" } }),
    ).not.toThrow();
  });

  test("refuses production app aliases, other hosts and plain http; accepts a deployment host and localhost", () => {
    for (const url of [
      "https://fortaflow-ai-trader.vercel.app",
      "https://fortaflow-ai-trader-flux-build.vercel.app/dashboard",
      "https://fortaflow-ai-trader-git-main-flux-build.vercel.app",
      "http://fortaflow-ai-trader-abc123-flux-build.vercel.app",
      "https://example.com",
      "https://fortaflow-ai-trader-abc123-forta-flow.vercel.app",
    ]) {
      expect(() => assertNotProductionApp("PREVIEW_URL", url)).toThrow(/REFUSING TO RUN/);
    }
    expect(() =>
      assertNotProductionApp(
        "PREVIEW_URL",
        "https://fortaflow-ai-trader-abc123-flux-build.vercel.app",
      ),
    ).not.toThrow();
    expect(() => assertNotProductionApp("PREVIEW_URL", "http://127.0.0.1:5397")).not.toThrow();
    expect(() =>
      assertNotProductionApp("PREVIEW_URL", "http://127.0.0.1:5397", { allowLocal: false }),
    ).toThrow(/REFUSING TO RUN/);
  });
});

describe("fixture registry", () => {
  test("synthetic emails are on the undeliverable domain and carry the run id", () => {
    const runId = newRunId();
    const email = syntheticEmail(runId, "alice");
    expect(email).toMatch(new RegExp(`^qa\\+${runId}-alice@example\\.test$`));
    expect(isSyntheticEmailFor(runId, email)).toBe(true);
    expect(isSyntheticEmailFor(newRunId(), email)).toBe(false);
    expect(isSyntheticEmailFor(runId, `qa+${runId}-alice@example.com`)).toBe(false);
  });

  test("owns only values tagged with this run", () => {
    const runId = newRunId();
    const registry = createFixtureRegistry(runId);
    expect(registry.owns(`user-id/${registry.tag}/image.png`)).toBe(true);
    expect(registry.owns(`QA Alice strategy ${registry.tag}`)).toBe(true);
    expect(registry.owns("user-id/someone-elses-chart.png")).toBe(false);
    expect(registry.owns(`QA Alice strategy ${createFixtureRegistry(newRunId()).tag}`)).toBe(false);
    expect(registry.owns(undefined)).toBe(false);
  });
});

describe("redact", () => {
  test("removes tokens, keys, signed-URL tokens and Vercel cookies", () => {
    const token = jwt({ sub: "user", role: "authenticated" }).replace("signature", "abcdefghij");
    const text = [
      `Bearer ${token}`,
      "sb_secret_abcdef123456",
      "/object/sign/journal-images/a.png?token=SECRETVALUE&x=1",
      "_vercel_jwt=cookievalue; Path=/",
    ].join(" ");
    const out = redact(text);
    for (const secret of [token, "sb_secret_abcdef123456", "SECRETVALUE", "cookievalue"]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain("?token=[redacted]");
  });
});
