/**
 * Strategy Builder V1 persistence against the LOCAL stack with two REAL users (GoTrue,
 * PostgREST, Postgres; no mocks). Covers migration 0024 end to end through the Data API:
 * a staged spec saved through create_strategy and save_strategy_version, drafts and
 * Pine import records, and the other user's view of all of it.
 *
 * Gated exactly like auth-rls.local.test.ts: skipped visibly without the local stack,
 * a failure when REQUIRE_LOCAL_SUPABASE=1. Loopback only. The service role is used only
 * for ground truth and cleanup.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { convertPine } from "../../src/lib/strategy/pine/convert";
import { compileSpec } from "../../src/lib/strategy/spec/compile";
import { emptySpec, emptyWorkflow, type StrategySpec } from "../../src/lib/strategy/spec/types";
import { validateSpec } from "../../src/lib/strategy/spec/validate";
import { toStrategyInsert } from "../../src/lib/supabase/rows";

const URL_ = process.env["LOCAL_SUPABASE_URL"] ?? "";
const ANON = process.env["LOCAL_SUPABASE_ANON_KEY"] ?? "";
const SERVICE = process.env["LOCAL_SUPABASE_SERVICE_ROLE_KEY"] ?? "";
const configured = Boolean(URL_ && ANON && SERVICE);
const required = process.env["REQUIRE_LOCAL_SUPABASE"] === "1";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
if (configured && !LOOPBACK.has(new URL(URL_).hostname))
  throw new Error("strategy-builder.local.test.ts refuses to run against a non-loopback URL");

// Mirrors scripts/local-supabase/env.mjs TEST_USERS (local-only credentials).
const A = { email: "trader.a@fortaflow.example.test", password: "local-only-trader-a-1" };
const B = { email: "trader.b@fortaflow.example.test", password: "local-only-trader-b-1" };

describe("local Supabase availability (strategy builder)", () => {
  test(configured ? "local stack configured" : "SKIPPED: local Supabase not configured", () => {
    if (required) expect(configured).toBe(true);
  });
});

function client(): SupabaseClient {
  return createClient(URL_, ANON, { auth: { persistSession: false, autoRefreshToken: false } });
}

async function signedIn(user: { email: string; password: string }): Promise<SupabaseClient> {
  const c = client();
  const { error } = await c.auth.signInWithPassword(user);
  if (error) throw new Error(`sign-in failed for ${user.email}: ${error.message}`);
  return c;
}

async function truth(path: string) {
  const res = await fetch(`${URL_}/rest/v1/${path}`, {
    headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` },
  });
  return (await res.json()) as Array<Record<string, unknown>>;
}

function stagedSpec(name: string): StrategySpec {
  const s = emptySpec("visual", "M5");
  s.name = name;
  s.instruments = ["EURUSD"];
  s.direction = "long";
  s.contexts.push(
    {
      id: "h1",
      timeframe: "H1",
      role: "signal",
      policy: { mode: "confirmed", offset: 0 },
      source: "aggregate-from-execution",
    },
    {
      id: "m15",
      timeframe: "M15",
      role: "confirmation",
      policy: { mode: "confirmed", offset: 0 },
      source: "aggregate-from-execution",
    },
  );
  const wf = emptyWorkflow("h1");
  wf.setup.condition = { kind: "pattern", id: "s1", pattern: "bullish engulfing", context: "h1" };
  wf.setup.confirmation = { mode: "on-close" };
  wf.confluence = {
    none: false,
    mode: "all",
    minCount: null,
    ordered: true,
    items: [
      {
        id: "A",
        label: "M15 higher low",
        context: "m15",
        condition: { kind: "pattern", id: "c1", pattern: "higher low", context: "m15" },
      },
    ],
  };
  wf.entry.condition = { kind: "pattern", id: "e1", pattern: "bullish candle", context: "exec" };
  wf.invalidation = { none: false, price: { basis: "close" }, rule: null };
  wf.expiry = { kind: "bars", context: "h1", bars: 4 };
  s.workflow = wf;
  s.risk.stop = { kind: "pips", pips: 15 };
  s.risk.target = { kind: "r", multiple: 2 };
  s.risk.riskPerTradePct = 0.5;
  return s;
}

/** The create_strategy payload strategyService builds, from a compiled spec. */
function createPayload(spec: StrategySpec) {
  const def = compileSpec(spec).definition!;
  const row = toStrategyInsert(
    {
      ...def,
      spec,
      workflow: def.workflow!,
      status: "draft",
      tags: [],
      version: "1.0",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      stats: { trades: 0, winRate: 0, profitFactor: 0, netReturnPct: 0, expectancyR: 0 },
    },
    "ignored-by-server",
  );
  const keys = [
    "name",
    "description",
    "market",
    "instruments",
    "timeframe",
    "sessions",
    "tags",
    "entry_conditions",
    "exit_conditions",
    "actions",
    "risk",
    "stats",
    "spec",
    "workflow",
  ] as const;
  return Object.fromEntries(keys.map((k) => [k, (row as unknown as Record<string, unknown>)[k]]));
}

describe.skipIf(!configured)("strategy builder persistence with two real users", () => {
  let a: SupabaseClient;
  let b: SupabaseClient;
  const strategies: string[] = [];

  beforeAll(async () => {
    a = await signedIn(A);
    b = await signedIn(B);
  });

  afterAll(async () => {
    for (const id of strategies) {
      await fetch(`${URL_}/rest/v1/strategies?id=eq.${id}`, {
        method: "DELETE",
        headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` },
      });
    }
    await fetch(`${URL_}/rest/v1/strategy_drafts?title=like.SB1-*`, {
      method: "DELETE",
      headers: { apikey: SERVICE, authorization: `Bearer ${SERVICE}` },
    });
  });

  test("a staged spec saves as an immutable version that the engine form round-trips", async () => {
    const spec = stagedSpec("SB1 staged");
    expect(validateSpec(spec).status).toBe("validated");
    const { data, error } = await a.rpc("create_strategy", {
      p_strategy: createPayload(spec),
      p_change_summary: "SB1 create",
      p_authoring: null,
      p_request_id: randomUUID(),
    });
    expect(error).toBeNull();
    const result = data as { strategy: { id: string }; version_id: string };
    strategies.push(result.strategy.id);
    const [version] = await truth(
      `strategy_versions?id=eq.${result.version_id}&select=definition,definition_md5`,
    );
    const def = version!["definition"] as Record<string, unknown>;
    expect(def["spec"]).toEqual(JSON.parse(JSON.stringify(spec)));
    expect(def["workflow"]).toMatchObject({
      setup: { timeframe: "H1" },
      confluence: { ordered: true },
      entry: { timeframe: "M5" },
      expiry: { kind: "bars", bars: 4 },
    });

    // Edit: change only the expiry, from the version just created.
    const next = stagedSpec("SB1 staged");
    next.workflow!.expiry = { kind: "bars", context: "h1", bars: 6 };
    const nextDef = compileSpec(next).definition!;
    const save = await a.rpc("save_strategy_version", {
      p_strategy_id: result.strategy.id,
      p_patch: { spec: next, workflow: nextDef.workflow },
      p_change_summary: "expiry 6",
      p_expected_version_id: result.version_id,
      p_request_id: randomUUID(),
    });
    expect(save.error).toBeNull();
    const versions = await truth(
      `strategy_versions?strategy_id=eq.${result.strategy.id}&select=version,lineage,definition&order=created_at`,
    );
    expect(versions.map((v) => [v["version"], v["lineage"]])).toEqual([
      ["1.0", "root"],
      ["1.1", "child"],
    ]);
    expect(
      (versions[0]!["definition"] as { workflow: { expiry: { bars: number } } }).workflow.expiry
        .bars,
    ).toBe(4);

    // B sees none of it, and cannot save over it.
    const seen = await b.from("strategies").select("id, spec").eq("id", result.strategy.id);
    expect(seen.data).toEqual([]);
    const stolen = await b.rpc("save_strategy_version", {
      p_strategy_id: result.strategy.id,
      p_patch: { spec: next },
      p_change_summary: "x",
      p_expected_version_id: result.version_id,
      p_request_id: randomUUID(),
    });
    expect(stolen.error?.code).toBe("P0002");
    // A direct write of a DIFFERENT spec is refused even for the owner (rules change only
    // by saving a version).
    const other = stagedSpec("SB1 staged, edited directly");
    const direct = await a.from("strategies").update({ spec: other }).eq("id", result.strategy.id);
    expect(direct.error?.code).toBe("42501");
  });

  test("a draft cannot be planted for another user (RLS with check)", async () => {
    const { data: who } = await b.auth.getUser();
    const planted = await a.from("strategy_drafts").insert({
      user_id: who.user!.id,
      method: "visual",
      title: "SB1-planted",
      spec: stagedSpec("SB1-planted"),
    });
    expect(planted.error?.message).toMatch(/row-level security/);
  });

  test("drafts are private to their owner through the Data API", async () => {
    const spec = stagedSpec("SB1-draft");
    const ins = await a
      .from("strategy_drafts")
      .insert({ method: "visual", title: "SB1-draft", spec, validation_status: "validated" })
      .select("id")
      .single();
    expect(ins.error).toBeNull();
    const id = (ins.data as { id: string }).id;
    expect((await b.from("strategy_drafts").select("id").eq("id", id)).data).toEqual([]);
    const upd = await b
      .from("strategy_drafts")
      .update({ title: "SB1-pwned" })
      .eq("id", id)
      .select("id");
    expect(upd.data).toEqual([]);
    const del = await b.from("strategy_drafts").delete().eq("id", id).select("id");
    expect(del.data).toEqual([]);
    const [row] = await truth(`strategy_drafts?id=eq.${id}&select=title`);
    expect(row!["title"]).toBe("SB1-draft");
    const anon = await client().from("strategy_drafts").select("id");
    expect(anon.error?.code).toBe("42501");
  });

  test("a Pine import record stores the fingerprint and report, never the source", async () => {
    const source =
      '//@version=5\nstrategy("SB1 pine")\nif ta.crossover(close, ta.ema(close, 20))\n    strategy.entry("L", strategy.long)';
    const { report } = convertPine(source, {
      rightsConfirmed: true,
      executionTimeframe: "H1",
      instrument: "EURUSD",
    });
    const ins = await a
      .from("strategy_imports")
      .insert({
        source_fingerprint: report.fingerprint,
        source_bytes: source.length,
        pine_version: report.version,
        script_type: report.scriptType,
        status: report.status,
        report,
        rights_confirmed_at: new Date().toISOString(),
      })
      .select("id")
      .single();
    expect(ins.error).toBeNull();
    const id = (ins.data as { id: string }).id;
    const [row] = await truth(`strategy_imports?id=eq.${id}&select=*`);
    expect(JSON.stringify(row)).not.toContain("ta.crossover");
    expect(row!["source_fingerprint"]).toBe(report.fingerprint);
    expect((await b.from("strategy_imports").select("id").eq("id", id)).data).toEqual([]);
    const upd = await a.from("strategy_imports").update({ status: "fully-mapped" }).eq("id", id);
    expect(upd.error?.code).toBe("42501");
    const del = await a.from("strategy_imports").delete().eq("id", id).select("id");
    expect(del.data).toEqual([{ id }]);
  });
});
