/**
 * strategy-interpret (text-first mode's model interpreter), tested offline.
 *
 * MOCK: every model response here comes from a stub `fetch`. These tests prove the
 * function's contract — input bounds, narrowing to the canonical vocabulary, error
 * classification, prompt content — not that a real model reads strategies well. No live
 * model call has been made: the hosted function is not deployed and no key is available.
 */
import { describe, expect, test } from "bun:test";
import {
  corsFor,
  asInput,
  interpret,
  InterpretError,
  renderPrompt,
  SYSTEM_PROMPT,
} from "../../supabase/functions/strategy-interpret/shared.ts";

const input = asInput({
  description: "I trade XAUUSD in London. Enter long when RSI(14) crosses above 30.",
  answers: [{ question: "Which timeframe?", answer: "1 hour" }],
  observations: ["A horizontal line is drawn at the Asian session low"],
});

function stubFetch(
  status: number,
  body: unknown,
  seen: { request?: Record<string, unknown> } = {},
) {
  return (async (_url: string, init: RequestInit) => {
    seen.request = JSON.parse(String(init.body)) as Record<string, unknown>;
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

const toolUse = (input: Record<string, unknown>) => ({
  stop_reason: "tool_use",
  content: [{ type: "tool_use", name: "interpret_strategy", input }],
});

const modelDraft = {
  name: "London RSI",
  description: "RSI cross in London",
  market: "Metals",
  instruments: ["XAU/USD"],
  timeframe: "H1",
  entryConditions: [
    {
      id: "a",
      category: "indicator",
      subject: "RSI(14)",
      operator: "crosses_above",
      value: "30",
      join: "IF",
    },
    {
      id: "b",
      category: "indicator",
      subject: "Momentum",
      operator: "teleports",
      value: "?",
      join: "AND",
    },
  ],
  exitConditions: [],
  riskNotes: [],
  reading: { observed: [], undetermined: ["stop"], confidence: 0.4 },
  questions: [
    { topic: "Risk", prompt: "Where is your stop?", why: "Size depends on it." },
    { topic: "Nonsense", prompt: "Which timeframe?", why: "x" },
    { topic: "Exit", prompt: "", why: "empty prompts are dropped" },
  ],
};

describe("strategy-interpret input", () => {
  test("refuses a description shorter than a sentence", () => {
    expect(() => asInput({ description: "buy" })).toThrow(InterpretError);
  });

  test("bounds every list and drops malformed answers", () => {
    const parsed = asInput({
      description: "x".repeat(20_000),
      answers: [...Array(50)]
        .map(() => ({ question: "q", answer: "a" }))
        .concat([{ question: "", answer: "a" }]),
      observations: [42, "ok"],
    });
    expect(parsed.description.length).toBe(8_000);
    expect(parsed.answers.length).toBe(30);
    expect(parsed.observations).toEqual(["ok"]);
  });

  test("the prompt forbids invention and lists answers as already asked", () => {
    expect(SYSTEM_PROMPT).toMatch(/Never invent/);
    const prompt = renderPrompt(input);
    expect(prompt).toContain("do not ask these again");
    expect(prompt).toContain("Asian session low");
    expect(prompt).toContain(input.description);
  });
});

describe("strategy-interpret model call (MOCK responses)", () => {
  test("narrows the draft to the canonical vocabulary and bounds the questions", async () => {
    const seen: { request?: Record<string, unknown> } = {};
    const result = await interpret(
      "key",
      "model-x",
      input,
      stubFetch(200, toolUse(modelDraft), seen),
    );
    expect(seen.request?.["tool_choice"]).toEqual({ type: "tool", name: "interpret_strategy" });
    expect(result.draft.entryConditions.map((c) => c.subject)).toEqual(["RSI(14)"]);
    expect(result.dropped.length).toBeGreaterThan(0);
    expect(result.questions.map((q) => q.topic)).toEqual(["Risk", "Entry"]);
    expect(result.questions.every((q) => q.prompt.length > 0)).toBe(true);
  });

  test("a rejected key is a non-retryable error; rate limits and outages are retryable", async () => {
    await expect(
      interpret("k", "m", input, stubFetch(401, { error: { message: "bad key" } })),
    ).rejects.toMatchObject({ retryable: false });
    await expect(interpret("k", "m", input, stubFetch(429, {}))).rejects.toMatchObject({
      retryable: true,
    });
    await expect(interpret("k", "m", input, stubFetch(503, {}))).rejects.toMatchObject({
      retryable: true,
    });
  });

  test("a response without the tool call is an error, never an empty success", async () => {
    await expect(
      interpret("k", "m", input, stubFetch(200, { content: [{ type: "text" }] })),
    ).rejects.toThrow(/did not return/);
  });

  test("a truncated answer is disclosed", async () => {
    const body = { ...toolUse(modelDraft), stop_reason: "max_tokens" };
    const result = await interpret("k", "m", input, stubFetch(200, body));
    expect(result.dropped.some((d) => /cut short/.test(d))).toBe(true);
  });
});

describe("CORS: exact-origin allowlist, never a wildcard (fail closed)", () => {
  const PREVIEW = "https://fortaflow-ai-trader-git-feat-sprint-03-flux-build.vercel.app";
  test("a listed origin is echoed back, with Vary: Origin", () => {
    const r = corsFor(PREVIEW, `${PREVIEW}, http://127.0.0.1:5179`);
    expect(r.allowed).toBe(true);
    expect(r.headers["Access-Control-Allow-Origin"]).toBe(PREVIEW);
    expect(r.headers["Vary"]).toBe("Origin");
  });
  test("a wrong origin is refused and gets no allow header", () => {
    const r = corsFor("https://evil.example", PREVIEW);
    expect(r.allowed).toBe(false);
    expect(r.headers["Access-Control-Allow-Origin"]).toBeUndefined();
  });
  test("an unset allowlist refuses every browser origin", () => {
    expect(corsFor(PREVIEW, undefined).allowed).toBe(false);
    expect(corsFor(PREVIEW, "").allowed).toBe(false);
  });
  test("'*' in the list is ignored, never honoured", () => {
    const r = corsFor("https://anything.example", "*");
    expect(r.allowed).toBe(false);
    expect(Object.values(r.headers)).not.toContain("*");
  });
  test("no Origin header (server-to-server) passes CORS; the gateway JWT check still applies", () => {
    const r = corsFor(null, undefined);
    expect(r.allowed).toBe(true);
    expect(r.headers["Access-Control-Allow-Origin"]).toBeUndefined();
  });
});
