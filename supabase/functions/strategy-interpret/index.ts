/**
 * strategy-interpret — HTTP entry point. JWT-verified at the gateway (the default; no
 * config.toml exception). Reads ANTHROPIC_API_KEY / ANTHROPIC_MODEL like chart-vision.
 * Without a key it answers `configured: false`, and the browser says so and falls back to
 * the labelled keyword parser — it never implies the text was read by a model.
 */
import { cors, json } from "../chart-vision/shared.ts";
import { asInput, interpret, InterpretError } from "./shared.ts";

const DEFAULT_MODEL = "claude-sonnet-5";

async function handle(request: Request): Promise<Response> {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  if (!apiKey) {
    return json({
      configured: false,
      reason:
        "Strategy reading is not connected to a model on this deployment (no ANTHROPIC_API_KEY).",
    });
  }
  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const input = asInput(body);
  const model = Deno.env.get("ANTHROPIC_MODEL") || DEFAULT_MODEL;
  const result = await interpret(apiKey, model, input);
  return json({ configured: true, model, ...result });
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (request.method !== "POST") return json({ error: "Use POST." }, 405);
  try {
    return await handle(request);
  } catch (error) {
    const known = error instanceof InterpretError;
    const message = known
      ? error.message
      : `Something went wrong reading that strategy: ${(error as Error).message}`;
    const retryable = known && error.retryable;
    return json({ error: message, retryable }, retryable ? 202 : 400);
  }
});
