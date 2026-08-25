/**
 * Environment, crypto and response helpers for the connector function.
 *
 * Split from `index.ts` for the same reason `broker/shared.ts` is split from its
 * router: the token generation and hashing below are the security-critical part of
 * this function, and they are worth reading without a router around them.
 *
 * WHY THIS FUNCTION SENDS NO CORS HEADERS AT ALL
 * `integrations/index.ts` maintains an origin allow-list because a browser calls it
 * with the trader's own JWT. Nothing here is ever called from a browser: the caller
 * is a Python process on the trader's Windows machine holding a device token. Sending
 * no `Access-Control-Allow-Origin` means a page on any site — including ours — cannot
 * read a response from this function even if it somehow obtained a device token, so
 * the absence of these headers is a control rather than an omission.
 */

import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.112.3";

import { IntegrationError } from "../integrations/core/errors.ts";

/**
 * A required secret, or a message naming it.
 *
 * Same rationale as `requireEnv` in `broker/shared.ts`: deliberately not defaulted,
 * because a service-role key that silently became an empty string surfaces as a
 * PostgREST permission error and sends whoever is debugging it to the wrong place.
 */
export function requireEnv(name: string): string {
  const value = Deno.env.get(name);
  if (!value) {
    throw new IntegrationError(
      "unknown",
      `This server is missing ${name}. Set it under Edge Functions → Secrets in the Supabase dashboard, then try again.`,
      { retryable: false },
    );
  }
  return value;
}

export interface ConnectorConfig {
  supabaseUrl: string;
  serviceRoleKey: string;
}

export function readConfig(): ConnectorConfig {
  return {
    supabaseUrl: requireEnv("SUPABASE_URL"),
    serviceRoleKey: requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
  };
}

/**
 * The database handle every route uses.
 *
 * Service-role, therefore RLS-bypassing, therefore every query in this tree must
 * carry an explicit `user_id` predicate taken from the authenticated device row. See
 * the tenancy note in `auth.ts` — that rule is what stands in for RLS here.
 *
 * `SupabaseClient` rather than `ReturnType<typeof createClient>`, matching
 * `integrations/repo/db.ts`. The inferred form binds the *default* schema generic,
 * under which every table resolves to `never` and every `.insert()` in this tree is
 * a type error — the row is checked against `never[]` and nothing is assignable to
 * it. The bare exported type leaves the row shape open, which is what a repo that
 * builds `Record<string, unknown>` rows needs.
 */
export type Db = SupabaseClient;

export function serviceClient(config: ConnectorConfig): Db {
  return createClient(config.supabaseUrl, config.serviceRoleKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

/** A JSON response. No CORS headers, deliberately — see the module header. */
export function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/* ------------------------------------------------------------------ */
/* Secrets                                                             */
/* ------------------------------------------------------------------ */

/**
 * A fresh 256-bit device token, base64url, ~43 characters.
 *
 * `crypto.getRandomValues` is the CSPRNG; `Math.random` would be a predictable
 * token and is never acceptable here. 256 bits is chosen so that the SHA-256 at
 * rest has no shorter preimage than the token itself — which is the whole argument
 * for hashing these with SHA-256 rather than argon2 (plan §5): a 256-bit random
 * string has no dictionary to resist, so a slow KDF buys nothing.
 *
 * base64url rather than base64 because this value travels in an `Authorization`
 * header and in a Windows config file, and `+` and `/` survive neither reliably.
 *
 * THE RETURN VALUE OF THIS FUNCTION IS NEVER LOGGED. It is returned to the caller
 * of `pair` exactly once and otherwise only ever passed to `sha256Hex`.
 */
export function generateDeviceToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * SHA-256 of a secret, lowercase hex — the only form of a pairing code or a device
 * token that this system stores or compares.
 *
 * Both tables hold `code_hash` / `token_hash` and never the secret, so a database
 * dump does not yield a working credential. Lookup is by hash equality on an indexed
 * column: the plaintext is hashed once on arrival and the plaintext is then out of
 * scope. No code path stringifies, logs or returns the input.
 */
export async function sha256Hex(secret: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The bearer credential on a request, or "".
 *
 * Returns the raw token so the caller can hash it. Never logged by this function or
 * by its callers; `auth.ts` hashes it immediately and lets the plaintext fall out of
 * scope, and no error raised on any path in this tree includes it.
 */
export function readBearer(request: Request): string {
  const header = request.headers.get("authorization") ?? "";
  return header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
}

/* ------------------------------------------------------------------ */
/* Untrusted input                                                     */
/* ------------------------------------------------------------------ */

/** A non-empty string from an untrusted body, or null. */
export function asString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

/**
 * An identifier as text, whether it arrived as text or as a number.
 *
 * MetaTrader's Python API hands back logins, tickets, order ids and position ids as
 * integers, and every column they land in here is `text` — deliberately, because a
 * broker's login is an identifier rather than a quantity and nothing ever does
 * arithmetic on one. Coercing at the boundary is what stops `12345` and `"12345"`
 * becoming two rows with the same conflict key spelled two ways, which is the failure
 * this helper exists to prevent: the upsert would stop matching and the next sync
 * would insert duplicates alongside the originals.
 *
 * Non-integer numbers are rejected rather than rounded: a fractional ticket is a
 * mapping bug, and `String(1.5)` would bury it in a plausible-looking id.
 */
export function asText(value: unknown): string | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) ? String(value) : null;
  }
  return asString(value);
}

/** A finite number from an untrusted body, or null. Mirrors `broker/shared.ts`. */
export function asNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** An array of plain objects from an untrusted body. Anything else is empty. */
export function asRows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  return value.filter(
    (row): row is Record<string, unknown> =>
      row !== null && typeof row === "object" && !Array.isArray(row),
  );
}

/** A plain object from an untrusted body, or null. */
export function asObject(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}
