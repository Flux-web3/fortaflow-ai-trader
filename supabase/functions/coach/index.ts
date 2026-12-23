/**
 * The trading coach — a real model call over statistics this app computed itself.
 *
 * WHAT IT REPLACED
 * `aiService.analyze()` returned one hardcoded paragraph about the London session
 * for every question anyone asked, in a chat window, under the label "Forta AI".
 * That is the worst place in the product to fake an answer: a trader typing a
 * question about their own account has every reason to believe the reply describes
 * their own account.
 *
 * WHY THE STATISTICS ARE BUILT BY THE CLIENT AND POSTED IN
 * The analysis code already exists in src/lib/analysis and src/lib/backtest, it is
 * the same code the dashboard and the result pages render, and re-implementing it in
 * Deno would guarantee the two drift — at which point the coach and the charts would
 * disagree about the trader's own numbers. Trusting the caller's figures is not a
 * security hole either: row-level security means a caller can only ever read their
 * own rows, so a caller who posts fabricated statistics has fabricated them for
 * themselves and nobody else.
 *
 * WHY IT IS A FUNCTION AT ALL
 * The Anthropic key. It cannot go in the bundle — anything the browser can read,
 * every visitor can read — and this is the only place in the request path that can
 * hold it.
 */

import {
  type CoachContext,
  type CoachTurn,
  CoachError,
  cors,
  json,
  LIMITS,
  renderContext,
  type StatBlock,
  SYSTEM_PROMPT,
} from "./shared.ts";

import { requestLog } from "../_shared/log.ts";

const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const DEFAULT_MODEL = "claude-sonnet-5";

/* ------------------------------------------------------------------ */
/* Request validation                                                  */
/* ------------------------------------------------------------------ */

function asStatBlock(value: unknown): StatBlock | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (typeof raw["title"] !== "string" || !raw["title"]) return null;

  const block: StatBlock = { title: raw["title"] };
  if (typeof raw["note"] === "string" && raw["note"]) block.note = raw["note"];

  if (Array.isArray(raw["lines"])) {
    block.lines = raw["lines"].flatMap((line) => {
      if (!line || typeof line !== "object") return [];
      const pair = line as Record<string, unknown>;
      return typeof pair["label"] === "string" && typeof pair["value"] === "string"
        ? [{ label: pair["label"], value: pair["value"] }]
        : [];
    });
  }

  const rows = raw["rows"];
  if (rows && typeof rows === "object") {
    const table = rows as Record<string, unknown>;
    const columns = Array.isArray(table["columns"])
      ? table["columns"].filter((c): c is string => typeof c === "string")
      : [];
    const data = Array.isArray(table["data"])
      ? table["data"].flatMap((row) =>
          Array.isArray(row) ? [row.map((cell) => String(cell))] : [],
        )
      : [];
    if (columns.length) block.rows = { columns, data };
  }

  return block;
}

function asContext(value: unknown): CoachContext {
  const raw = (value ?? {}) as Record<string, unknown>;
  const scope = (raw["scope"] ?? {}) as Record<string, unknown>;
  const count = (key: string) => {
    const n = Number(scope[key]);
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : 0;
  };
  return {
    scope: {
      strategies: count("strategies"),
      backtests: count("backtests"),
      journalEntries: count("journalEntries"),
    },
    blocks: Array.isArray(raw["blocks"])
      ? raw["blocks"].flatMap((block) => {
          const parsed = asStatBlock(block);
          return parsed ? [parsed] : [];
        })
      : [],
  };
}

function asHistory(value: unknown): CoachTurn[] {
  if (!Array.isArray(value)) return [];
  const turns = value.flatMap<CoachTurn>((turn) => {
    if (!turn || typeof turn !== "object") return [];
    const raw = turn as Record<string, unknown>;
    const role = raw["role"];
    const content = raw["content"];
    // Compared against the literals rather than narrowed by them: `!==` does not
    // narrow an `unknown`, so the role is re-stated on the way out.
    if ((role !== "user" && role !== "assistant") || typeof content !== "string") return [];
    const trimmed = content.trim().slice(0, LIMITS.question);
    return trimmed ? [{ role: role as CoachTurn["role"], content: trimmed }] : [];
  });

  // Keep the most recent turns and drop the oldest. A conversation that has run long
  // enough to hit the cap has almost certainly moved on from where it started.
  const recent = turns.slice(-LIMITS.history);

  // The Messages API requires the first message to be from the user and roles to
  // alternate. Dropping a leading assistant turn is the one fix needed for the
  // common case — the chat opens with an assistant greeting.
  while (recent.length && recent[0]!.role === "assistant") recent.shift();
  return recent;
}

/* ------------------------------------------------------------------ */
/* Per-account throttle                                               */
/* ------------------------------------------------------------------ */

/**
 * A ceiling on how fast one account can spend money here.
 *
 * In memory, and therefore per instance: Supabase runs several, and they recycle, so
 * a determined caller gets more than WINDOW_MAX. That is understood and accepted —
 * this is not a security control, it is a backstop against the realistic accident,
 * which is a component that re-asks on every render and turns one mistake into a
 * four-figure bill overnight. A durable limit belongs in Postgres with the rest of
 * the per-account state, and is worth adding when there is billing to attach it to.
 */
const WINDOW_MS = 600_000;
const WINDOW_MAX = 30;
const hits = new Map<string, number[]>();

function throttle(userId: string, now: number): void {
  const recent = (hits.get(userId) ?? []).filter((at) => now - at < WINDOW_MS);
  if (recent.length >= WINDOW_MAX) {
    throw new CoachError(
      "That is a lot of questions in a short window. Give it a few minutes and ask again.",
      { retryable: true },
    );
  }
  recent.push(now);
  hits.set(userId, recent);

  // Bounded cleanup, so a busy instance does not accumulate one array per account
  // that ever called it. Cheap, and only when the map is already large.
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
 * code runs, so by the time the token reaches us its claims are trustworthy and
 * re-doing the cryptography would only add latency. The `sub` claim is read for one
 * purpose — a throttle key — and a caller who could forge it would gain the ability
 * to ask a few more questions, which is not the attack anyone is worried about.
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

interface AnthropicResponse {
  content?: { type?: string; text?: string }[];
  stop_reason?: string;
  error?: { type?: string; message?: string };
}

async function ask(
  apiKey: string,
  model: string,
  context: CoachContext,
  history: CoachTurn[],
  question: string,
): Promise<string> {
  // The statistics ride on the final user turn rather than in the system prompt so
  // that a long conversation re-reads current figures on every turn. Pinning them
  // into the system prompt would freeze whatever was true when the chat opened, and
  // the trader may well have run a backtest since.
  const messages = [
    ...history,
    {
      role: "user" as const,
      content:
        `<statistics>\n${renderContext(context)}\n</statistics>\n\n` +
        `Trader's question: ${question}`,
    },
  ];

  let response: Response;
  try {
    response = await fetch(ANTHROPIC_URL, {
      method: "POST",
      headers: {
        "x-api-key": apiKey,
        "anthropic-version": ANTHROPIC_VERSION,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model,
        max_tokens: LIMITS.maxTokens,
        system: SYSTEM_PROMPT,
        messages,
      }),
    });
  } catch (error) {
    throw new CoachError(
      `Could not reach the model service: ${(error as Error).message}. Try again shortly.`,
      { retryable: true },
    );
  }

  if (!response.ok) {
    const body = (await response.json().catch(() => null)) as AnthropicResponse | null;
    const detail = body?.error?.message ?? `HTTP ${response.status}`;

    // 401 and 400 are configuration mistakes and will not fix themselves; 429 and
    // 5xx are worth retrying. Saying which is which is the difference between the
    // trader waiting usefully and the trader waiting pointlessly.
    if (response.status === 401 || response.status === 403) {
      throw new CoachError(
        "The coach's API key was rejected. Whoever set up this deployment needs to check " +
          "the ANTHROPIC_API_KEY secret.",
      );
    }
    if (response.status === 429) {
      throw new CoachError("The model service is rate-limiting requests. Try again in a minute.", {
        retryable: true,
      });
    }
    if (response.status >= 500) {
      throw new CoachError(`The model service is having trouble (${detail}). Try again shortly.`, {
        retryable: true,
      });
    }
    throw new CoachError(`The model service refused the request: ${detail}`);
  }

  const body = (await response.json()) as AnthropicResponse;
  const text = (body.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text!.trim())
    .join("\n\n")
    .trim();

  if (!text)
    throw new CoachError("The model returned an empty answer. Try rephrasing the question.");

  // Worth saying rather than hiding: a truncated answer that stops mid-sentence
  // otherwise reads as the coach losing its train of thought.
  return body.stop_reason === "max_tokens"
    ? `${text}\n\n(Answer cut short at its length limit.)`
    : text;
}

/* ------------------------------------------------------------------ */
/* Handler                                                             */
/* ------------------------------------------------------------------ */

async function handle(request: Request): Promise<Response> {
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");

  // A 200 rather than an error, because an unset key is a deployment state and not a
  // failure of the trader's request. The client renders their real figures and says
  // plainly that the interpretation needs a key — which is a useful screen, whereas
  // a red error toast is not.
  if (!apiKey) {
    return json({
      configured: false,
      reason:
        "The coach is not connected to a model yet. This deployment has no ANTHROPIC_API_KEY set.",
    });
  }

  const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const question = typeof body["question"] === "string" ? body["question"].trim() : "";
  if (!question) throw new CoachError("No question was given.");
  if (question.length > LIMITS.question) {
    throw new CoachError(
      `That question is ${question.length} characters. Keep it under ${LIMITS.question}.`,
    );
  }

  const rawContext = body["context"];
  if (JSON.stringify(rawContext ?? {}).length > LIMITS.contextBytes) {
    throw new CoachError("The statistics bundle is too large to send to the model.");
  }

  throttle(accountFrom(request), Date.now());

  const answer = await ask(
    apiKey,
    Deno.env.get("ANTHROPIC_MODEL") || DEFAULT_MODEL,
    asContext(rawContext),
    asHistory(body["history"]),
    question,
  );

  return json({ configured: true, answer });
}

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (request.method !== "POST") return json({ error: "Use POST." }, 405);

  const log = requestLog("coach");
  try {
    const response = await handle(request);
    log.done("ok");
    return response;
  } catch (error) {
    const known = error instanceof CoachError;
    const message = known
      ? error.message
      : "Something went wrong asking the coach. Try again shortly.";
    const retryable = known && error.retryable;
    if (known) log.done(retryable ? "retryable" : "refused", { reason: "known" });
    else log.unexpected(error);
    // Same contract as the broker and market-data functions: 202 plus a `retryable`
    // flag in the body, because supabase-js hands the caller a parsed body and not a
    // status code.
    return json({ error: message, retryable }, retryable ? 202 : 400);
  }
});
