/**
 * strategy-interpret — the model-assisted reading of a trader's written strategy, for the
 * text-first "Describe your strategy" mode (FFB-005, AC-SB-10..17).
 *
 * The model is an interpretation assistant, never the authority: its draft is narrowed to
 * the canonical vocabulary by chart-vision's `asDraft` (anything outside it is dropped and
 * reported), the browser then runs the deterministic validator and compiler over it, and
 * the trader reviews, answers and explicitly confirms. Model-proposed questions are
 * labelled as such. The prompt forbids inventing numbers; the client does not trust that
 * instruction alone — every number in a model-read draft that is not in the trader's
 * text, answers or chart observations becomes a review item the trader must accept as
 * theirs or edit (`modelNumberItems` in src/lib/strategy/draft.ts).
 *
 * Pure: no Deno, no network. index.ts supplies the API key and `fetch`.
 */
import { DRAFT_TOOL, asDraft, type DraftResult } from "../chart-vision/shared.ts";

/**
 * CORS by explicit allowlist, never "*". ALLOWED_ORIGINS is a comma-separated list of exact
 * origins (the stable Preview origin, a local dev origin). Fail closed: a browser request
 * whose Origin is not listed, or any browser request when the list is unset, gets no
 * Access-Control-Allow-Origin and is refused with 403. A request with no Origin header is a
 * server-to-server call; the gateway's JWT check still applies to it.
 */
export function corsFor(
  origin: string | null,
  allowedOrigins: string | undefined,
): { allowed: boolean; headers: Record<string, string> } {
  const base: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    Vary: "Origin",
  };
  if (origin === null) return { allowed: true, headers: base };
  const list = (allowedOrigins ?? "")
    .split(",")
    .map((o) => o.trim())
    .filter((o) => o !== "" && o !== "*");
  if (!list.includes(origin)) return { allowed: false, headers: base };
  return { allowed: true, headers: { ...base, "Access-Control-Allow-Origin": origin } };
}

export const LIMITS = {
  description: 8_000,
  answers: 30,
  answerText: 1_000,
  observations: 30,
  observationText: 300,
  questions: 8,
  questionText: 300,
  maxTokens: 2_048,
  requestMs: 60_000,
} as const;

export class InterpretError extends Error {
  readonly retryable: boolean;
  constructor(message: string, options: { retryable?: boolean } = {}) {
    super(message);
    this.retryable = options.retryable ?? false;
  }
}

export interface InterpretInput {
  /** The trader's own words, verbatim. */
  description: string;
  /** Earlier clarification exchanges, so a re-read does not ask them again. */
  answers: { question: string; answer: string }[];
  /** Observations from attachments that were actually interpreted (chart-vision). */
  observations: string[];
}

export interface ModelQuestion {
  topic: "Market" | "Entry" | "Exit" | "Risk";
  prompt: string;
  why: string;
}

export interface InterpretResult extends DraftResult {
  questions: ModelQuestion[];
  /**
   * Whether the model actually stated a valid timeframe. chart-vision's narrowing fills a
   * missing one with H1 (and says so in the reading); for text the browser must turn that
   * into an explicit assumption, never present it as the trader's choice.
   */
  timeframeStated: boolean;
}

function text(value: unknown, limit: number): string {
  return typeof value === "string" ? value.trim().slice(0, limit) : "";
}

/** Validates and bounds the request body. Throws InterpretError on anything unusable. */
export function asInput(body: Record<string, unknown>): InterpretInput {
  const description = text(body["description"], LIMITS.description);
  if (description.length < 12) {
    throw new InterpretError(
      "Describe the strategy in at least a sentence before asking for a reading.",
    );
  }
  const rawAnswers = Array.isArray(body["answers"]) ? body["answers"].slice(0, LIMITS.answers) : [];
  const answers = rawAnswers
    .map((a) => (a && typeof a === "object" ? (a as Record<string, unknown>) : {}))
    .map((a) => ({
      question: text(a["question"], LIMITS.answerText),
      answer: text(a["answer"], LIMITS.answerText),
    }))
    .filter((a) => a.question && a.answer);
  const rawObservations = Array.isArray(body["observations"]) ? body["observations"] : [];
  const observations = rawObservations
    .slice(0, LIMITS.observations)
    .map((o) => text(o, LIMITS.observationText))
    .filter(Boolean);
  return { description, answers, observations };
}

export const SYSTEM_PROMPT = `You are FortaFlow's strategy interpreter. A trader has described their trading strategy in their own words. Record what they actually said as a structured draft by calling the interpret_strategy tool exactly once. Never reply in prose.

Rules you must follow:
- Only record what the trader stated, in their text, their answers or the listed chart observations. Never invent an instrument, timeframe, indicator period, threshold, stop distance, target, risk percentage or session.
- If something a backtest needs is not stated, leave it out and ask about it in "questions". Ask only about what is genuinely missing or ambiguous for THIS strategy, at most 8 questions, never one already answered.
- Subjective words ("strong", "clean", "good volatility") are not rules. Ask what objectively defines them.
- If the text and a chart observation disagree, do not choose: ask which is right.
- Each question needs a short reason ("why") explaining what it changes.`;

export function renderPrompt(input: InterpretInput): string {
  const parts = [`The trader's description:\n"""\n${input.description}\n"""`];
  if (input.answers.length) {
    parts.push(
      "Clarifications already given (do not ask these again):\n" +
        input.answers.map((a, i) => `${i + 1}. Q: ${a.question}\n   A: ${a.answer}`).join("\n"),
    );
  }
  if (input.observations.length) {
    parts.push(
      "Observations from the trader's chart attachments (from a separate image reading; may be wrong):\n" +
        input.observations.map((o) => `- ${o}`).join("\n"),
    );
  }
  return parts.join("\n\n");
}

/** The chart reader's draft schema plus a questions list. One canonical shape. */
export const INTERPRET_TOOL = {
  name: "interpret_strategy",
  description:
    "Record the strategy the trader described as a structured draft, and the clarifying " +
    "questions that remain. Every field must be something the trader stated.",
  input_schema: {
    ...DRAFT_TOOL.input_schema,
    required: [...DRAFT_TOOL.input_schema.required, "questions"],
    properties: {
      ...DRAFT_TOOL.input_schema.properties,
      questions: {
        type: "array",
        maxItems: LIMITS.questions,
        items: {
          type: "object",
          additionalProperties: false,
          required: ["topic", "prompt", "why"],
          properties: {
            topic: { type: "string", enum: ["Market", "Entry", "Exit", "Risk"] },
            prompt: { type: "string" },
            why: { type: "string" },
          },
        },
      },
    },
  },
} as const;

/** Narrows the tool input: the draft through chart-vision's narrowing, questions bounded. */
export function asInterpretation(value: unknown): InterpretResult {
  const result = asDraft(value);
  const raw =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)["questions"]
      : undefined;
  const topics = ["Market", "Entry", "Exit", "Risk"] as const;
  const questions = (Array.isArray(raw) ? raw : [])
    .slice(0, LIMITS.questions)
    .map((q) => (q && typeof q === "object" ? (q as Record<string, unknown>) : {}))
    .map((q) => ({
      topic: (topics as readonly string[]).includes(q["topic"] as string)
        ? (q["topic"] as ModelQuestion["topic"])
        : "Entry",
      prompt: text(q["prompt"], LIMITS.questionText),
      why: text(q["why"], LIMITS.questionText),
    }))
    .filter((q) => q.prompt.length > 0);
  const rawTimeframe =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)["timeframe"]
      : undefined;
  const timeframeStated =
    typeof rawTimeframe === "string" &&
    ["M1", "M5", "M15", "M30", "H1", "H4", "D1", "W1"].includes(rawTimeframe);
  // chart-vision's narrowing names an unnamed draft "Chart strategy"; for a written
  // strategy that is a name nobody gave it. Left empty, the review asks the trader for one.
  const rawName =
    value && typeof value === "object" ? (value as Record<string, unknown>)["name"] : undefined;
  const named = typeof rawName === "string" && rawName.trim().length > 0;
  return {
    ...result,
    draft: named ? result.draft : { ...result.draft, name: "" },
    questions,
    timeframeStated,
  };
}

interface AnthropicResponse {
  content?: { type: string; name?: string; input?: unknown }[];
  stop_reason?: string;
  error?: { message?: string };
}

export const ANTHROPIC_URL = "https://api.anthropic.com/v1/messages";
export const ANTHROPIC_VERSION = "2023-06-01";

/** One model call. `fetchImpl` is injected so the whole path is testable offline. */
export async function interpret(
  apiKey: string,
  model: string,
  input: InterpretInput,
  fetchImpl: typeof fetch = fetch,
): Promise<InterpretResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LIMITS.requestMs);
  try {
    const response = await fetchImpl(ANTHROPIC_URL, {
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
        tools: [INTERPRET_TOOL],
        tool_choice: { type: "tool", name: INTERPRET_TOOL.name },
        messages: [{ role: "user", content: [{ type: "text", text: renderPrompt(input) }] }],
      }),
    });
    if (!response.ok) {
      const body = (await response.json().catch(() => null)) as AnthropicResponse | null;
      const detail = body?.error?.message ?? `HTTP ${response.status}`;
      if (response.status === 401 || response.status === 403) {
        throw new InterpretError(
          "The interpreter's API key was rejected; the deployment's ANTHROPIC_API_KEY needs checking.",
        );
      }
      if (response.status === 429 || response.status >= 500) {
        throw new InterpretError(
          `The model service is unavailable (${detail}). Try again shortly.`,
          { retryable: true },
        );
      }
      throw new InterpretError(`The model service refused the request: ${detail}`);
    }
    const body = (await response.json()) as AnthropicResponse;
    const call = (body.content ?? []).find(
      (b) => b.type === "tool_use" && b.name === INTERPRET_TOOL.name,
    );
    if (!call)
      throw new InterpretError("The model did not return a reading of the strategy.", {
        retryable: true,
      });
    const result = asInterpretation(call.input);
    if (body.stop_reason === "max_tokens") {
      result.dropped.push(
        "The model's answer was cut short at its length limit, so the reading may be incomplete.",
      );
    }
    return result;
  } catch (error) {
    if (error instanceof InterpretError) throw error;
    if ((error as Error).name === "AbortError") {
      throw new InterpretError("Reading the strategy took too long and was given up on.", {
        retryable: true,
      });
    }
    throw new InterpretError(`Could not reach the model service: ${(error as Error).message}`, {
      retryable: true,
    });
  } finally {
    clearTimeout(timer);
  }
}
