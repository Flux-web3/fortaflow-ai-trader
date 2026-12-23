/**
 * The MT5 connector ingest endpoint: HTTP in, HTTP out, and nothing else.
 *
 * A Windows connector runs on the trader's own PC, reads their installed MetaTrader 5
 * terminal read-only, and pushes what it finds here. It replaces a paid third-party
 * bridge. FortaFlow is read-only with respect to trading, and the design below is what
 * makes that a property of the protocol rather than a promise about our intentions.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * INVARIANT 1 — NO ROUTE IN THIS FUNCTION EVER RETURNS A COMMAND.
 *
 * Not an action, not a "please do X", not any field a connector could interpret as an
 * instruction. `pair` returns a token and the account identity the trader already
 * configured. `heartbeat` and `unpair` return the constant `{ ok: true }`. `ingest` returns counts
 * of what was stored. That is the complete vocabulary this server can speak to a
 * connector.
 *
 * The consequence is the point: a FortaFlow server that has been COMPLETELY
 * COMPROMISED — database, secrets, this source — still cannot make a connector place a
 * trade, because no message exists that would tell it to. The connector does not parse
 * a response for work to do, so there is no field to abuse, no schema to extend and no
 * bug to find. Protection by absence, which does not depend on the attacker's
 * capability or on ours.
 *
 * This is why adding a field to any response here is a change to the security model
 * and not a feature. If the connector ever needs to be told something, that is a
 * design conversation about giving up this guarantee, not a patch to a handler.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * INVARIANT 2 — TENANCY COMES FROM THE DEVICE ROW, NEVER FROM THE REQUEST BODY.
 *
 * `auth.ts` looks a device up by token hash and reads `user_id` and `connection_id` off
 * that row. Every write in this tree is stamped from those two values. A `user_id` in a
 * request body is IGNORED — not validated against the device row, not compared to it,
 * ignored. See the note in `auth.ts` for why a comparison would be weaker than an
 * omission.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * INVARIANT 3 — NO TOKEN OR PAIRING CODE IS EVER LOGGED OR RETURNED.
 *
 * Only SHA-256 hashes are stored and only hashes are compared. The logger below emits a
 * fixed set of fields and never the body, never a header and never an error's cause.
 * The one moment a secret leaves this server is the `deviceToken` in a successful
 * `pair` response, which is the entire purpose of that call.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * WHAT THIS FUNCTION CAN DO TO A TRADER'S DATA
 * It upserts `provider_accounts`, `provider_positions`, `provider_orders`,
 * `provider_executions` and `provider_sync_jobs`, and it deletes exactly one thing: the
 * position rows a complete push no longer lists, scoped to the device's own `user_id`
 * and to this connection's account. MetaTrader publishes no close event, so absence is
 * the only signal a position ended — `ingest.ts` argues the conditions in full. It is
 * named here because this header is where the blast radius of the endpoint is supposed
 * to be legible, and a delete that is not written down is one nobody audits.
 *
 * ────────────────────────────────────────────────────────────────────────────
 * WHY THIS IS A SEPARATE FUNCTION FROM `integrations`
 * That function runs with `verify_jwt = true` and `tests/architecture/wire-contract.test.ts`
 * pins it to exactly eleven actions. A connector holds a device token rather than a
 * user JWT, so it needs `verify_jwt = false` — which is a per-function setting. Adding a
 * connector action to `integrations` would mean either disabling JWT verification for
 * the trader's whole integration surface or teaching that router a second identity
 * model. A separate function with its own three actions is the smaller change and the
 * one whose blast radius is legible.
 */

import { badRequest, isIntegrationError, redact } from "../integrations/core/errors.ts";

import { json, readConfig, serviceClient } from "./shared.ts";
import { authenticateDevice } from "./auth.ts";
import { pairAction } from "./pair.ts";
import { heartbeatAction } from "./heartbeat.ts";
import { ingestAction } from "./ingest.ts";
import { noteRefused, recordUnpaired } from "./repo.ts";

/**
 * Every action. All of them are the connector telling the server something: none returns an
 * instruction, and `unpair` can only withdraw the caller's own access.
 */
const ACTIONS = ["pair", "heartbeat", "ingest", "unpair"] as const;

/**
 * Which status an `ErrorKind` is worth to a connector.
 *
 * The same table as `integrations/index.ts`, and the same reasoning, with one extra
 * constraint that matters more here, because the connector's retry rule is narrower
 * than "not 401". `client.py` sets `retryable = status >= 500 or status == 429`, and
 * `service.py` turns a non-retryable failure into an exit: 401 exits 2 (revoked, stop
 * and tell the trader), every other 4xx exits 1. So EVERY 4xx IN THIS TABLE IS
 * TERMINAL — it stops that connector until a human restarts it — and only 5xx and 429
 * are retried.
 *
 * That is why every transient condition maps to 5xx or 429 and none of them to a 4xx:
 * `timeout` 504, `network` 503, `providerDown` 503, `rateLimit` 429. Flattening a
 * database blip or an outage into any 4xx — not just 401 — would silently stop every
 * connector in the field and leave them stopped after the incident ended.
 *
 * The 4xx entries are the ones where retrying the identical request cannot succeed:
 * `badRequest` and `notSupported` mean the connector asked for something this build
 * does not do, `permission` means it may not, and `dataIntegrity` means the payload
 * cannot be stored as sent. Note that malformed rows never reach that last one —
 * `ingest-rows.ts` maps an unusable row to null and the response counts what was
 * accepted — so a 422 here is a protocol mismatch, which is correctly terminal.
 */
const STATUS: Record<string, number> = {
  auth: 401,
  permission: 403,
  notSupported: 400,
  badRequest: 400,
  dataIntegrity: 422,
  rateLimit: 429,
  timeout: 504,
  network: 503,
  providerDown: 503,
  unknown: 500,
};

/**
 * A structured log line, from a fixed set of fields.
 *
 * Deliberately not a general-purpose logger taking arbitrary extra data. This function
 * handles a device token on every request, and the way a token reaches a log is
 * somebody adding `body` or `headers` to a debug line. There is no parameter here that
 * accepts either. Messages are redacted on the way out regardless.
 */
function log(fields: Record<string, unknown>): void {
  console.log(JSON.stringify({ at: new Date().toISOString(), fn: "connector", ...fields }));
}

/**
 * The most a single push may weigh, in bytes.
 *
 * WHY THERE HAS TO BE ONE AT ALL
 * `readBody` runs before `authenticateDevice` — it has to, because the action name is
 * read out of the body and `pair` carries its credential there. So until this cap
 * existed, anyone who could reach the URL could make the isolate buffer a body of any
 * size in memory before a single check ran. That is a memory-exhaustion path open to an
 * unauthenticated caller, and it is the one §16 of the phase brief asks about.
 *
 * WHY SIXTEEN MEGABYTES AND NOT SOMETHING TIGHTER
 * The number has to sit above the largest honest push and far below the isolate's
 * memory. A sync sends one batch containing the account snapshot, open positions, and
 * every order and deal inside the history window — `DEFAULT_HISTORY_DAYS = 30` in
 * `connector/fortaflow_connector/config.py:55`, and a trader may raise it. At a few
 * hundred bytes of JSON per deal that is tens of thousands of fills before this is
 * reached, which no retail account produces in a month; an abusive body is orders of
 * magnitude larger still. Erring high is deliberate: the cost of being too generous is
 * that an attacker gets to buffer 16 MB, and the cost of being too mean is that a real
 * trader's sync fails permanently and for a reason they cannot see. Those are not
 * symmetric.
 *
 * The refusal is a `badRequest`, whose `retryable` is false
 * (`../integrations/core/errors.ts` RETRYABLE table). That matters more than the status
 * number: a payload over the cap will be over it again on the next attempt, so a
 * retryable error here would turn one oversized push into an endless loop of them.
 */
const MAX_BODY_BYTES = 16 * 1024 * 1024;

/** The refusal, in one place so the two checks below cannot word it differently. */
function tooLarge(): never {
  throw badRequest(
    `This push was larger than the ${MAX_BODY_BYTES / (1024 * 1024)} MB limit. ` +
      "Lower FORTAFLOW_HISTORY_DAYS in your connector configuration and start it again.",
  );
}

/**
 * A JSON body from a POST, refused past `MAX_BODY_BYTES`. Malformed JSON is a
 * `badRequest`, not a 500.
 *
 * WHY THE LENGTH IS CHECKED TWICE
 * `Content-Length` is the cheap check and it is the one that usually fires: it rejects
 * before a byte of the body is read. But it is a claim made by the caller, it is absent
 * under chunked transfer encoding, and a caller who wants to defeat it need only omit
 * it. So it is treated as an optimisation and never as the enforcement. The running
 * count over the stream is the enforcement, and it is what makes the guarantee true
 * regardless of what the headers said.
 *
 * `request.text()` cannot be used for this. It buffers the whole body before returning,
 * which is precisely the thing being bounded — by the time it resolves, the memory has
 * already been spent.
 */
async function readBody(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) tooLarge();

  const text = await readCappedText(request);
  if (text.trim() === "") return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw badRequest("The request body was not valid JSON.");
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw badRequest("The request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

/**
 * The body as text, abandoning the read the moment it exceeds the cap.
 *
 * The reader is cancelled rather than merely dropped on the way out, so the remaining
 * bytes are not left to arrive into a stream nobody is draining — the point of stopping
 * early is to stop paying for the rest of the transfer, and returning without
 * cancelling would give up most of that.
 *
 * Chunks are decoded incrementally with `stream: true` so that a multi-byte character
 * split across a chunk boundary is reassembled rather than turned into a replacement
 * character. Concatenating the bytes first and decoding once would also work, but it
 * would hold the payload twice at the moment of decoding.
 */
async function readCappedText(request: Request): Promise<string> {
  if (request.body === null) return "";

  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let bytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) tooLarge();
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    // Releasing the lock first keeps `cancel` from throwing on an already-finished
    // stream, which would replace a real error with a meaningless one.
    reader.releaseLock();
    await request.body.cancel().catch(() => undefined);
  }

  return text + decoder.decode();
}

/** The requested action, from the last path segment or from the body. */
function readAction(request: Request, body: Record<string, unknown>): string {
  const segments = new URL(request.url).pathname.split("/").filter((part) => part !== "");
  const last = segments.at(-1);
  if (last !== undefined && (ACTIONS as readonly string[]).includes(last)) return last;
  const fromBody = body["action"];
  return typeof fromBody === "string" ? fromBody.trim() : "";
}

/**
 * A thrown value as the response the connector gets.
 *
 * An error that is not an `IntegrationError` is never shown: an unexpected `TypeError`
 * describes our internals, and its message is one of the few strings in this process
 * that could have been built from request data.
 */
function errorResponse(error: unknown, requestId: string): Response {
  if (isIntegrationError(error)) {
    const status = STATUS[error.kind] ?? 500;
    log({ level: "warn", requestId, event: "error", kind: error.kind, status });
    return json(
      { error: { kind: error.kind, message: redact(error.message), retryable: error.retryable } },
      status,
    );
  }
  log({
    level: "error",
    requestId,
    event: "unhandled",
    detail: redact(error instanceof Error ? error.message : "non-error thrown"),
  });
  return json(
    {
      error: {
        kind: "unknown",
        message: "Something went wrong at our end. Nothing was changed, and this has been logged.",
        retryable: true,
      },
    },
    500,
  );
}

export async function handleRequest(request: Request): Promise<Response> {
  const requestId = crypto.randomUUID();

  try {
    // No OPTIONS branch, because there is no browser caller and therefore no preflight.
    // See the CORS note in `shared.ts`: this function sends no CORS headers at all.
    if (request.method !== "POST") {
      throw badRequest("This endpoint accepts POST only.");
    }

    const body = await readBody(request);
    const action = readAction(request, body);
    if (!(ACTIONS as readonly string[]).includes(action)) {
      throw badRequest(
        `"${action}" is not something this function does. It answers: ${ACTIONS.join(", ")}.`,
      );
    }

    const db = serviceClient(readConfig());

    // `pair` is the one route with no Authorization header: the pairing code in the
    // body IS the credential, and `pair.ts` validates it in four steps before it
    // writes anything. Every other route resolves a device first, and its tenancy
    // comes from that row.
    if (action === "pair") {
      const result = await pairAction(db, body);
      log({ level: "info", requestId, action, connectionId: result.connectionId, event: "paired" });
      return json(result, 200);
    }

    const device = await authenticateDevice(db, request, { allowRevoked: action === "unpair" });
    // Logged by device id, never by token. The id is a database key, not a credential:
    // it grants nothing on its own and it is what makes an incident traceable.
    log({ level: "info", requestId, action, deviceId: device.id, event: "authenticated" });

    if (action === "unpair") {
      await recordUnpaired(db, device);
      return json({ ok: true }, 200);
    }
    try {
      if (action === "heartbeat") return json(await heartbeatAction(db, device, body), 200);
      return json(await ingestAction(db, device, body), 200);
    } catch (error) {
      // Disconnected or retired while this request was running: this 401 is what stops it.
      if (isIntegrationError(error) && error.kind === "auth") await noteRefused(db, device);
      throw error;
    }
  } catch (error) {
    return errorResponse(error, requestId);
  }
}

Deno.serve(handleRequest);
