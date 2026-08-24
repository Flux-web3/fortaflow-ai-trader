/**
 * Untrusted JSON into typed values, once, for every handler.
 *
 * WHY THIS IS A FILE AND NOT SIX PRIVATE HELPERS PER HANDLER
 * Every action reads a `connectionId` and most read an `accountId`, and each one of
 * those is a uuid arriving from a browser. Written per handler, the checks drift: one
 * trims and another does not, one refuses an empty string and another passes it through
 * to a `where` clause where PostgREST turns `id=eq.` into a 400 that reads like a bug in
 * the database layer. Worse, the *message* drifts, and these messages are shown to a
 * trader — `The request needs a "connectionId".` is the whole of what they will see.
 *
 * WHAT THESE DO NOT DO
 * They do not check that a connection exists, or that it belongs to the caller. That is
 * `loadConnection` in `runtime.ts`, deliberately separate: this file establishes that a
 * value is a string, and only a database read scoped to the caller can establish that it
 * is *their* string. Conflating the two produces a validator that looks authoritative and
 * enforces nothing about tenancy.
 *
 * Everything here throws `badRequest`, which `index.ts` maps to a 400. None of it throws
 * bare `Error`: an unexpected throw is reported to the trader as "something went wrong at
 * our end", which is the wrong sentence for a mistyped field.
 */

import { badRequest } from "../core/errors.ts";
import type { Environment } from "../core/types.ts";

/** A required string field, trimmed, or a `badRequest` naming it. */
export function requireString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw badRequest(`The request needs a "${field}".`);
  }
  return value.trim();
}

/**
 * An optional string field, trimmed, or undefined.
 *
 * Absent and empty collapse to the same answer on purpose. A form that submits an
 * untouched optional input sends `""`, and a handler that treated that as "the trader
 * chose an empty label" would store one — so `label: ""` and no label at all mean the
 * same thing here, and the caller's `??` fallback runs for both.
 *
 * A value of the wrong *type* is still refused. `{"label": 42}` is a caller bug, not an
 * omission, and silently ignoring it is how a field stops working with nothing to show.
 */
export function optionalString(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw badRequest(`The "${field}" must be text.`);
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * An optional boolean field.
 *
 * Refuses `"true"`. A string that looks like a boolean is a caller that forgot to
 * serialise, and the one flag this is used for is `purge` on `disconnect` — where
 * accepting a truthy string means a request that meant nothing deletes a trader's
 * journal. The check costs a line; the failure is not recoverable.
 */
export function optionalBoolean(body: Record<string, unknown>, field: string): boolean | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "boolean") throw badRequest(`The "${field}" must be true or false.`);
  return value;
}

/**
 * An optional positive integer, clamped to a ceiling.
 *
 * The ceiling is not politeness. `run-jobs` takes a `max` from the browser and each job
 * it claims is a full provider backfill; an unbounded value would let one request claim
 * every queued job in the deployment, hold a lease on all of them, and then be killed by
 * the wall clock — leaving every one of them locked until the lease expires.
 */
export function optionalCount(
  body: Record<string, unknown>,
  field: string,
  ceiling: number,
): number | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed < 1) {
    throw badRequest(`The "${field}" must be a whole number of at least 1.`);
  }
  return Math.min(parsed, ceiling);
}

/**
 * The `credentials` object, checked to be flat strings.
 *
 * Checked rather than cast because this is the one place untrusted input becomes the
 * `Credentials` every adapter reads: a nested object here would reach an HMAC as
 * `[object Object]` and be signed, and the resulting "signature invalid" would be blamed
 * on the signing code rather than on the request that caused it.
 *
 * The field name is not in the error message for the value — `The credential "apiSecret"
 * must be text.` names the key, and the key is a field name from a descriptor, not a
 * secret. The *value* never appears in a message thrown from here.
 */
export function requireCredentials(body: Record<string, unknown>): Record<string, string> {
  const raw = body["credentials"];
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw badRequest(`The request needs a "credentials" object.`);
  }
  const credentials: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") {
      throw badRequest(`The credential "${key}" must be text.`);
    }
    credentials[key] = value;
  }
  return credentials;
}

/**
 * The optional `options` object — non-secret per-connection settings.
 *
 * Separate from `credentials` because they are stored differently: options go in a plain
 * `provider_connections.options` column and credentials go through envelope encryption.
 * A provider that accepted a secret as an option would have it stored in plaintext, so
 * the two are never merged, and a descriptor's `AuthField` decides which list a field
 * belongs in.
 */
export function optionalOptions(body: Record<string, unknown>): Record<string, string> | undefined {
  const raw = body["options"];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw badRequest(`The "options" must be an object.`);
  }
  const options: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== "string") throw badRequest(`The option "${key}" must be text.`);
    options[key] = value;
  }
  return options;
}

/** The requested environment, defaulting to `live` and refusing anything unknown. */
export function readEnvironment(body: Record<string, unknown>): Environment {
  const value = body["environment"];
  if (value === undefined) return "live";
  if (value === "live" || value === "demo" || value === "sandbox") return value;
  throw badRequest(`"${String(value)}" is not an environment this provider has.`);
}

/**
 * An optional array of strings, each trimmed and non-empty.
 *
 * Used for `scope` on `sync`, where the members are capability names. It deliberately
 * does not check them *against* the capability list: which capabilities are legitimate
 * depends on the account being synced, and the intersection happens in `defaultScope`
 * where both the descriptor and the account row are in hand. Rejecting an unknown name
 * here would either duplicate that logic or be wrong for one provider.
 */
export function optionalStrings(
  body: Record<string, unknown>,
  field: string,
): string[] | undefined {
  const value = body[field];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw badRequest(`The "${field}" must be a list.`);
  const items: string[] = [];
  for (const entry of value) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw badRequest(`Every entry in "${field}" must be a non-empty piece of text.`);
    }
    items.push(entry.trim());
  }
  return items;
}
