/**
 * Configuration for the vie-alerts function, read through an injected getter so it is
 * testable without Deno. FAIL CLOSED: every value that is a product or data-rights decision
 * is required and has no default. An unconfigured deployment refuses to evaluate and says
 * which setting is missing (by name, never by value).
 *
 *   VIE_ALERTS_ENABLED            "true" to run at all (kill switch; anything else = off)
 *   VIE_ALERTS_ENVIRONMENT        "local" | "staging" | "production"
 *   VIE_ALERTS_MIN_SAMPLES        integer >= 1: the approved minimum-sample rule
 *   VIE_ALERTS_SLOT_POLICY        "all_windows" | "same_slot": the approved slot rule
 *   VIE_ALERTS_MAX_LAG_SECONDS    integer 1..3600: the approved freshness limit
 *   VIE_ALERTS_ALERT_ENTITLEMENTS comma-separated entitlement ids whose terms grant "alert"
 *                                 (empty = no real data may alert; nothing is assumed)
 *   VIE_ALERTS_ALLOW_SYNTHETIC    "true" to evaluate synthetic rows; honoured ONLY when the
 *                                 environment is "local"
 *   VIE_ALERTS_RUN_SECRET         the scheduler's shared secret (header x-vie-alerts-secret)
 */
import type { SignalPolicy } from "./types.ts";

export type Env = (name: string) => string | undefined;

export type ConfigResult =
  | { ok: true; policy: SignalPolicy; environment: "local" | "staging" | "production" }
  | { ok: false; disabled: boolean; problems: string[] };

export function readConfig(env: Env): ConfigResult {
  if ((env("VIE_ALERTS_ENABLED") ?? "").trim() !== "true") {
    return { ok: false, disabled: true, problems: ['VIE_ALERTS_ENABLED is not "true"'] };
  }
  const problems: string[] = [];
  const environment = (env("VIE_ALERTS_ENVIRONMENT") ?? "").trim();
  if (!["local", "staging", "production"].includes(environment))
    problems.push("VIE_ALERTS_ENVIRONMENT must be local, staging or production");

  const int = (name: string, min: number, max: number): number => {
    const raw = (env(name) ?? "").trim();
    const n = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isInteger(n) || n < min || n > max) {
      problems.push(
        `${name} must be an integer from ${min} to ${max} (an approved policy value; there is no default)`,
      );
      return NaN;
    }
    return n;
  };
  const minSamples = int("VIE_ALERTS_MIN_SAMPLES", 1, 10_080);
  const maxLagSeconds = int("VIE_ALERTS_MAX_LAG_SECONDS", 1, 3600);
  const slot = (env("VIE_ALERTS_SLOT_POLICY") ?? "").trim();
  if (slot !== "all_windows" && slot !== "same_slot") {
    problems.push(
      "VIE_ALERTS_SLOT_POLICY must be all_windows or same_slot (an approved policy value; there is no default)",
    );
  }
  const entitlements = (env("VIE_ALERTS_ALERT_ENTITLEMENTS") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (entitlements.some((e) => !/^[A-Za-z0-9._:-]{1,128}$/.test(e)))
    problems.push("VIE_ALERTS_ALERT_ENTITLEMENTS has a malformed id");
  if (!(env("VIE_ALERTS_RUN_SECRET") ?? "").trim())
    problems.push("VIE_ALERTS_RUN_SECRET is not set");

  if (problems.length) return { ok: false, disabled: false, problems };
  const env_ = environment as "local" | "staging" | "production";
  return {
    ok: true,
    environment: env_,
    policy: {
      minSamples,
      maxLagMs: maxLagSeconds * 1000,
      slotPolicy: slot as SignalPolicy["slotPolicy"],
      alertEntitlements: entitlements,
      // Synthetic data can never alert outside a local stack, whatever the flag says.
      allowSynthetic:
        env_ === "local" && (env("VIE_ALERTS_ALLOW_SYNTHETIC") ?? "").trim() === "true",
    },
  };
}

export const SECRET_HEADER = "x-vie-alerts-secret";

const digest = async (v: string) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(v)));

/** Same contract as integrations' classifySchedulerCredential: hashed, constant-time, and an
 *  unset expected secret is a rejection, never an open door. */
export async function verifySecret(
  presented: string | null,
  expected: string | undefined,
): Promise<boolean> {
  const offered = (presented ?? "").trim();
  const secret = (expected ?? "").trim();
  if (!offered || !secret) return false;
  const [a, b] = await Promise.all([digest(offered), digest(secret)]);
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

export const ACTIONS = ["evaluate", "deliver", "tick", "purge"] as const;
export type Action = (typeof ACTIONS)[number];
