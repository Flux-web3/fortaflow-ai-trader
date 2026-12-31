/**
 * strategy-interpret — HTTP entry point, for signed-in people only (_shared/caller.ts). Reads ANTHROPIC_API_KEY / ANTHROPIC_MODEL like chart-vision.
 * Without a key it answers `configured: false`, and the browser says so and falls back to
 * the labelled keyword parser — it never implies the text was read by a model.
 * CORS: exact-origin allowlist from ALLOWED_ORIGINS (corsFor), never "*".
 */
import { callerOf } from "../_shared/caller.ts";
import { requestLog } from "../_shared/log.ts";
import { asInput, corsFor, interpret, InterpretError } from "./shared.ts";

const DEFAULT_MODEL = "claude-sonnet-5";

function json(body: unknown, headers: Record<string, string>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json" },
  });
}

async function handle(request: Request, headers: Record<string, string>): Promise<Response> {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) {
    return json(
      {
        configured: false,
        reason:
          "Strategy reading is not connected to a model on this deployment (no ANTHROPIC_API_KEY).",
      },
      headers,
    );
  }
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const input = asInput(body);
  const model = Deno.env.get("ANTHROPIC_MODEL") || DEFAULT_MODEL;
  const result = await interpret(apiKey, model, input);
  return json({ configured: true, model, ...result }, headers);
}

Deno.serve(async (request) => {
  const { allowed, headers } = corsFor(
    request.headers.get("Origin"),
    Deno.env.get("ALLOWED_ORIGINS"),
  );
  if (!allowed)
    return json({ error: "This origin is not allowed to call strategy-interpret." }, headers, 403);
  if (request.method === "OPTIONS") return new Response("ok", { headers });
  if (request.method !== "POST") return json({ error: "Use POST." }, headers, 405);
  const log = requestLog("strategy-interpret");
  const caller = await callerOf(request);
  if (caller.userId === null) {
    log.done(caller.status === 202 ? "retryable" : "refused", { reason: caller.reason });
    return json(caller.body, headers, caller.status);
  }
  try {
    const response = await handle(request, headers);
    log.done("ok");
    return response;
  } catch (error) {
    const known = error instanceof InterpretError;
    // The message never echoes model output or the request body: only the classified reason.
    const message = known ? error.message : "Something went wrong reading that strategy.";
    const retryable = known && error.retryable;
    if (known) log.done(retryable ? "retryable" : "refused", { reason: "known" });
    else log.unexpected(error);
    return json({ error: message, retryable }, headers, retryable ? 202 : 400);
  }
});
