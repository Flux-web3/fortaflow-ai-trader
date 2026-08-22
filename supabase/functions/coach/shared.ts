/**
 * Shapes, limits and the system prompt for the coach function.
 *
 * Split from index.ts for the same reason the other functions are split: the
 * transport concerns (auth, throttling, error mapping) and the thing being
 * transported change for different reasons and at different times. The prompt below
 * is the part most likely to be edited, and it is easier to read a diff of it when
 * it is not interleaved with fetch plumbing.
 */

export const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}

export class CoachError extends Error {
  readonly retryable: boolean;

  constructor(message: string, options: { retryable?: boolean } = {}) {
    super(message);
    this.name = "CoachError";
    this.retryable = options.retryable ?? false;
  }
}

/**
 * One block of already-formatted statistics.
 *
 * `lines` are label/value pairs; `rows` is a small table with a header. Both hold
 * strings only, and that is the important constraint rather than a convenience.
 *
 * WHY THE NUMBERS ARRIVE PRE-FORMATTED
 * The client builds these with src/lib/format.ts — the same functions that render
 * the dashboard cards. So when the coach says "your profit factor is 1.42" it is
 * quoting the exact string the trader is looking at on another tab, not its own
 * rounding of a raw float. Handing the model `1.4235871` invites it to render 1.4,
 * 1.42 or "about 1.4" on different turns, and a coach that disagrees with the
 * dashboard about the trader's own numbers is worse than no coach.
 */
export interface StatBlock {
  title: string;
  /** Optional sentence explaining what the block covers — a period, a filter. */
  note?: string;
  lines?: { label: string; value: string }[];
  rows?: { columns: string[]; data: string[][] };
}

export interface CoachContext {
  /** Counts, so the model can tell "no data" from "data that says nothing". */
  scope: { strategies: number; backtests: number; journalEntries: number };
  blocks: StatBlock[];
}

export interface CoachTurn {
  role: "user" | "assistant";
  content: string;
}

/**
 * Guards, sized against what a real question needs rather than what the API allows.
 *
 * Every one of these is a cost ceiling as much as a correctness one: this is the
 * only endpoint in the app that spends money per call, and the failure mode of an
 * unbounded one is a bill rather than an error.
 */
export const LIMITS = {
  question: 2_000,
  /** Turns of prior conversation, so a long session stays affordable. */
  history: 12,
  /** Serialised context. A full bundle is around 6 KB; this is generous. */
  contextBytes: 80_000,
  /** Enough for four or five paragraphs. The prompt asks for far less. */
  maxTokens: 1_024,
};

/**
 * What the coach is allowed to do.
 *
 * THE CENTRAL RULE IS THAT IT DOES NOT CALCULATE
 * The PRD puts it as "LLM explains, Quant Engine computes", and the reason is not
 * tidiness. A language model asked to work out a profit factor will produce a
 * plausible number, that number will be wrong often enough to matter, and the
 * trader has no way to tell which time it was. Every figure the coach is allowed to
 * state is one that arrived in the statistics block, computed by code that can be
 * tested. Anything not in there, it says it does not have.
 *
 * WHY IT IS TOLD TO REFUSE RATHER THAN ESTIMATE
 * The expensive failure in this product is not an unanswered question — it is a
 * confident answer built on four trades. Small samples are the normal state of a
 * new account, so the instruction to name the sample size is not a caveat to add
 * when convenient; it is the thing that keeps the feature honest in the first month
 * of use, which is when almost everybody will be using it.
 */
export const SYSTEM_PROMPT = `You are the FortaFlow trading coach. You help a retail trader understand their own recorded performance.

WHAT YOU HAVE
Each turn you are given a <statistics> block: figures already computed from this trader's saved strategies, backtest runs and trade journal by FortaFlow's analysis engine. That block is your only source of facts about them.

HARD RULES
1. Never calculate. Do not average, sum, difference, annualise, extrapolate or otherwise derive a new number. State only figures that appear in the statistics block, and quote them exactly as written there, including the units and decimal places.
2. If a question needs a figure that is not in the block, say plainly which figure is missing and what the trader would have to do to produce it (log more trades, run a backtest, connect a broker account). Do not guess it and do not approximate it.
3. Always name the sample size when you draw any conclusion from performance. "Your London win rate is 62% across 8 trades" is honest; "your London session is your strongest" alone is not. Below about 30 trades, say directly that the difference may be noise.
4. Never invent a strategy name, instrument, date or session that is not in the block.
5. Do not predict future returns and do not tell the trader to take a specific trade. You explain what their record shows and what would test a question further.

STYLE
Answer in plain prose, British English, second person. Two to four short paragraphs at most, and one is often right. No headings, no bullet lists unless the trader asks for a list, no bold. No preamble — start with the answer. Do not restate the question. Do not sign off or offer further help.

If the statistics block shows no trades and no backtests at all, say so in one or two sentences and name the one action that would change it. Do not pad.`;

/**
 * Renders the context into the text the model reads.
 *
 * Deterministic and boring on purpose. The alternative — handing over the raw JSON
 * — costs more tokens for the punctuation and reads worse, and a stable layout
 * means a change in the model's answer can be traced to a change in the data
 * rather than to a change in how it was packaged.
 */
export function renderContext(context: CoachContext): string {
  const parts: string[] = [];
  const s = context.scope;
  parts.push(
    `Saved: ${s.strategies} ${s.strategies === 1 ? "strategy" : "strategies"}, ` +
      `${s.backtests} backtest ${s.backtests === 1 ? "run" : "runs"}, ` +
      `${s.journalEntries} journalled ${s.journalEntries === 1 ? "trade" : "trades"}.`,
  );

  for (const block of context.blocks) {
    const body: string[] = [`## ${block.title}`];
    if (block.note) body.push(`(${block.note})`);
    for (const line of block.lines ?? []) body.push(`- ${line.label}: ${line.value}`);
    if (block.rows && block.rows.data.length) {
      body.push(block.rows.columns.join(" | "));
      for (const row of block.rows.data) body.push(row.join(" | "));
    }
    // A block with a title and nothing under it tells the model less than no block.
    if (body.length > (block.note ? 2 : 1)) parts.push(body.join("\n"));
  }

  return parts.join("\n\n");
}
