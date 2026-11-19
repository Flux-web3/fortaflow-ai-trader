#!/usr/bin/env node
/**
 * Two-tenant browser QA for a FortaFlow Preview deployment backed by STAGING Supabase.
 *
 * Drives the real UI as two synthetic traders, Alice and Bob, and checks that each one
 * can do their own work and that Bob cannot see or touch Alice's. Writes a JSON report
 * and one screenshot per step, and exits non-zero on any failure.
 *
 *   node scripts/qa/two-tenant-browser-qa.mjs --help
 *
 * SAFETY, IN THE ORDER IT IS APPLIED
 *  1. Before any network call or browser launch, every URL and key is checked by
 *     scripts/qa/lib/staging-guard.mjs. The Supabase URL must be the staging project;
 *     the app URL must be a fortaflow-ai-trader-*-flux-build.vercel.app deployment host
 *     and not a production alias. Anything else stops the run (exit 2).
 *  2. Deployment preflight (scripts/qa/lib/vercel-preflight.mjs): before Playwright is
 *     loaded or any Supabase client exists, the deployment is read from Vercel with the
 *     operator's CLI login and must be READY, target Preview, this project and repository,
 *     QA_EXPECTED_BRANCH (never main) and QA_EXPECTED_SHA. Missing or ambiguous metadata
 *     refuses (exit 2). The browser then uses the deployment's own unique URL, so a moved
 *     alias cannot redirect the run. QA_LOCAL_APP=1 replaces this with a local build of
 *     the checkout, and the report says it is not Preview evidence.
 *  3. Inside the browser, any request to the production ref, or to any *.supabase.co
 *     host other than STAGING_SUPABASE_URL's, is aborted and fails the run, and the run
 *     fails if the app never reached the staging project.
 *  4. No email is ever sent to a synthetic user: they are created through the Admin API
 *     with `email_confirm: true` on the reserved, undeliverable domain example.test, and
 *     sign in with a password. The only sign-up through the UI is the optional OTP check,
 *     which runs only when QA_OTP_INBOX names an inbox the operator controls.
 *  5. Fixture registry: every user, row and object this run creates carries the run id
 *     (`qa+<runId>-…@example.test`, `qa-<runId>` in names, notes and object keys).
 *     Cleanup deletes only registered fixtures that still carry that tag when re-read.
 *  6. Tokens, cookies, keys and passwords are never logged. The report is passed through
 *     a redactor before it is written.
 *
 * SELF-TEST MODE (QA_SELF_TEST=1) answers every Supabase request from an in-memory fake
 * (scripts/qa/lib/fake-supabase.mjs) via Playwright route interception, against a local
 * dev server. It exercises the harness, not staging, and its report says so.
 */

import { createRequire } from "node:module";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { deflateSync } from "node:zlib";
import {
  assertNotProductionApp,
  assertNotProductionSupabase,
  createFixtureRegistry,
  isSyntheticEmailFor,
  newRunId,
  PRODUCTION_SUPABASE_REF,
  ProductionTargetError,
  randomPassword,
  redact,
  syntheticEmail,
  SYNTHETIC_EMAIL_DOMAIN,
} from "./lib/staging-guard.mjs";
import {
  assertExpectedTarget,
  PreviewTargetError,
  verifyPreviewDeployment,
} from "./lib/vercel-preflight.mjs";

const HELP = `
Two-tenant browser QA (FortaFlow, staging only)

Required:
  PREVIEW_URL                 Preview deployment origin (https). Production aliases are refused.
  STAGING_SUPABASE_URL        The STAGING project URL the Preview is built against.
  STAGING_SUPABASE_ANON_KEY   The STAGING publishable/anon key.
Users (one of):
  STAGING_SERVICE_ROLE_KEY    STAGING service-role key: creates and deletes two synthetic users.
                              Shell/CI secret only; never in Vercel or the repository.
  QA_USER_A_EMAIL, QA_USER_A_PASSWORD, QA_USER_B_EMAIL, QA_USER_B_PASSWORD
                              Existing staging test users (not deleted; only tagged data is).
Optional:
  QA_OUT_DIR                  Report + screenshots (default: OS temp dir).
  QA_STORAGE_STATE            Playwright storage-state JSON from a signed-in Vercel session.
                              Only its cookies for the Preview host / vercel.com are used.
  VERCEL_BYPASS_COOKIE        "name=value" (or a bare _vercel_jwt value) for the Preview host.
  QA_OTP_INBOX                Inbox you control: enables the optional sign-up/OTP check.
  QA_OTP_CODE_FILE            Where you paste the 6-digit code (default: <QA_OUT_DIR>/otp-code.txt).
  QA_OTP_WAIT_SECONDS         How long to wait for that file (default 300).
  QA_CONSOLE_ALLOW            Extra regex of console errors to tolerate.
  QA_EDGE_FUNCTIONS           Comma list of Edge Functions deployed on staging (default: none,
                              which is staging's state). Steps that need a missing one are
                              reported as "blocked", never as acceptance.
  QA_SELF_TEST=1              Harness self-test against a local dev server and a fake Supabase.
  QA_LOCAL_APP=1              Run against a LOCAL build of this checkout (PREVIEW_URL=http://localhost:…)
                              wired to staging. Reported as a local build, never as Preview evidence.

Preview target (required unless QA_SELF_TEST or QA_LOCAL_APP):
  QA_EXPECTED_BRANCH          The QA branch the Preview must be built from (never main).
  QA_EXPECTED_SHA             The full 40-character commit SHA it must be built from (exact match).
  QA_VERCEL_BIN               Vercel CLI to use (default: vercel). Must be logged in to the
                              flux-build team; its metadata decides whether the run may start.

Exit codes: 0 no failures, 1 at least one failed check, 2 refused or misconfigured.
`;

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(HELP);
  process.exit(0);
}

// ----------------------------------------------------------------- configuration

const env = process.env;
const SELF_TEST = env.QA_SELF_TEST === "1";
const LOCAL_APP = !SELF_TEST && env.QA_LOCAL_APP === "1";
const runId = newRunId();
const runStartedAt = new Date();
const fixtures = createFixtureRegistry(runId);
const tag = fixtures.tag;

const config = {
  previewUrl: (env.PREVIEW_URL ?? "").replace(/\/$/, ""),
  supabaseUrl: (env.STAGING_SUPABASE_URL ?? (SELF_TEST ? "http://127.0.0.1:54329" : "")).replace(
    /\/$/,
    "",
  ),
  anonKey: env.STAGING_SUPABASE_ANON_KEY ?? "",
  serviceKey: env.STAGING_SERVICE_ROLE_KEY ?? "",
  outDir: env.QA_OUT_DIR || path.join(os.tmpdir(), `fortaflow-qa-${runId}`),
  storageState: env.QA_STORAGE_STATE ?? "",
  expectedBranch: env.QA_EXPECTED_BRANCH ?? "",
  expectedSha: env.QA_EXPECTED_SHA ?? "",
  bypassCookie: env.VERCEL_BYPASS_COOKIE ?? "",
  otpInbox: env.QA_OTP_INBOX ?? "",
  otpCodeFile: env.QA_OTP_CODE_FILE ?? "",
  otpWaitSeconds: Number(env.QA_OTP_WAIT_SECONDS ?? 300),
  consoleAllow: env.QA_CONSOLE_ALLOW ? new RegExp(env.QA_CONSOLE_ALLOW) : null,
  existingUsers:
    env.QA_USER_A_EMAIL && env.QA_USER_A_PASSWORD && env.QA_USER_B_EMAIL && env.QA_USER_B_PASSWORD
      ? {
          alice: { email: env.QA_USER_A_EMAIL, password: env.QA_USER_A_PASSWORD },
          bob: { email: env.QA_USER_B_EMAIL, password: env.QA_USER_B_PASSWORD },
        }
      : null,
};

function refuse(message, code = 2) {
  console.error(`\n${message}\n`);
  process.exit(code);
}

/** Everything that can be decided without a network call. */
function preflight() {
  try {
    assertNotProductionSupabase({
      url: config.supabaseUrl,
      keys: {
        STAGING_SUPABASE_ANON_KEY: config.anonKey,
        STAGING_SERVICE_ROLE_KEY: config.serviceKey,
      },
    });
    if (!config.previewUrl) {
      throw new Error(
        "PREVIEW_URL is required. No Preview URL is documented in the repository; use the " +
          "per-deployment URL from Vercel (https://fortaflow-ai-trader-<hash>-flux-build.vercel.app).",
      );
    }
    assertNotProductionApp("PREVIEW_URL", config.previewUrl, {
      allowLocal: SELF_TEST || LOCAL_APP,
    });
    if (LOCAL_APP) {
      const host = new URL(config.previewUrl).hostname;
      if (host !== "127.0.0.1" && host !== "localhost") {
        throw new Error("QA_LOCAL_APP runs only against a local build (localhost).");
      }
    }
    if (!SELF_TEST && !LOCAL_APP)
      assertExpectedTarget({ branch: config.expectedBranch, sha: config.expectedSha });
    if (!config.supabaseUrl) throw new Error("STAGING_SUPABASE_URL is required.");
    if (SELF_TEST) {
      const host = new URL(config.previewUrl).hostname;
      if (host !== "127.0.0.1" && host !== "localhost") {
        throw new Error("QA_SELF_TEST runs only against a local dev server.");
      }
    } else {
      if (!config.anonKey) throw new Error("STAGING_SUPABASE_ANON_KEY is required.");
      if (!config.serviceKey && !config.existingUsers) {
        throw new Error(
          "Set STAGING_SERVICE_ROLE_KEY (synthetic users) or all four QA_USER_A/B_EMAIL/PASSWORD.",
        );
      }
    }
    if (config.otpInbox) {
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(config.otpInbox)) {
        throw new Error("QA_OTP_INBOX is not an email address.");
      }
      if (config.otpInbox.toLowerCase().endsWith(`@${SYNTHETIC_EMAIL_DOMAIN}`)) {
        throw new Error("QA_OTP_INBOX must be a real inbox you control, not the synthetic domain.");
      }
    }
    if (config.storageState && !existsSync(config.storageState)) {
      throw new Error("QA_STORAGE_STATE does not point at a file.");
    }
  } catch (error) {
    const prefix =
      error instanceof ProductionTargetError || error instanceof PreviewTargetError
        ? ""
        : "Configuration error: ";
    refuse(`${prefix}${redact(error.message)}`);
  }
}

preflight();

/**
 * The deployment check. Its only network call is to Vercel, through the operator's own CLI
 * login, and it runs before Playwright is loaded or any Supabase client exists: a refusal
 * here means no browser started and no request reached Supabase.
 */
let verifiedTarget = null;
let localBuild = null;
if (!SELF_TEST && !LOCAL_APP) {
  try {
    verifiedTarget = await verifyPreviewDeployment(config.previewUrl, {
      branch: config.expectedBranch,
      sha: config.expectedSha,
    });
  } catch (error) {
    refuse(redact(error instanceof Error ? error.message : String(error)));
  }
  config.previewUrl = verifiedTarget.url;
} else if (LOCAL_APP) {
  const head = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
  const dirty = spawnSync("git", ["status", "--porcelain"], { encoding: "utf8" });
  localBuild = {
    commit: head.status === 0 ? head.stdout.trim() : null,
    dirtyWorkingTree: dirty.status === 0 ? dirty.stdout.trim().length > 0 : null,
  };
}

// Only now: nothing above this line touches Supabase or starts a browser.
const require = createRequire(import.meta.url);
let chromium;
try {
  ({ chromium } = require("playwright"));
} catch {
  refuse("Playwright is not installed. Install it (npm i --no-save playwright) or set NODE_PATH.");
}
const { createClient } = await import("@supabase/supabase-js");

let fake = null;
if (SELF_TEST) {
  const { createFakeSupabase } = await import("./lib/fake-supabase.mjs");
  fake = createFakeSupabase({ url: config.supabaseUrl });
  config.anonKey ||= fake.keys.anon;
  config.serviceKey ||= fake.keys.serviceRole;
}

const BASE = config.previewUrl;
const SUPABASE_ORIGIN = new URL(config.supabaseUrl).origin;
const SCREENSHOTS = path.join(config.outDir, "screenshots");
mkdirSync(SCREENSHOTS, { recursive: true });

const markers = {
  strategyName: `QA Alice strategy ${tag}`,
  versionSummary: `QA ${tag}: added an exit rule`,
  exitRule: `QA ${tag} exit at the end of the London session`,
  alertName: `QA Alice alert ${tag}`,
  journalNotes: `QA Alice journal ${tag}`,
};

const report = {
  tool: "scripts/qa/two-tenant-browser-qa.mjs",
  mode: SELF_TEST
    ? "SELF-TEST: local dev server + in-memory fake Supabase via Playwright route interception. NOT QA evidence."
    : LOCAL_APP
      ? "LOCAL BUILD against staging Supabase. Evidence about this commit's code and the staging backend, NOT about any Vercel deployment."
      : "staging via a verified Vercel Preview",
  deployment: verifiedTarget,
  localBuild,
  runId,
  startedAt: runStartedAt.toISOString(),
  finishedAt: null,
  previewHost: new URL(BASE).host,
  supabaseHost: new URL(config.supabaseUrl).host,
  users: {},
  ids: {},
  steps: [],
  console: [],
  blockedRequests: [],
  supabaseHostsSeen: [],
  cleanup: null,
  summary: null,
};

// ----------------------------------------------------------------- PNG fixture

function tinyPng(red, green, blue) {
  const table = Array.from({ length: 256 }, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    return c >>> 0;
  });
  const crc = (bytes) => {
    let value = 0xffffffff;
    for (const byte of bytes) value = table[(value ^ byte) & 0xff] ^ (value >>> 8);
    return (value ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(data.length, 0);
    head.write(type, 4, "ascii");
    const sum = Buffer.alloc(4);
    sum.writeUInt32BE(crc(Buffer.concat([head.subarray(4), data])), 0);
    return Buffer.concat([head, data, sum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(1, 0);
  header.writeUInt32BE(1, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.from([0, red, green, blue]))),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// ----------------------------------------------------------------- step runner

let currentStep = "setup";
let screenshotIndex = 0;
const tolerantSteps = new Set();

function check(condition, message) {
  if (!condition) throw new Error(message);
}

async function shot(page, id) {
  screenshotIndex += 1;
  const file = path.join(SCREENSHOTS, `${String(screenshotIndex).padStart(2, "0")}-${id}.png`);
  try {
    await page.screenshot({ path: file });
    return path.relative(config.outDir, file);
  } catch {
    return null;
  }
}

/**
 * Run one check. `fn` receives a context to attach details and notes; throwing fails
 * the step. `warn` keeps the run green but surfaces something a human should read.
 */
async function step(id, title, fn, { page, tolerateConsoleErrors = false } = {}) {
  currentStep = id;
  if (tolerateConsoleErrors) tolerantSteps.add(id);
  const entry = { id, title, status: "pass", notes: [], detail: {} };
  const started = Date.now();
  const ctx = {
    detail: entry.detail,
    note: (message) => entry.notes.push(redact(message)),
    warn: (message) => {
      if (entry.status === "pass") entry.status = "warn";
      entry.notes.push(redact(message));
    },
    skip: (message) => {
      entry.status = "skip";
      entry.notes.push(redact(message));
    },
  };
  try {
    await fn(ctx);
  } catch (error) {
    entry.status = "fail";
    entry.error = redact(error?.message ?? error).slice(0, 2000);
  }
  entry.durationMs = Date.now() - started;
  if (page && !page.isClosed()) entry.screenshot = await shot(page, id);
  report.steps.push(entry);
  const reason = entry.error ?? entry.notes[0];
  console.log(
    `[${entry.status.toUpperCase().padEnd(4)}] ${id} - ${title}${reason ? ` :: ${reason.split("\n")[0]}` : ""}`,
  );
  return entry;
}

// ----------------------------------------------------------------- browser setup

const HYDRATION =
  /Hydration failed|hydration mismatch|did not match.*server|error while hydrating|Minified React error #(418|423|425)|Text content does not match server-rendered HTML/i;

/** Console errors that are expected noise, each with the reason it is tolerated. */
const CONSOLE_ALLOW = [
  {
    why: "a failed Supabase request is logged by the browser; the step asserts the UI outcome",
    test: (entry) =>
      /Failed to load resource/.test(entry.text) && entry.url.startsWith(SUPABASE_ORIGIN),
  },
  {
    why: "Vercel toolbar / insights scripts on Preview deployments",
    test: (entry) => /\/_vercel\/|vercel\.live|vercel-scripts/.test(`${entry.url} ${entry.text}`),
  },
  {
    why:
      "KNOWN APP DEFECT: a detail service (strategyService.get, dnaService.summary, ...) " +
      "returns undefined for a missing or RLS-hidden row, which React Query v5 rejects",
    known: true,
    test: (entry) => /Query data cannot be undefined/.test(entry.text),
  },
  {
    why: "QA_CONSOLE_ALLOW",
    test: (entry) => Boolean(config.consoleAllow?.test(entry.text)),
  },
];

function cookiesFromStorageState() {
  if (!config.storageState) return [];
  const previewHost = new URL(BASE).hostname;
  const state = JSON.parse(readFileSync(config.storageState, "utf8"));
  // Cookies only, and only the Preview host's or Vercel's. `origins` (localStorage) is
  // dropped on purpose: it could hold someone's real Supabase session.
  return (state.cookies ?? []).filter((cookie) => {
    const domain = String(cookie.domain ?? "").replace(/^\./, "");
    return (
      previewHost === domain || previewHost.endsWith(`.${domain}`) || domain.endsWith("vercel.com")
    );
  });
}

function bypassCookies() {
  if (!config.bypassCookie) return [];
  const raw = config.bypassCookie.trim();
  const eq = raw.indexOf("=");
  const [name, value] = eq > 0 ? [raw.slice(0, eq), raw.slice(eq + 1)] : ["_vercel_jwt", raw];
  return [
    {
      name,
      value,
      domain: new URL(BASE).hostname,
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "Lax",
    },
  ];
}

async function newContext(browser, label) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    deviceScaleFactor: 1,
  });
  const cookies = [...cookiesFromStorageState(), ...bypassCookies()];
  if (cookies.length) await context.addCookies(cookies);

  // Production / foreign-project guard inside the browser.
  await context.route(
    (url) => {
      const host = url.hostname.toLowerCase();
      if (host.includes(PRODUCTION_SUPABASE_REF)) return true;
      const supabaseLike = /\.supabase\.(co|in)$/.test(host);
      return supabaseLike && url.origin !== SUPABASE_ORIGIN;
    },
    async (route) => {
      const url = new URL(route.request().url());
      report.blockedRequests.push({
        user: label,
        step: currentStep,
        host: url.host,
        production: url.host.includes(PRODUCTION_SUPABASE_REF),
      });
      await route.abort("blockedbyclient");
    },
  );
  if (fake) await fake.installOn(context);

  context.on("request", (request) => {
    const url = new URL(request.url());
    if (url.origin === SUPABASE_ORIGIN && !report.supabaseHostsSeen.includes(url.host)) {
      report.supabaseHostsSeen.push(url.host);
    }
  });
  return context;
}

function monitor(page, label) {
  const state = { documents: 0 };
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    report.console.push({
      user: label,
      step: currentStep,
      kind: "console.error",
      text: redact(message.text()).slice(0, 500),
      url: redact(message.location()?.url ?? ""),
    });
  });
  page.on("pageerror", (error) => {
    report.console.push({
      user: label,
      step: currentStep,
      kind: "pageerror",
      text: redact(error?.stack ?? error?.message ?? String(error)).slice(0, 800),
      url: page.url(),
    });
  });
  page.on("request", (request) => {
    if (request.resourceType() === "document" && request.frame() === page.mainFrame()) {
      state.documents += 1;
    }
  });
  page.on("dialog", (dialog) => {
    report.console.push({
      user: label,
      step: currentStep,
      kind: "dialog",
      text: redact(dialog.message()).slice(0, 200),
      url: page.url(),
    });
    void dialog.dismiss();
  });
  return state;
}

// ----------------------------------------------------------------- page helpers

const pathOf = (page) => new URL(page.url()).pathname;
const searchOf = (page) => new URL(page.url()).search;

/** Navigate, and return the status of every document response in the redirect chain. */
async function go(page, route) {
  const response = await page.goto(`${BASE}${route}`, { waitUntil: "domcontentloaded" });
  const chain = [];
  let request = response?.request() ?? null;
  while (request) {
    chain.unshift(request);
    request = request.redirectedFrom();
  }
  const statuses = [];
  for (const entry of chain) {
    const answer = await entry.response();
    statuses.push(answer?.status() ?? 0);
  }
  check(!statuses.some((status) => status >= 500), `${route} answered ${statuses.join(" -> ")}`);
  await hydrated(page, route);
  return statuses;
}

/**
 * Wait until React has hydrated the server-rendered page. Acting on SSR markup before
 * that types into inputs React then resets and follows links as full page loads, so
 * every interaction waits for this; a page that never hydrates fails here, by name.
 */
async function hydrated(page, label = pathOf(page)) {
  await page
    .waitForFunction(
      () =>
        [...document.querySelectorAll("button, a, input")].some((element) =>
          Object.keys(element).some((key) => key.startsWith("__reactProps$")),
        ),
      null,
      { timeout: 45_000 },
    )
    .catch(() => {
      throw new Error(`${label} did not hydrate within 45s`);
    });
}

async function settled(page) {
  await page
    .getByText("Checking your session…")
    .waitFor({ state: "hidden", timeout: 30_000 })
    .catch(() => undefined);
}

async function waitForPath(page, pattern, timeout = 30_000) {
  await page.waitForURL((url) => pattern.test(new URL(url).pathname), { timeout });
}

async function toast(page, pattern, timeout = 15_000) {
  const node = page.locator("[data-sonner-toast]").filter({ hasText: pattern }).first();
  await node.waitFor({ state: "visible", timeout });
  return redact((await node.innerText()).trim());
}

async function visible(locator, timeout = 15_000) {
  await locator.first().waitFor({ state: "visible", timeout });
  return true;
}

async function isVisible(locator, timeout = 3_000) {
  return locator
    .first()
    .waitFor({ state: "visible", timeout })
    .then(() => true)
    .catch(() => false);
}

async function bodyText(page) {
  return page.evaluate(() => document.body.innerText);
}

async function quiet(page) {
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined);
}

// ----------------------------------------------------------------- Supabase (Node side)

const clientOptions = {
  auth: { persistSession: false, autoRefreshToken: false },
  ...(fake ? { global: { fetch: fake.fetch } } : {}),
};
const admin = config.serviceKey
  ? createClient(config.supabaseUrl, config.serviceKey, clientOptions)
  : null;

async function signedInClient(user) {
  const client = createClient(config.supabaseUrl, config.anonKey, clientOptions);
  const { data, error } = await client.auth.signInWithPassword({
    email: user.email,
    password: user.password,
  });
  if (error || !data.user)
    throw new Error(`API sign-in failed for ${user.label}: ${redact(error?.message)}`);
  user.id = data.user.id;
  return client;
}

async function prepareUser(label) {
  if (config.existingUsers) {
    const given = config.existingUsers[label];
    return { label, email: given.email, password: given.password, synthetic: false };
  }
  const email = syntheticEmail(runId, label);
  const password = randomPassword();
  const { data, error } = await admin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
  });
  if (error || !data.user) throw new Error(`Could not create ${label}: ${redact(error?.message)}`);
  fixtures.add("user", data.user.id, { label, email });
  return { label, email, password, synthetic: true, id: data.user.id };
}

/** Skip onboarding through the user's own session, as completeOnboarding() does. */
async function ensureOnboarded(client, user, name) {
  const { data } = await client
    .from("profiles")
    .select("onboarded")
    .eq("id", user.id)
    .maybeSingle();
  if (data?.onboarded) return false;
  const { error } = await client
    .from("profiles")
    .update({
      onboarded: true,
      ...(user.synthetic ? { name, initials: name.slice(0, 2).toUpperCase() } : {}),
    })
    .eq("id", user.id);
  if (error) throw new Error(`Could not mark ${user.label} onboarded: ${redact(error.message)}`);
  return true;
}

// ----------------------------------------------------------------- flows

async function login(page, user) {
  await go(page, "/login");
  await settled(page);
  await page.getByLabel("Email", { exact: true }).fill(user.email);
  await page.getByLabel("Password", { exact: true }).fill(user.password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await waitForPath(page, /^\/(dashboard|onboarding)$/, 45_000);
  check(pathOf(page) === "/dashboard", `landed on ${pathOf(page)} instead of /dashboard`);
}

async function aliceFlow(browser, alice, aliceApi) {
  const context = await newContext(browser, "alice");
  const page = await context.newPage();
  const nav = monitor(page, "alice");

  await step(
    "signed-out-redirect",
    "A protected route sends a signed-out visitor to /login",
    async (ctx) => {
      ctx.detail.statuses = await go(page, "/dashboard");
      await waitForPath(page, /^\/login$/);
    },
    { page },
  );

  await step(
    "signup-page-and-client-nav",
    "Sign-up renders; the Sign in link navigates client-side (hydrated)",
    async (ctx) => {
      await go(page, "/signup");
      await visible(page.getByRole("heading", { name: "Create your account" }));
      await page.waitForLoadState("load");
      const before = nav.documents;
      await page.getByRole("link", { name: "Sign in", exact: true }).click();
      await waitForPath(page, /^\/login$/);
      await visible(page.getByRole("heading", { name: "Welcome back" }));
      ctx.detail.documentLoadsDuringNavigation = nav.documents - before;
      check(
        nav.documents === before,
        "following the link reloaded the document: the page did not hydrate",
      );
    },
    { page },
  );

  await step(
    "invalid-credentials",
    "A wrong password is refused with a message and no session",
    async (ctx) => {
      await go(page, "/login");
      await settled(page);
      await page.getByLabel("Email", { exact: true }).fill(alice.email);
      await page.getByLabel("Password", { exact: true }).fill(randomPassword());
      await page.getByRole("button", { name: "Sign in", exact: true }).click();
      ctx.detail.toast = await toast(page, /./);
      check(pathOf(page) === "/login", `navigated to ${pathOf(page)} after a wrong password`);
    },
    { page },
  );

  await step(
    "login",
    "Alice signs in with her password",
    async () => {
      await login(page, alice);
      await visible(page.getByRole("button", { name: "Account menu" }));
    },
    { page },
  );

  await step(
    "session-restore",
    "The session survives a reload and a new tab",
    async () => {
      await page.reload({ waitUntil: "domcontentloaded" });
      await hydrated(page);
      await settled(page);
      await visible(page.getByRole("button", { name: "Account menu" }));
      check(pathOf(page) === "/dashboard", `reload landed on ${pathOf(page)}`);
      const second = await context.newPage();
      monitor(second, "alice");
      await second.goto(`${BASE}/strategies`, { waitUntil: "domcontentloaded" });
      await hydrated(second);
      await settled(second);
      await visible(second.getByRole("button", { name: "Account menu" }));
      check(pathOf(second) === "/strategies", `new tab landed on ${pathOf(second)}`);
      await second.close();
    },
    { page },
  );

  await step(
    "client-navigation",
    "Sidebar links navigate without a document reload",
    async (ctx) => {
      await go(page, "/dashboard");
      await settled(page);
      await page.waitForLoadState("load");
      const before = nav.documents;
      for (const [label, target] of [
        ["Strategies", /^\/strategies$/],
        ["Journal", /^\/journal$/],
        ["Alerts", /^\/alerts$/],
      ]) {
        await page.getByRole("link", { name: label, exact: true }).first().click();
        await waitForPath(page, target);
      }
      ctx.detail.documentLoads = nav.documents - before;
      check(nav.documents === before, "client-side navigation fell back to full page loads");
    },
    { page },
  );

  await step(
    "strategy-create",
    "Create a strategy from a description and save it",
    async (ctx) => {
      await go(page, "/strategies/new");
      await settled(page);
      await page.getByRole("button", { name: /^Buy EUR\/USD when price breaks/ }).click();
      await page.getByRole("button", { name: "Convert to strategy logic" }).click();
      await page.getByLabel("Strategy name").fill(markers.strategyName);
      await page.getByRole("button", { name: /^(Save strategy|Save as a draft anyway)/ }).click();
      await waitForPath(page, /^\/strategies\/[0-9a-f-]{36}$/, 30_000);
      report.ids.strategyId = pathOf(page).split("/")[2];
      fixtures.add("row:strategies", report.ids.strategyId, { marker: markers.strategyName });
      ctx.detail.toast = await toast(page, /Strategy saved/).catch(() => null);
      await visible(page.getByText(markers.strategyName));
    },
    { page },
  );

  await step(
    "strategy-version",
    "Edit the rules, save a new version, see it in the history",
    async (ctx) => {
      check(report.ids.strategyId, "no strategy to edit");
      await go(page, `/strategies/${report.ids.strategyId}`);
      await settled(page);
      await page.getByRole("button", { name: "Edit rules" }).click();
      await page.getByRole("button", { name: "Add rule", exact: true }).last().click();
      await page
        .getByPlaceholder(/Say the rule in your own words/)
        .last()
        .fill(markers.exitRule);
      await page.getByLabel("What changed?").fill(markers.versionSummary);
      await page.getByRole("button", { name: "Save as a new version" }).click();
      ctx.detail.toast = await toast(page, /Saved as v/);
      await page.getByRole("tab", { name: "Versions" }).click();
      await visible(page.getByText(markers.versionSummary));
      await visible(page.getByText("Created with the Strategy Builder"));
    },
    { page },
  );

  await step(
    "strategy-error-state",
    "A failed strategy read shows the error state, and Try again recovers",
    async () => {
      check(report.ids.strategyId, "no strategy");
      const block = (url) =>
        url.origin === SUPABASE_ORIGIN && url.pathname === "/rest/v1/strategies";
      await page.route(block, (route) => route.abort("failed"));
      await go(page, `/strategies/${report.ids.strategyId}`);
      await settled(page);
      await visible(page.getByRole("heading", { name: "Could not load this strategy" }), 45_000);
      await page.unroute(block);
      await page.getByRole("button", { name: "Try again" }).click();
      await visible(page.getByText(markers.strategyName), 30_000);
    },
    { page, tolerateConsoleErrors: true },
  );

  await step(
    "strategy-loading-state",
    "While the strategy loads, a skeleton shows and no stale data",
    async (ctx) => {
      check(report.ids.strategyId, "no strategy");
      const slow = (url) =>
        url.origin === SUPABASE_ORIGIN && url.pathname === "/rest/v1/strategies";
      let held = false;
      await page.route(slow, async (route) => {
        held = true;
        await new Promise((resolve) => setTimeout(resolve, 3_000));
        await route.fallback();
      });
      await go(page, `/strategies/${report.ids.strategyId}`);
      await settled(page);
      const skeleton = await isVisible(page.locator(".animate-pulse"), 2_500);
      ctx.detail.requestHeld = held;
      ctx.detail.skeletonSeen = skeleton;
      await visible(page.getByText(markers.strategyName), 30_000);
      await page.unroute(slow);
      if (!skeleton) ctx.warn("no skeleton was observed while the read was held");
    },
    { page },
  );

  await step(
    "backtest-validation",
    "/backtests/new shows the pinned validation messages",
    async (ctx) => {
      await go(page, "/backtests/new");
      await settled(page);
      await visible(page.getByRole("button", { name: "Run backtest" }));
      await quiet(page);
      await page.getByRole("button", { name: "Run backtest" }).click();
      const expectations = {
        "strategyId-error": "Choose which strategy you want to test.",
      };
      await visible(page.locator("#strategyId-error"));
      ctx.detail.focusAfterSubmit = await page.evaluate(() => document.activeElement?.id ?? null);
      await page.getByLabel("Starting balance (USD)").fill("0");
      await page.getByLabel("Risk per trade (%)").fill("150");
      await page.getByLabel("Test from").fill("2024-02-01");
      await page.getByLabel("Test until").fill("2024-01-01");
      await page.getByRole("button", { name: "Run backtest" }).click();
      Object.assign(expectations, {
        "initialCapital-error": "Starting balance must be more than zero.",
        "riskPerTradePct-error": "Risk per trade must be more than 0% and no more than 100%.",
      });
      ctx.detail.messages = {};
      const expectMessages = async (entries) => {
        for (const [id, expected] of Object.entries(entries)) {
          const locator = page.locator(`#${id}`);
          await visible(locator);
          const text = (await locator.innerText()).trim();
          ctx.detail.messages[id] = text;
          check(text === expected, `#${id} read "${text}", expected "${expected}"`);
        }
      };
      await expectMessages(expectations);
      // Pinned in backtestConfig.test.ts: the date rule runs only once every field-level
      // rule passes, so the end-before-start message appears only once the strategy,
      // capital and risk are all valid.
      check(
        !(await isVisible(page.locator("#periodEnd-error"), 500)),
        "the date rule ran while a field-level rule was failing",
      );
      await page.locator("#strategyId").click();
      await page.getByRole("option", { name: markers.strategyName }).click();
      await page.getByLabel("Starting balance (USD)").fill("10000");
      await page.getByLabel("Risk per trade (%)").fill("1");
      await page.getByRole("button", { name: "Run backtest" }).click();
      await expectMessages({
        "periodEnd-error": "The end date has to come after the start date.",
      });
      check(
        ctx.detail.focusAfterSubmit === "strategyId",
        "focus did not move to the first invalid field",
      );
    },
    { page },
  );

  await step(
    "backtest-submit",
    "Submit a valid backtest and record what happens",
    async (ctx) => {
      check(report.ids.strategyId, "no strategy");
      await go(page, `/backtests/new?strategyId=${report.ids.strategyId}`);
      await settled(page);
      await visible(page.locator("#strategyId").filter({ hasText: markers.strategyName }), 30_000);
      await page.getByLabel("Starting balance (USD)").fill("10000");
      await page.getByLabel("Risk per trade (%)").fill("1");
      await page.getByRole("button", { name: "Run backtest" }).click();
      const outcome = await Promise.race([
        page
          .waitForURL((url) => /^\/backtests\/[0-9a-f-]{36}$/.test(new URL(url).pathname), {
            timeout: 180_000,
          })
          .then(() => "completed"),
        page
          .getByRole("alert")
          .filter({ hasText: "This run did not happen" })
          .waitFor({ state: "visible", timeout: 180_000 })
          .then(() => "failed"),
      ]);
      ctx.detail.outcome = outcome;
      if (outcome === "completed") {
        report.ids.backtestId = pathOf(page).split("/")[2];
        fixtures.add("row:backtests", report.ids.backtestId, { via: report.ids.strategyId });
        return;
      }
      ctx.detail.message = redact(
        await page.getByRole("alert").filter({ hasText: "This run did not happen" }).innerText(),
      );
      ctx.warn(
        "The form handled the failure (alert shown, nothing saved), but no backtest ran. " +
          "Price data or the market-data Edge Function is likely unavailable on this project.",
      );
      // A row to point Bob at: inserted with Alice's own session, through RLS, and labelled.
      const { data, error } = await aliceApi
        .from("backtests")
        .insert({
          user_id: alice.id,
          strategy_id: report.ids.strategyId,
          instrument: "EUR/USD",
          timeframe: "H1",
          period_start: "2024-01-01",
          period_end: "2024-02-01",
          status: "complete",
          ai_summary: `${tag} seeded by the QA harness`,
        })
        .select("id")
        .single();
      if (error) throw new Error(`Could not seed a backtest as Alice: ${redact(error.message)}`);
      report.ids.backtestId = data.id;
      report.ids.backtestSeededViaApi = true;
      fixtures.add("row:backtests", data.id, { via: report.ids.strategyId });
      ctx.note("Seeded one backtest row through PostgREST as Alice for the cross-tenant checks.");
    },
    { page, tolerateConsoleErrors: true },
  );

  await step(
    "alert-create",
    "/alerts/new validates, then saves an alert",
    async (ctx) => {
      await go(page, "/alerts/new");
      await settled(page);
      await page.getByRole("button", { name: "Split into conditions" }).click();
      ctx.detail.emptyToast = await toast(page, /Describe the conditions in a sentence or two\./);
      await page
        .getByLabel("Describe the conditions")
        .fill("Price closes above the London session high and RSI is above 60");
      await page.getByRole("button", { name: "Split into conditions" }).click();
      await visible(page.getByText("Price closes above the London session high"));
      await page.getByLabel("Alert name").fill(markers.alertName);
      await page.getByRole("button", { name: "Save alert" }).click();
      ctx.detail.savedToast = await toast(page, /Alert saved/);
      await waitForPath(page, /^\/alerts$/);
      await visible(page.getByText(markers.alertName));
      const { data } = await aliceApi.from("alerts").select("id").eq("name", markers.alertName);
      check(data?.length === 1, "the saved alert was not found through the API");
      report.ids.alertId = data[0].id;
      fixtures.add("row:alerts", data[0].id, { marker: markers.alertName });
    },
    { page },
  );

  await step(
    "accounts-connect-search",
    "/accounts/connect with valid, invalid and missing ?from= / ?provider=",
    async (ctx) => {
      const cases = [
        { route: "/accounts/connect", keep: "" },
        { route: "/accounts/connect?from=onboarding", keep: "from=onboarding" },
        { route: "/accounts/connect?provider=binance", keep: "provider=binance", provider: true },
        {
          route: "/accounts/connect?from=onboarding&provider=binance",
          keep: "from=onboarding",
          provider: true,
          skip: true,
        },
        { route: "/accounts/connect?from=not-onboarding", drop: "from=" },
        { route: "/accounts/connect?from=123", drop: "from=" },
        { route: "/accounts/connect?provider=%7B%22a%22%3A1%7D", drop: "provider=" },
        {
          route: "/accounts/connect?provider=qa-no-such-provider",
          keep: "provider=qa-no-such-provider",
          unknown: true,
        },
      ];
      ctx.detail.cases = [];
      for (const item of cases) {
        const statuses = await go(page, item.route);
        await settled(page);
        await visible(page.getByText("Choose where you trade"), 20_000);
        await quiet(page);
        const search = decodeURIComponent(searchOf(page));
        const record = { route: item.route, statuses, finalSearch: search };
        if (item.keep) check(search.includes(item.keep), `${item.route}: lost ${item.keep}`);
        if (item.drop)
          check(!search.includes(item.drop), `${item.route}: kept the invalid ${item.drop}`);
        const listFailed = await isVisible(page.getByRole("alert"), 500);
        if (listFailed) {
          record.providerList = `failed: ${redact(await page.getByRole("alert").first().innerText())}`;
        }
        if (item.provider && !listFailed) {
          await visible(page.getByText(/What .+ will share/), 15_000);
          if (item.skip) await visible(page.getByRole("link", { name: "Skip for now" }));
          else await visible(page.getByRole("link", { name: "Cancel" }));
        }
        if (item.unknown)
          check(
            !(await isVisible(page.getByText(/will share/), 1_000)),
            "an unknown provider opened a panel",
          );
        ctx.detail.cases.push(record);
      }
      if (ctx.detail.cases.some((item) => item.providerList)) {
        ctx.warn(
          "The provider list did not load (integrations Edge Function); provider panels were not checked.",
        );
      }
    },
    { page, tolerateConsoleErrors: true },
  );

  await step(
    "accounts-oauth-errors",
    "/accounts/oauth error states (no real OAuth)",
    async (ctx) => {
      const failed = page.getByRole("alert").filter({ hasText: "That connection did not finish" });
      ctx.detail.cases = {};

      await go(page, "/accounts/oauth?error=access_denied");
      await visible(failed, 20_000);
      check(
        (await failed.innerText()).includes("access_denied"),
        "the provider's reason was not shown",
      );
      ctx.detail.cases.providerRejection = "shown";

      await go(page, "/accounts/oauth");
      await visible(failed, 20_000);
      await visible(
        page.getByText("That link was missing what is needed to finish the connection."),
      );
      ctx.detail.cases.missingParams = "shown";

      const payload = `<img src=x onerror="window.__qaXss=1">${tag}`;
      await go(page, `/accounts/oauth?error_description=${encodeURIComponent(payload)}`);
      await visible(failed, 20_000);
      check(
        (await failed.innerText()).includes(payload),
        "the description was not rendered as text",
      );
      check(
        !(await page.evaluate(() => "__qaXss" in window)),
        "the error description executed as markup",
      );
      check(
        (await failed.locator("img").count()) === 0,
        "the error description created an element",
      );
      ctx.detail.cases.markupInDescription = "rendered as text";

      await go(
        page,
        `/accounts/oauth?provider=coinbase&code=qabogus${runId}&state=qabogus${runId}`,
      );
      await visible(failed, 45_000);
      check(
        !/^\/accounts\/connections\//.test(pathOf(page)),
        "a bogus code reached a connection page",
      );
      ctx.detail.cases.bogusCode = redact(await failed.innerText()).slice(0, 300);
    },
    { page, tolerateConsoleErrors: true },
  );

  await step(
    "invalid-search-params",
    "Invalid search params are discarded, not a 500; unknown routes 404",
    async (ctx) => {
      ctx.detail.cases = [];
      for (const [route, ready, bad] of [
        ["/backtests/new?strategyId=%5B1%2C2%5D", "Run backtest", "strategyId"],
        ["/backtests/new?strategyId=123", "Run backtest", "strategyId=123"],
        ["/alerts/new?strategyId=%7B%7D", "Split into conditions", "strategyId"],
      ]) {
        const statuses = await go(page, route);
        await settled(page);
        await visible(page.getByRole("button", { name: ready }));
        check(!searchOf(page).includes(bad), `${route}: kept ${bad}`);
        ctx.detail.cases.push({ route, statuses, finalSearch: searchOf(page) });
      }
      const statuses = await page
        .goto(`${BASE}/qa-no-such-page-${runId}`, { waitUntil: "domcontentloaded" })
        .then((response) => response?.status());
      await visible(page.getByRole("heading", { name: "Page not found" }));
      ctx.detail.notFoundStatus = statuses;
    },
    { page, tolerateConsoleErrors: true },
  );

  await step(
    "journal-create",
    "/journal/new validates, then logs a trade",
    async (ctx) => {
      await go(page, "/journal/new");
      await settled(page);
      await page.getByRole("button", { name: "Save trade" }).click();
      ctx.detail.emptyToast = await toast(
        page,
        /Fill in the entry price, exit price and position size/,
      );
      await page.getByLabel("Entry price", { exact: true }).fill("1.1");
      await page.getByLabel("Exit price", { exact: true }).fill("1.2");
      await page.getByLabel("Position size (lots)").fill("1");
      await page.getByLabel("Notes").fill(markers.journalNotes);
      await page.getByRole("button", { name: "Save trade" }).click();
      ctx.detail.savedToast = await toast(page, /Trade logged/);
      await waitForPath(page, /^\/journal$/);
      const { data } = await aliceApi
        .from("journal_entries")
        .select("id")
        .eq("notes", markers.journalNotes);
      check(data?.length === 1, "the logged trade was not found through the API");
      report.ids.journalEntryId = data[0].id;
      fixtures.add("row:journal_entries", data[0].id, { marker: markers.journalNotes });
      await go(page, `/journal/${report.ids.journalEntryId}`);
      await settled(page);
      check(
        !(await isVisible(page.getByText("Trade not found"), 3_000)),
        "Alice cannot open her own trade",
      );
    },
    { page },
  );

  await step(
    "journal-image-attach",
    "Attach an image to the journal entry",
    async (ctx) => {
      check(report.ids.journalEntryId, "no journal entry");
      const inputs = await page.locator('input[type="file"]').count();
      await go(page, "/journal/new");
      await settled(page);
      const inputsOnNew = await page.locator('input[type="file"]').count();
      ctx.detail.fileInputs = { entryPage: inputs, newPage: inputsOnNew };
      const imagePath = `${alice.id}/${tag}/${randomUUID()}.png`;
      const png = tinyPng(20, 160, 90);
      if (inputs + inputsOnNew === 0) {
        ctx.warn(
          "This build renders no image attach control on /journal/new or /journal/$entryId; " +
            "the image was attached through the Storage API and PostgREST as Alice instead.",
        );
      }
      const upload = await aliceApi.storage
        .from("journal-images")
        .upload(imagePath, png, { contentType: "image/png", upsert: false });
      if (upload.error) throw new Error(`upload failed: ${redact(upload.error.message)}`);
      fixtures.add("object", imagePath);
      const { error } = await aliceApi.from("journal_entry_images").insert({
        entry_id: report.ids.journalEntryId,
        user_id: alice.id,
        storage_path: imagePath,
        caption: tag,
        byte_size: png.length,
        content_type: "image/png",
        width: 1,
        height: 1,
      });
      if (error) throw new Error(`attach row failed: ${redact(error.message)}`);
      const signed = await aliceApi.storage.from("journal-images").createSignedUrl(imagePath, 60);
      check(!signed.error && signed.data?.signedUrl, "Alice cannot sign her own image");
      report.ids.imagePath = imagePath;
    },
    { page },
  );

  await signupOtpStep(browser);

  return { context, page, nav };
}

async function bobFlow(browser, bob, bobApi, aliceApi) {
  const context = await newContext(browser, "bob");
  const page = await context.newPage();
  monitor(page, "bob");
  const aliceText = [
    markers.strategyName,
    markers.alertName,
    markers.journalNotes,
    markers.versionSummary,
  ];
  const leaks = (text) => aliceText.filter((marker) => text.includes(marker));

  await step(
    "bob-login",
    "Bob signs in",
    async () => {
      await login(page, bob);
    },
    { page },
  );

  await step(
    "cross-tenant-urls",
    "Bob opens Alice's URLs directly and sees none of her data",
    async (ctx) => {
      const { strategyId, backtestId, journalEntryId, alertId } = report.ids;
      const targets = [
        strategyId && [`/strategies/${strategyId}`, "Strategy not found"],
        strategyId && [`/strategies/${strategyId}/dna`, null],
        backtestId && [`/backtests/${backtestId}`, "Backtest not found"],
        backtestId && [`/backtests/${backtestId}/monte-carlo`, null],
        backtestId && [`/backtests/${backtestId}/stress-test`, null],
        journalEntryId && [`/journal/${journalEntryId}`, "Trade not found"],
        alertId && [`/alerts/${alertId}`, "Alert not found"],
        strategyId && [`/backtests/new?strategyId=${strategyId}`, null],
        strategyId && [`/alerts/new?strategyId=${strategyId}`, null],
      ].filter(Boolean);
      check(targets.length >= 4, "Alice's run did not produce enough ids to test against");
      ctx.detail.pages = [];
      for (const [route, notFound] of targets) {
        await go(page, route);
        await settled(page);
        let state = "rendered";
        if (notFound) {
          // Either answer withholds the data. "Not found" is the intended one; the error
          // state is what a detail service returning `undefined` produces under React
          // Query v5 ("Query data cannot be undefined"), and is reported as a defect.
          const outcome = page
            .getByText(notFound)
            .or(page.getByRole("heading", { name: /^Could not load/ }));
          await visible(outcome, 30_000);
          state = (await isVisible(page.getByText(notFound), 500)) ? "not-found" : "error-state";
        }
        await quiet(page);
        const found = leaks(await bodyText(page));
        ctx.detail.pages.push({
          route: route.replace(/[0-9a-f-]{36}/g, "<id>"),
          state,
          leaked: found.length,
        });
        if (state === "error-state") {
          ctx.warn(
            `${route.replace(/[0-9a-f-]{36}/g, "<id>")} showed the load-error state, not ` +
              `"${notFound}": its service returns undefined for a row RLS hides.`,
          );
        }
        check(found.length === 0, `${route} rendered Alice's data`);
      }
      await go(page, `/backtests/new?strategyId=${strategyId}`);
      await settled(page);
      await page.locator("#strategyId").click();
      const options = await page.getByRole("option").allInnerTexts();
      await page.keyboard.press("Escape");
      check(
        !options.some((option) => option.includes(markers.strategyName)),
        "Alice's strategy is offered to Bob",
      );
    },
    { page },
  );

  await step(
    "cross-tenant-lists",
    "Bob's own lists contain nothing of Alice's",
    async () => {
      for (const route of ["/strategies", "/backtests", "/journal", "/alerts", "/dashboard"]) {
        await go(page, route);
        await settled(page);
        await quiet(page);
        // Guards against a vacuous pass: a signed-out Bob would see no data anywhere.
        check(
          pathOf(page) === route,
          `${route} redirected to ${pathOf(page)}; Bob is not signed in`,
        );
        check(leaks(await bodyText(page)).length === 0, `${route} lists Alice's data`);
      }
    },
    { page },
  );

  await step(
    "cross-tenant-postgrest",
    "With Bob's session, PostgREST returns 0 of Alice's rows and changes none",
    async (ctx) => {
      const { strategyId, backtestId, journalEntryId, alertId } = report.ids;
      check(
        strategyId && journalEntryId,
        "Alice's run did not produce the strategy and journal ids to test against",
      );
      const reads = [
        ["strategies", "id", strategyId],
        ["strategy_versions", "strategy_id", strategyId],
        ["backtests", "id", backtestId],
        ["alerts", "id", alertId],
        ["journal_entries", "id", journalEntryId],
        ["journal_entry_images", "entry_id", journalEntryId],
        ["profiles", "id", report.users.alice?.id],
      ];
      ctx.detail.reads = {};
      for (const [table, column, value] of reads) {
        if (!value) continue;
        const { data, error } = await bobApi.from(table).select("*").eq(column, value);
        ctx.detail.reads[table] = error ? `error: ${redact(error.message)}` : data.length;
        check(
          !error ? data.length === 0 : true,
          `${table}: Bob read ${data?.length} of Alice's rows`,
        );
      }
      const renamed = await bobApi
        .from("strategies")
        .update({ name: `bob-was-here ${tag}` }, { count: "exact" })
        .eq("id", strategyId)
        .select("id");
      ctx.detail.update = {
        error: renamed.error ? redact(renamed.error.message) : null,
        rows: renamed.data?.length ?? 0,
      };
      const removed = await bobApi
        .from("journal_entries")
        .delete({ count: "exact" })
        .eq("id", journalEntryId)
        .select("id");
      ctx.detail.delete = {
        error: removed.error ? redact(removed.error.message) : null,
        rows: removed.data?.length ?? 0,
      };
      // 0018 revoked every privilege anon and authenticated held on broker_credentials:
      // the expected answer is insufficient_privilege (42501), or at worst zero rows.
      // An empty 200 would mean the grant is back.
      const credentials = await bobApi.from("broker_credentials").select("*").limit(1);
      ctx.detail.brokerCredentials = credentials.error
        ? { code: credentials.error.code, message: redact(credentials.error.message) }
        : { rows: credentials.data.length };
      check(
        credentials.error?.code === "42501" || (credentials.data ?? []).length === 0,
        "broker_credentials returned rows to an authenticated user",
      );
      if (!credentials.error) {
        ctx.warn("broker_credentials answered 200 with no rows; after 0018 expect 42501 instead.");
      }
      const planted = await bobApi.from("strategy_versions").insert({
        strategy_id: strategyId,
        user_id: report.users.bob.id,
        version: "99.0",
        change_summary: `bob ${tag}`,
        definition: {},
      });
      ctx.detail.plantVersion = planted.error
        ? `refused: ${redact(planted.error.message)}`
        : "ACCEPTED";
      if (!planted.error)
        fixtures.add("row:strategy_versions:bob", strategyId, { marker: `bob ${tag}` });

      const still = await aliceApi.from("strategies").select("name").eq("id", strategyId).single();
      const entry = await aliceApi.from("journal_entries").select("id").eq("id", journalEntryId);
      check(still.data?.name === markers.strategyName, "Alice's strategy was renamed by Bob");
      check(entry.data?.length === 1, "Alice's journal entry was deleted by Bob");
      check(planted.error, "Bob attached a version row to Alice's strategy");
    },
  );

  await step(
    "cross-tenant-storage",
    "With Bob's session, Alice's image cannot be signed or downloaded",
    async (ctx) => {
      check(report.ids.imagePath, "no image to test against");
      const signed = await bobApi.storage
        .from("journal-images")
        .createSignedUrl(report.ids.imagePath, 60);
      const downloaded = await bobApi.storage.from("journal-images").download(report.ids.imagePath);
      ctx.detail.sign = signed.error ? redact(signed.error.message) : "SIGNED";
      ctx.detail.download = downloaded.error ? redact(downloaded.error.message) : "DOWNLOADED";
      check(signed.error && !signed.data, "Bob signed Alice's image");
      check(downloaded.error && !downloaded.data, "Bob downloaded Alice's image");
    },
  );

  await context.close();
}

async function logoutStep(alice) {
  const { page } = alice;
  await step(
    "logout",
    "Sign out clears the session; protected routes redirect again",
    async (ctx) => {
      await go(page, "/dashboard");
      await settled(page);
      await page.getByRole("button", { name: "Account menu" }).click();
      await page.getByRole("menuitem", { name: "Sign out" }).click();
      // The menu navigates to "/", but AuthGate can redirect the still-mounted protected
      // page to /login first once the user is cleared. Either is signed out; record which.
      await waitForPath(page, /^\/(login)?$/);
      ctx.detail.landedOn = pathOf(page);
      const keys = await page.evaluate(() =>
        Object.keys(window.localStorage).filter((key) => /^sb-.*-auth-token$/.test(key)),
      );
      ctx.detail.authKeysLeft = keys.length;
      check(keys.length === 0, "a Supabase session is still stored after sign-out");
      await go(page, "/dashboard");
      await waitForPath(page, /^\/login$/);
      await page.reload({ waitUntil: "domcontentloaded" });
      await waitForPath(page, /^\/login$/);
    },
    { page },
  );
}

/** Optional: the real sign-up with an emailed code. Needs an inbox the operator controls. */
async function signupOtpStep(browser) {
  await step(
    "signup-otp-optional",
    "Sign up through the UI and confirm with the emailed 6-digit code",
    async (ctx) => {
      if (!config.otpInbox) {
        ctx.skip(
          "QA_OTP_INBOX not set. Staging sends a link template, not an OTP, and has no custom SMTP.",
        );
        return;
      }
      const codeFile = config.otpCodeFile || path.join(config.outDir, "otp-code.txt");
      rmSync(codeFile, { force: true });
      const context = await newContext(browser, "otp");
      const page = await context.newPage();
      monitor(page, "otp");
      try {
        await go(page, "/signup");
        await settled(page);
        await page.getByLabel("Email", { exact: true }).fill(config.otpInbox);
        await page.getByLabel("Password", { exact: true }).fill(randomPassword());
        const signup = page.waitForResponse(
          (response) => new URL(response.url()).pathname === "/auth/v1/signup",
          { timeout: 30_000 },
        );
        await page.getByRole("button", { name: "Create account", exact: true }).click();
        const answer = await signup;
        const body = await answer.json().catch(() => ({}));
        const userId = body?.id ?? body?.user?.id;
        if (userId) fixtures.add("user:otp", userId, { email: config.otpInbox });
        ctx.detail.signupStatus = answer.status();
        await visible(page.getByLabel("Confirmation code"), 20_000);
        console.log(
          `\n  OTP: paste the 6-digit code from ${config.otpInbox} into ${codeFile} (waiting ${config.otpWaitSeconds}s)\n`,
        );
        const deadline = Date.now() + config.otpWaitSeconds * 1000;
        let code = "";
        while (Date.now() < deadline && !/^\d{6}$/.test(code)) {
          await new Promise((resolve) => setTimeout(resolve, 2_000));
          if (existsSync(codeFile)) code = readFileSync(codeFile, "utf8").trim();
        }
        rmSync(codeFile, { force: true });
        check(
          /^\d{6}$/.test(code),
          "No 6-digit code arrived. If the email held a link, the confirmation template still uses {{ .ConfirmationURL }} instead of {{ .Token }}.",
        );
        await page.getByLabel("Confirmation code").fill(code);
        await page
          .getByRole("button", { name: /Confirm|Verify/ })
          .first()
          .click();
        await waitForPath(page, /^\/(onboarding|dashboard)$/, 30_000);
      } finally {
        await context.close();
      }
    },
  );
}

// ----------------------------------------------------------------- cleanup

async function cleanup(users, clients) {
  const result = { deleted: [], refused: [], errors: [], leftovers: [] };
  const note = (bucket, message) => result[bucket].push(redact(message));
  // Fresh sessions: Alice's browser sign-out revoked her earlier refresh tokens.
  const api = {};
  for (const user of Object.values(users)) {
    api[user.label] = await signedInClient(user).catch(() => clients[user.label]);
  }
  const aliceApi = api.alice;

  // Rows: re-read each one and delete it only while it still carries this run's tag.
  for (const [table, column] of [
    ["alerts", "name"],
    ["journal_entries", "notes"],
    ["strategies", "name"],
  ]) {
    for (const entry of fixtures.of(`row:${table}`)) {
      const { data } = await aliceApi
        .from(table)
        .select(`id, ${column}`)
        .eq("id", entry.id)
        .maybeSingle();
      if (!data) continue;
      if (!fixtures.owns(data[column])) {
        note("refused", `${table} ${entry.id}: no longer carries the run tag`);
        continue;
      }
      const { error } = await aliceApi
        .from(table)
        .delete()
        .eq("id", entry.id)
        .like(column, `%${tag}%`);
      if (error) note("errors", `${table}: ${error.message}`);
      else result.deleted.push(`${table}:${entry.id}`);
    }
  }
  // Seeded/UI backtests go with their strategy (on delete cascade); confirm.
  for (const entry of fixtures.of("row:backtests")) {
    const { data } = await aliceApi.from("backtests").select("id").eq("id", entry.id);
    if (data?.length) note("leftovers", `backtests:${entry.id}`);
  }
  // Objects: only keys carrying the run tag.
  const objects = fixtures.of("object").map((entry) => entry.id);
  const tagged = objects.filter((key) => fixtures.owns(key));
  for (const key of objects.filter((key) => !fixtures.owns(key)))
    note("refused", `object without the run tag: ${key}`);
  if (tagged.length) {
    const removed = await aliceApi.storage.from("journal-images").remove(tagged);
    if (removed.error) note("errors", `storage: ${removed.error.message}`);
    else result.deleted.push(...(removed.data ?? []).map((object) => `object:${object.name}`));
  }
  // Synthetic users last, each re-read and matched to this run before deletion.
  for (const entry of fixtures.of("user")) {
    if (!admin) break;
    const found = await admin.auth.admin.getUserById(entry.id);
    if (!isSyntheticEmailFor(runId, found.data.user?.email)) {
      note("refused", `user ${entry.id}: not this run's synthetic user`);
      continue;
    }
    const removed = await admin.auth.admin.deleteUser(entry.id);
    if (removed.error) note("errors", `user ${entry.label}: ${removed.error.message}`);
    else result.deleted.push(`user:${entry.label}`);
  }
  // The optional OTP user: only the exact inbox, only if created during this run.
  for (const entry of fixtures.of("user:otp")) {
    if (!admin) {
      note("leftovers", `OTP sign-up user ${entry.id} (no service key to delete it)`);
      continue;
    }
    const found = await admin.auth.admin.getUserById(entry.id);
    const user = found.data.user;
    if (!user || user.email !== config.otpInbox || new Date(user.created_at) < runStartedAt) {
      note("refused", `OTP user ${entry.id}: not created by this run`);
      continue;
    }
    const removed = await admin.auth.admin.deleteUser(entry.id);
    if (removed.error) note("errors", `OTP user: ${removed.error.message}`);
    else result.deleted.push("user:otp");
  }

  // Final sweep: nothing tagged with this run may remain.
  const checker = admin ?? aliceApi;
  for (const [table, column] of [
    ["strategies", "name"],
    ["alerts", "name"],
    ["journal_entries", "notes"],
    ["journal_entry_images", "caption"],
  ]) {
    const { data, error } = await checker.from(table).select("id").like(column, `%${tag}%`);
    if (error) note("errors", `sweep ${table}: ${error.message}`);
    else if (data.length) note("leftovers", `${table}: ${data.length} row(s) tagged ${tag}`);
  }
  if (aliceApi && users.alice?.id && !fixtures.of("user").length) {
    const { data } = await aliceApi.storage.from("journal-images").list(`${users.alice.id}/${tag}`);
    if (data?.length) note("leftovers", `${data.length} object(s) under ${tag}`);
  }
  if (admin) {
    for (const key of tagged) {
      const slash = key.lastIndexOf("/");
      const { data } = await admin.storage
        .from("journal-images")
        .list(key.slice(0, slash), { search: key.slice(slash + 1) });
      if (data?.some((object) => object.name === key.slice(slash + 1)))
        note("leftovers", `object ${key}`);
    }
    for (const entry of fixtures.of("user")) {
      const found = await admin.auth.admin.getUserById(entry.id);
      if (found.data.user) note("leftovers", `user ${entry.label}`);
    }
  }
  return result;
}

// ----------------------------------------------------------------- main

function evaluateConsole() {
  const hydration = report.console.filter((entry) => HYDRATION.test(entry.text));
  const unexpected = [];
  const known = new Set();
  for (const entry of report.console) {
    if (HYDRATION.test(entry.text)) continue;
    const rule = CONSOLE_ALLOW.find((candidate) => candidate.test(entry));
    if (rule?.known) known.add(rule.why);
    if (rule) entry.allowed = rule.why;
    else if (tolerantSteps.has(entry.step) && entry.kind !== "pageerror")
      entry.allowed = "expected during this step";
    else unexpected.push(entry);
  }
  return { hydration, unexpected, known: [...known] };
}

/**
 * Steps whose workflow needs an Edge Function. While staging has none deployed, their
 * outcome says nothing about the workflow: a pass may only mean an error state rendered,
 * and a failure may only mean the function is missing. They are reported as "blocked",
 * with the raw outcome kept in `detail.rawStatus`, and never count towards acceptance.
 */
const EDGE_DEPENDENCIES = {
  "backtest-submit": ["market-data"],
  "accounts-connect-search": ["integrations"],
  "accounts-oauth-errors": ["integrations"],
};
const DEPLOYED_FUNCTIONS = new Set(
  (env.QA_EDGE_FUNCTIONS ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter(Boolean),
);

function classifyEdgeDependentSteps() {
  const blocked = [];
  for (const entry of report.steps) {
    const needs = EDGE_DEPENDENCIES[entry.id];
    if (!needs) continue;
    const missing = needs.filter((name) => !DEPLOYED_FUNCTIONS.has(name));
    if (missing.length === 0 || entry.status === "blocked") continue;
    entry.detail.rawStatus = entry.status;
    entry.status = "blocked";
    entry.notes.push(
      `Needs Edge Function(s) ${missing.join(", ")}, not deployed on staging: not acceptance evidence.`,
    );
    blocked.push({ id: entry.id, needs: missing, rawStatus: entry.detail.rawStatus });
  }
  report.edgeFunctionGate = {
    deployedOnStaging: [...DEPLOYED_FUNCTIONS],
    blockedByMissingFunctions: blocked,
    testableNow: report.steps
      .filter((entry) => entry.status !== "blocked")
      .map((entry) => entry.id),
  };
}

function writeReport() {
  classifyEdgeDependentSteps();
  report.finishedAt = new Date().toISOString();
  const counts = {};
  for (const entry of report.steps) counts[entry.status] = (counts[entry.status] ?? 0) + 1;
  report.summary = { ...counts, total: report.steps.length };
  report.fixtures = fixtures.entries.map((entry) => ({ kind: entry.kind, id: entry.id }));
  if (fake) report.selfTestInventoryAfterCleanup = fake.inventory();
  const file = path.join(config.outDir, "report.json");
  writeFileSync(file, `${redact(JSON.stringify(report, null, 2))}\n`);
  return file;
}

let browser;
let exitCode = 0;
const users = {};
const clients = {};
let cleaned = false;

async function finish() {
  if (cleaned) return;
  cleaned = true;
  try {
    report.cleanup = await cleanup(users, clients);
    if (
      report.cleanup.errors.length ||
      report.cleanup.leftovers.length ||
      report.cleanup.refused.length
    ) {
      report.steps.push({
        id: "cleanup",
        title: "Cleanup removed every fixture of this run",
        status: "fail",
        notes: [],
        detail: report.cleanup,
      });
    } else {
      report.steps.push({
        id: "cleanup",
        title: "Cleanup removed every fixture of this run",
        status: "pass",
        notes: [],
        detail: { deleted: report.cleanup.deleted.length },
      });
    }
  } catch (error) {
    report.steps.push({
      id: "cleanup",
      title: "Cleanup",
      status: "fail",
      error: redact(error.message),
      notes: [],
      detail: {},
    });
  }
  await browser?.close().catch(() => undefined);
}

process.on("SIGINT", () => {
  console.error("\nInterrupted: cleaning up this run's fixtures…");
  finish().finally(() => {
    console.error(`Report: ${writeReport()}`);
    process.exit(130);
  });
});

console.log(`\nFortaFlow two-tenant QA :: ${report.mode}`);
console.log(
  `run ${runId} :: app ${report.previewHost} :: supabase ${report.supabaseHost} :: out ${config.outDir}\n`,
);

try {
  users.alice = await prepareUser("alice");
  users.bob = await prepareUser("bob");
  clients.alice = await signedInClient(users.alice);
  clients.bob = await signedInClient(users.bob);
  await ensureOnboarded(clients.alice, users.alice, "QA Alice");
  await ensureOnboarded(clients.bob, users.bob, "QA Bob");
  for (const [label, user] of Object.entries(users)) {
    report.users[label] = {
      id: user.id,
      synthetic: user.synthetic,
      email: user.synthetic
        ? user.email
        : `${user.email.split("@")[0].slice(0, 2)}…@${user.email.split("@")[1]}`,
    };
  }

  browser = await chromium.launch();
  const alice = await aliceFlow(browser, users.alice, clients.alice);
  await bobFlow(browser, users.bob, clients.bob, clients.alice);
  await logoutStep(alice);
  await alice.context.close();
} catch (error) {
  report.steps.push({
    id: "harness",
    title: "Harness ran to completion",
    status: "fail",
    error: redact(error?.stack ?? error),
    notes: [],
    detail: {},
  });
  console.error(`[FAIL] harness :: ${redact(error?.message ?? error)}`);
} finally {
  const { hydration, unexpected, known } = evaluateConsole();
  report.steps.push({
    id: "console-and-hydration",
    title: "No hydration errors; no console errors beyond the allow-list",
    // A known app defect keeps the run green but is never reported as a clean pass.
    status: hydration.length || unexpected.length ? "fail" : known.length ? "warn" : "pass",
    notes: known,
    detail: {
      hydrationErrors: hydration.length,
      unexpected: unexpected.slice(0, 20),
      allowed: report.console.length - hydration.length - unexpected.length,
    },
  });
  if (!SELF_TEST) {
    const stagingHost = new URL(config.supabaseUrl).host;
    report.steps.push({
      id: "app-backend",
      title: "The app under test talked to the staging Supabase project",
      status: report.supabaseHostsSeen.includes(stagingHost) ? "pass" : "fail",
      notes: report.supabaseHostsSeen.includes(stagingHost)
        ? []
        : ["No browser request reached the staging project: this build is not wired to staging."],
      detail: { expected: stagingHost, seen: report.supabaseHostsSeen },
    });
  }
  report.steps.push({
    id: "network-guard",
    title: "No request reached production or a non-staging Supabase project",
    status: report.blockedRequests.length ? "fail" : "pass",
    notes: [],
    detail: { blocked: report.blockedRequests, supabaseHostsSeen: report.supabaseHostsSeen },
  });
  await finish();
  const file = writeReport();
  const failed = report.steps.filter((entry) => entry.status === "fail");
  exitCode = failed.length ? 1 : 0;
  console.log(`\n${JSON.stringify(report.summary)}  report: ${file}`);
  if (failed.length) console.log(`failed: ${failed.map((entry) => entry.id).join(", ")}`);
  if (SELF_TEST)
    console.log("SELF-TEST ONLY: the backend was an in-memory fake. This is not QA evidence.");
}
process.exit(exitCode);
