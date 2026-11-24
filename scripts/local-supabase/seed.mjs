#!/usr/bin/env node
/**
 * Seed the LOCAL Supabase stack with two deterministic, onboarded test users and one
 * strategy each. Idempotent: re-running converges to the same state.
 *
 * Users are created through the real GoTrue admin API (not by inserting into
 * auth.users), so the `on_auth_user_created` trigger creates their profiles exactly as
 * a real signup would. The service-role key is used only here, server-side, against a
 * loopback URL (enforced by env.mjs).
 *
 *   node scripts/local-supabase/seed.mjs            # seed
 *   node scripts/local-supabase/seed.mjs --check    # verify seed state, exit 1 if wrong
 */
import { localSupabaseEnv, TEST_USERS } from "./env.mjs";

const env = localSupabaseEnv();
const admin = {
  apikey: env.serviceKey,
  authorization: `Bearer ${env.serviceKey}`,
  "content-type": "application/json",
};

async function call(path, init = {}) {
  const res = await fetch(`${env.url}${path}`, { ...init, headers: { ...admin, ...init.headers } });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  return { status: res.status, body };
}

async function ensureUser(u) {
  const got = await call(`/auth/v1/admin/users/${u.id}`);
  if (got.status === 200) {
    // Converge password + confirmation so sign-in always works after a re-seed.
    const upd = await call(`/auth/v1/admin/users/${u.id}`, {
      method: "PUT",
      body: JSON.stringify({ password: u.password, email_confirm: true }),
    });
    if (upd.status !== 200) throw new Error(`update ${u.email}: HTTP ${upd.status}`);
    return "existing";
  }
  const made = await call(`/auth/v1/admin/users`, {
    method: "POST",
    body: JSON.stringify({
      id: u.id,
      email: u.email,
      password: u.password,
      email_confirm: true,
      user_metadata: { full_name: u.name },
    }),
  });
  if (made.status !== 200 && made.status !== 201)
    throw new Error(`create ${u.email}: HTTP ${made.status} ${JSON.stringify(made.body)}`);
  if (made.body?.id !== u.id) throw new Error(`create ${u.email}: id was not honoured`);
  return "created";
}

async function seedUser(u) {
  const state = await ensureUser(u);
  const prof = await call(`/rest/v1/profiles?id=eq.${u.id}`, {
    method: "PATCH",
    headers: { prefer: "return=representation" },
    body: JSON.stringify({ onboarded: true, markets: ["forex", "crypto"], risk_pct: 1 }),
  });
  if (prof.status !== 200 || !Array.isArray(prof.body) || prof.body.length !== 1)
    throw new Error(`profile for ${u.email} missing (trigger did not run?): HTTP ${prof.status}`);
  const strat = await call(`/rest/v1/strategies?on_conflict=id`, {
    method: "POST",
    headers: { prefer: "resolution=merge-duplicates,return=representation" },
    body: JSON.stringify({
      id: u.strategyId,
      user_id: u.id,
      name: u.strategyName,
      description: "Local seed strategy (synthetic test fixture).",
      market: "Forex",
      instruments: ["EUR/USD"],
      timeframe: "H1",
      status: "draft",
      entry_conditions: [
        {
          id: "c1",
          category: "price",
          subject: "Price",
          operator: "crosses_above",
          value: u.entryLevel,
          join: "IF",
        },
      ],
      exit_conditions: [],
      actions: [{ id: "a1", kind: "entry", label: "Enter long", detail: "Buy the next bar open" }],
      risk: {
        riskPerTradePct: 1,
        maxConcurrentPositions: 1,
        maxDailyLossPct: 0,
        stopLoss: "2 x ATR(14)",
        takeProfit: "2R",
        positionSizing: "Fixed fractional risk",
      },
    }),
  });
  if (strat.status !== 201 && strat.status !== 200)
    throw new Error(`strategy for ${u.email}: HTTP ${strat.status} ${JSON.stringify(strat.body)}`);
  return state;
}

async function check() {
  const problems = [];
  for (const u of Object.values(TEST_USERS)) {
    const p = await call(`/rest/v1/profiles?id=eq.${u.id}&select=id,onboarded,email`);
    if (p.body?.[0]?.onboarded !== true) problems.push(`${u.email}: profile not onboarded`);
    const s = await call(`/rest/v1/strategies?user_id=eq.${u.id}&select=id`);
    if (!s.body?.some((r) => r.id === u.strategyId)) problems.push(`${u.email}: strategy missing`);
  }
  return problems;
}

if (process.argv.includes("--check")) {
  const problems = await check();
  if (problems.length) {
    console.error(`seed check FAILED:\n - ${problems.join("\n - ")}`);
    process.exit(1);
  }
  console.log("seed check ok: 2 users, onboarded, 1 strategy each");
} else {
  for (const [k, u] of Object.entries(TEST_USERS)) {
    console.log(`user ${k}: ${await seedUser(u)} (${u.email})`);
  }
  const problems = await check();
  if (problems.length) throw new Error(problems.join("; "));
  console.log("seed ok");
}
