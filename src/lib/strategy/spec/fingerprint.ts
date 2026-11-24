/**
 * A stable fingerprint of a spec: SHA-256 over canonical JSON (object keys sorted, arrays
 * kept in order). Two specs with the same meaning-bearing content and different key order
 * hash identically; any change to a rule, parameter, timeframe or risk value changes it.
 */
import { sha256 } from "@noble/hashes/sha2";
import type { StrategySpec } from "./types";

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function specFingerprint(spec: StrategySpec): string {
  const bytes = new TextEncoder().encode(canonicalJson(spec));
  return Array.from(sha256(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}
