/**
 * Chart vision — turn a screenshot of a chart into a structured strategy draft.
 *
 * WHAT PROBLEM IT SOLVES
 * The builder's other entry point is `aiService.parseStrategy`, which is keyword
 * matching over typed prose: it recognises a fixed list of instruments, an RSI
 * threshold, a volume phrase and a session name. Traders do not describe setups in
 * that vocabulary. They have the setup on a screen already, annotated, and the
 * shortest honest path from that to a testable strategy is to read the picture.
 *
 * WHY IT RETURNS A DRAFT AND WRITES NOTHING
 * There is no database client in this file — no createClient, no service-role key, no
 * auth.getUser(). The draft goes back to the browser and the browser saves it through
 * the RLS-scoped client it already has, on the same screen where the trader reviews and
 * edits it. That is not only simpler; it removes the question of whether the `sub`
 * claim read below is trustworthy enough to write against, because nothing here writes.
 * The trader's review before saving is also what keeps the feature honest: a model
 * reading a chart is guessing more than a model reading statistics, and the draft is
 * explicitly a proposal.
 *
 * WHY IT IS A FUNCTION AT ALL
 * The Anthropic key, same as coach. It cannot go in the bundle — anything the browser
 * can read, every visitor can read — and this is the only place in the request path
 * that can hold it.
 *
 * HOW IT DIFFERS FROM COACH
 * Three things, all of them load-bearing: the user turn is an array of content blocks
 * with the image first, the answer is forced through a tool call rather than parsed out
 * of prose, and the fetch has a deadline. See shared.ts for the tool and the prompt.
 */

import {
  asDraft,
  asImage,
  asNote,
  type ChartImage,
  ChartVisionError,
  cors,
  type DraftResult,
  DRAFT_TOOL,
  json,
  LIMITS,
  renderPrompt,
  SYSTEM_PROMPT,
} from "./shared.ts";

import { requestLog } from "../_shared/log.ts";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MODEL = "claude-sonnet-5";

/* ------------------------------------------------------------------ */
/* Per-account throttle                                               */
/* ------------------------------------------------------------------ */

/**
 * A ceiling on how fast one account can spend money here.
 *
 * In memory, and therefore per instance: Supabase runs several, and they recycle, so a
 * determined caller gets more than WINDOW_MAX. That is understood and accepted — this
 * is not a security control, it is a backstop against the realistic accident, which is
 * a drag-and-drop handler that fires twice per drop, or a retry loop on a slow call.
 * A durable limit belongs in Postgres with the rest of the per-account state.
 *
 * WHY IT IS TIGHTER THAN COACH'S 30-PER-10-MINUTES
 * The fixed cost of one call here is around 2,800 input tokens before the image — the
 * system prompt carries the whole spelling catalog and the tool schema carries every
 * enum — and a full-width screenshot adds well over a thousand more on top. Coach's
 * whole request is often smaller than this one's preamble. It is also a slower, more
 * deliberate action: nobody reads six charts a minute. Six per five minutes is generous
 * for the real use — upload, read the draft, adjust it, upload the next one — and an
 * order of magnitude cheaper to have got wrong.
 */
const WINDOW_MS = 300_000;
const WINDOW_MAX = 6;
const hits = new Map<string, number[]>();

function throttle(userId: string, now: number): void {
  const recent = (hits.get(userId) ?? []).filter((at) => now - at < WINDOW_MS);
  if (recent.length >= WINDOW_MAX) {
    throw new ChartVisionError(
      "That is a lot of charts in a short window. Give it a few minutes and try again.",
      { retryable: true },
    );
  }
  recent.push(now);
  hits.set(userId, recent);

  // Bounded cleanup, so a busy instance does not accumulate one array per account that
  // ever called it. Cheap, and only when the map is already large.
  if (hits.size > 500) {
    for (const [key, times] of hits) {
      if (!times.some((at) => now - at < WINDOW_MS)) hits.delete(key);
    }
  }
}

/**
 * The account making the request, from the already-verified JWT.
 *
 * Not verified again here. Supabase checks the signature at the gateway before this
 * code runs — `verify_jwt` is on by default and supabase/config.toml has no
 * `[functions.*]` block turning it off — so by the time the token reaches us its claims
 * are trustworthy and re-doing the cryptography would only add latency. The `sub` claim
 * is read for one purpose, a throttle key, and nothing downstream of it touches the
 * database, so a caller who could forge it would gain the ability to read a few more
 * charts. That is not the attack anyone is worried about.
 */
function accountFrom(request: Request): string {
  const token = request.headers.get("Authorization")?.replace(/^Bearer\s+/i, "") ?? "";
  const payload = token.split(".")[1];
  if (!payload) return "anonymous";
  try {
    const normalised = payload.replace(/-/g, "+").replace(/_/g, "/");
    const decoded = JSON.parse(
      atob(normalised.padEnd(Math.ceil(normalised.length / 4) * 4, "=")),
    ) as {
      sub?: unknown;
    };
    return typeof decoded.sub === "string" && decoded.sub ? decoded.sub : "anonymous";
  } catch {
    return "anonymous";
  }
}

/* ------------------------------------------------------------------ */
/* The model call                                                      */
/* ------------------------------------------------------------------ */

interface AnthropicBlock {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
}

interface AnthropicResponse {
  content?: AnthropicBlock[];
  stop_reason?: string;
  error?: { type?: string; message?: string };
}

/**
 * Send the image, get the draft back.
 *
 * THE TWO SHAPES THAT DIFFER FROM COACH
 * The user turn is an array of content blocks, image first and text second. Order is
 * not cosmetic: the API's own guidance is that a question placed after an image is
 * answered better than the same question placed before it. Coach's `asHistory`
 * normaliser cannot be reused for any of this — it requires `content` to be a string
 * and drops the turn otherwise, which is correct for a chat and wrong here.
 *
 * And `tool_choice` forces `draft_strategy`, so the reply is a tool_use block whose
 * `input` is the draft. The text blocks, if any, are ignored: with a forced tool the
 * model has nothing to say in prose that the trader needs, and reading text here is how
 * you end up with two sources of truth for one answer.
 */
async function read(
  apiKey: string,
  model: string,
  image: ChartImage,
  note: string,
): Promise<DraftResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LIMITS.requestMs);

  // The deadline spans the body read as well as the fetch, which is the reason for one
  // wide try rather than coach's narrow one around the fetch alone. `fetch` resolves as
  // soon as the response headers land, so a timeout that stops there leaves the slow
  // case — a connection that opens and then stalls mid-body — exactly as hung as having
  // no timeout at all.
  try {
    const response = await fetch(ANTHROPIC_URL, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: LIMITS.maxTokens,
        system: SYSTEM_PROMPT,
        tools: [DRAFT_TOOL],
        tool_choice: { type: "tool", name: DRAFT_TOOL.name },
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                source: { type: "base64", media_type: image.mediaType, data: image.data },
              },
              { type: "text", text: renderPrompt(note) },
            ],
          },
        ],
      }),
    });

    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as AnthropicResponse | null;
      const detail = body?.error?.message ?? `HTTP ${response.status}`;

      // Same split as coach: 401/403 and the rest of the 4xx family are configuration
      // or request mistakes and will not fix themselves; 429 and 5xx are worth
      // retrying. Saying which is which is the difference between the trader waiting
      // usefully and the trader waiting pointlessly.
      if (response.status === 401 || response.status === 403) {
        throw new ChartVisionError(
          "The chart reader's API key was rejected. Whoever set up this deployment needs " +
            "to check the ANTHROPIC_API_KEY secret.",
        );
      }
      if (response.status === 429) {
        throw new ChartVisionError(
          "The model service is rate-limiting requests. Try again in a minute.",
          { retryable: true },
        );
      }
      if (response.status >= 500) {
        throw new ChartVisionError(
          `The model service is having trouble (${detail}). Try again shortly.`,
          { retryable: true },
        );
      }
      throw new ChartVisionError(`The model service refused the chart: ${detail}`);
    }

    const body = (await response.json()) as AnthropicResponse;
    const call = (body.content ?? []).find(
      (block) => block.type === "tool_use" && block.name === DRAFT_TOOL.name,
    );

    if (!call) {
      // With a forced tool_choice this should not happen, so the stop reason is the
      // useful part of the message rather than decoration — "refusal" and "max_tokens"
      // are different problems and only one of them is worth retrying.
      const reason = body.stop_reason ? ` (stopped: ${body.stop_reason})` : "";
      throw new ChartVisionError(
        `The model did not return a strategy for that image${reason}. Try a clearer or ` +
          "more tightly cropped screenshot.",
      );
    }

    const result = asDraft(call.input);

    // A tool call cut off at the token limit still arrives, with whatever fields it had
    // finished. Saying so beats letting a half-read chart pass for a complete one.
    if (body.stop_reason === "max_tokens") {
      result.dropped.push(
        "The model's answer was cut short at its length limit, so the draft may be missing rules.",
      );
    }

    return result;
  } catch (error) {
    if (error instanceof ChartVisionError) throw error;
    if ((error as Error).name === "AbortError") {
      throw new ChartVisionError(
        `Reading that chart took longer than ${Math.round(LIMITS.requestMs / 1000)} seconds and ` +
          "was given up on. A smaller screenshot usually reads faster.",
        { retryable: true },
      );
    }
    throw new ChartVisionError(
      `Could not reach the model service: ${(error as Error).message}. Try again shortly.`,
      { retryable: true },
    );
  } finally {
    clearTimeout(timer);
  }
}

/* ------------------------------------------------------------------ */
/* Handler                                                             */
/* ------------------------------------------------------------------ */

async function handle(request: Request): Promise<Response> {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");

  // A 200 rather than an error, because an unset key is a deployment state and not a
  // failure of the trader's request. The client can then offer the typed-description
  // route, which needs no key, instead of showing a red toast for something the trader
  // cannot act on.
  if (!apiKey) {
    return json({
      configured: false,
      reason:
        "Chart reading is not connected to a model yet. This deployment has no " +
        "ANTHROPIC_API_KEY set.",
    });
  }

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;

  // Validated before the throttle is charged: a malformed request costs nothing to
  // reject and should not use up one of the account's six slots.
  const image = asImage(body["image"]);
  const note = asNote(body["note"]);

  throttle(accountFrom(request), Date.now());

  const result = await read(apiKey, Deno.env.get("ANTHROPIC_MODEL") || DEFAULT_MODEL, image, note);

  return json({
    configured: true,
    // Derived here rather than asked of the model, so it describes what actually
    // survived narrowing rather than what the model believed it had produced. A draft
    // with no entry conditions is not a strategy, and the client should show the reading
    // instead of loading an empty builder.
    usable: result.draft.entryConditions.length > 0,
    draft: result.draft,
    reading: result.reading,
    dropped: result.dropped,
  });
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (request.method !== "POST") return json({ error: "Use POST." }, 405);

  const log = requestLog("chart-vision");
  try {
    const response = await handle(request);
    log.done("ok");
    return response;
  } catch (error) {
    const known = error instanceof ChartVisionError;
    const message = known
      ? error.message
      : "Something went wrong reading that chart. Try again shortly.";
    const retryable = known && error.retryable;
    if (known) log.done(retryable ? "retryable" : "refused", { reason: "known" });
    else log.unexpected(error);
    // Same contract as coach, the broker and market-data functions: 202 plus a
    // `retryable` flag in the body, because supabase-js hands the caller a parsed body
    // and not a status code.
    return json({ error: message, retryable }, retryable ? 202 : 400);
  }
});
