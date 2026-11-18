/**
 * Safety rails shared by the staging QA tooling:
 *   - tests/integration/storage-ownership.test.ts (Bun)
 *   - scripts/qa/two-tenant-browser-qa.mjs (Node + Playwright)
 *
 * Everything here is pure and makes no network call, so it can run — and refuse —
 * before a client is created.
 *
 * 1. PRODUCTION GUARD. The production Supabase ref and the production app aliases are
 *    named below and nowhere else. Any URL or key that points at them stops the run.
 *    A key is checked by decoding the `ref` claim of a legacy JWT key; the new
 *    `sb_publishable_` / `sb_secret_` keys carry no ref, so for those the URL check is
 *    the guard. Error messages name the variable, never its value.
 *
 * 2. FIXTURE REGISTRY. Every user, row and object a run creates carries the run id —
 *    users as `qa+<runId>-<label>@example.test`, rows with `qa-<runId>` in a text
 *    column, objects with `qa-<runId>` in the object key — and cleanup deletes only
 *    what was registered AND still carries that run id when re-read. Data that does
 *    not match is reported and left alone; cleanup never deletes by pattern alone.
 */

import { randomBytes } from "node:crypto";
import { assertPreviewHostShape, PRODUCTION_APP_HOSTS } from "./vercel-preflight.mjs";

export { PRODUCTION_APP_HOSTS };

export const PRODUCTION_SUPABASE_REF = "mviixxdgkwjbkqnsozkr";

/**
 * The one hosted project these tools may touch. The guard is an allow-list: a Supabase URL
 * must be this project or a local address (the self-test's fake). Refusing production by
 * name alone would let through anything nobody thought to list — a custom domain, a new
 * project, a typo that happens to resolve.
 */
export const STAGING_SUPABASE_REF = "zmcuxkxtlnxqyigsxhdk";

const LOCAL_HOSTS = Object.freeze(["localhost", "127.0.0.1", "[::1]"]);

/** Reserved, non-routable (RFC 2606/6761): mail to it cannot be delivered anywhere. */
export const SYNTHETIC_EMAIL_DOMAIN = "example.test";

export class ProductionTargetError extends Error {
  constructor(message) {
    super(`REFUSING TO RUN: ${message}`);
    this.name = "ProductionTargetError";
  }
}

function jwtRef(key) {
  const payload = typeof key === "string" ? key.split(".")[1] : undefined;
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return typeof claims.ref === "string" ? claims.ref : null;
  } catch {
    return null;
  }
}

function hostOf(name, value) {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    throw new ProductionTargetError(`${name} is not a valid URL.`);
  }
}

/**
 * Throw unless every Supabase setting points away from production.
 *
 * @param {{ url?: string, keys?: Record<string, string | undefined> }} config
 *   `url` is the Supabase URL; `keys` maps env var NAMES to key values.
 */
export function assertNotProductionSupabase({ url, keys = {} }) {
  if (url) {
    if (url.toLowerCase().includes(PRODUCTION_SUPABASE_REF)) {
      throw new ProductionTargetError(
        "the Supabase URL names the PRODUCTION project ref. These tools run against staging only.",
      );
    }
    const host = hostOf("The Supabase URL", url);
    if (!LOCAL_HOSTS.includes(host) && host !== `${STAGING_SUPABASE_REF}.supabase.co`) {
      throw new ProductionTargetError(
        `the Supabase URL is not the staging project (${STAGING_SUPABASE_REF}) or a local ` +
          "address. These tools run against staging only.",
      );
    }
  }
  for (const [name, value] of Object.entries(keys)) {
    if (!value) continue;
    if (value.includes(PRODUCTION_SUPABASE_REF) || jwtRef(value) === PRODUCTION_SUPABASE_REF) {
      throw new ProductionTargetError(`${name} belongs to the PRODUCTION project.`);
    }
    const ref = jwtRef(value);
    if (ref && ref !== STAGING_SUPABASE_REF) {
      throw new ProductionTargetError(
        `${name} was issued for a different project than staging (${STAGING_SUPABASE_REF}).`,
      );
    }
  }
}

/**
 * Static app-host check (no network): a `fortaflow-ai-trader-*-flux-build.vercel.app`
 * deployment host that is not a production alias, or a local dev server when
 * `allowLocal`. This alone does not authorise a browser run against a deployment: a unique
 * production URL has the same shape as a Preview. The harness also requires
 * `verifyPreviewDeployment` (vercel-preflight.mjs), which reads the deployment's target,
 * repository, branch and commit from Vercel.
 */
export function assertNotProductionApp(name, value, { allowLocal = true } = {}) {
  if (String(value).toLowerCase().includes(PRODUCTION_SUPABASE_REF)) {
    throw new ProductionTargetError(`${name} names the PRODUCTION Supabase project.`);
  }
  assertPreviewHostShape(name, value, { allowLocal });
}

/** Lowercase alphanumerics only, so it is safe in emails, keys and LIKE patterns. */
export function newRunId() {
  const stamp = new Date()
    .toISOString()
    .replace(/[-:TZ.]/g, "")
    .slice(0, 14);
  return `r${stamp}${randomBytes(3).toString("hex")}`;
}

/** The tag every fixture of a run carries. */
export const runTag = (runId) => `qa-${runId}`;

export function syntheticEmail(runId, label) {
  return `qa+${runId}-${label}@${SYNTHETIC_EMAIL_DOMAIN}`;
}

export function isSyntheticEmailFor(runId, email) {
  return (
    typeof email === "string" &&
    email.startsWith(`qa+${runId}-`) &&
    email.endsWith(`@${SYNTHETIC_EMAIL_DOMAIN}`)
  );
}

/** A random password that satisfies any sensible policy. Never print it. */
export function randomPassword() {
  return `${randomBytes(24).toString("base64url")}aA1!`;
}

/**
 * Collects what a run created. `kind` is free text ("user", "row:strategies",
 * "object:journal-images"); `tag` is the string that must still contain the run tag
 * when the fixture is re-read before deletion.
 */
export function createFixtureRegistry(runId) {
  const tag = runTag(runId);
  const entries = [];
  return {
    runId,
    tag,
    entries,
    add(kind, id, details = {}) {
      entries.push({ kind, id, ...details });
    },
    of(kind) {
      return entries.filter((entry) => entry.kind === kind);
    },
    /** True only when `value` carries this run's tag (or synthetic email). */
    owns(value) {
      return (
        typeof value === "string" && (value.includes(tag) || isSyntheticEmailFor(runId, value))
      );
    },
  };
}

const SECRET_PATTERNS = [
  /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g,
  /sb_(?:secret|publishable)_[\w-]+/g,
  /([?&](?:token|access_token|refresh_token|apikey)=)[^&\s"']+/gi,
  /(_vercel_jwt=)[^;\s"']+/g,
  /(x-vercel-protection-bypass[:=]\s*)[^\s,"']+/gi,
];

/** Remove anything shaped like a token, key or bypass cookie from a string. */
export function redact(text) {
  let out = String(text ?? "");
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, (match, prefix) =>
      typeof prefix === "string" && match.startsWith(prefix) ? `${prefix}[redacted]` : "[redacted]",
    );
  }
  return out;
}
