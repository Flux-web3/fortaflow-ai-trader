/**
 * A deterministic reader for top-down strategy descriptions: "On EURUSD, wait for X on H1,
 * then Y on M15, then enter on M5".
 *
 * NOT A LANGUAGE MODEL, and never presented as one: it recognises pairs, timeframes,
 * direction words and the pattern registry's executable patterns and known concepts, in
 * the order the sentences give them. Everything it cannot pin down becomes a focused
 * question; nothing is filled in by guessing. Its output is a partial staged model that
 * the visual staged builder edits, so the text path and the visual path produce the same
 * canonical definition.
 */
import type { Timeframe } from "../../types";
import { findConcepts, normaliseText, type ConceptMatch } from "./patterns";
import { emptyStaged, type StagedModel } from "./stagedModel";
import { TIMEFRAME_ORDER } from "./timeframes";

export interface TopDownReading {
  model: StagedModel;
  /** What was recognised, in plain words, for the trader to check. */
  recognised: string[];
  /** Focused questions, in the order they should be asked. */
  questions: { path: string; question: string }[];
}

const TF_WORDS: [RegExp, Timeframe][] = [
  [/\b(m1|1m|1[- ]?min(ute)?)\b/i, "M1"],
  [/\b(m5|5m|5[- ]?min(ute)?s?)\b/i, "M5"],
  [/\b(m15|15m|15[- ]?min(ute)?s?)\b/i, "M15"],
  [/\b(m30|30m|30[- ]?min(ute)?s?)\b/i, "M30"],
  [/\b(h1|1h|1[- ]?hour|hourly)\b/i, "H1"],
  [/\b(h4|4h|4[- ]?hour)\b/i, "H4"],
  [/\b(d1|1d|daily|day chart)\b/i, "D1"],
  [/\b(w1|1w|weekly)\b/i, "W1"],
];

const PAIR = /\b([A-Z]{3}\/?[A-Z]{3}|[A-Z]{2,10}USDT)\b/;

function timeframeMentions(text: string): { tf: Timeframe; at: number; end: number }[] {
  const found: { tf: Timeframe; at: number; end: number }[] = [];
  for (const [re, tf] of TF_WORDS) {
    const g = new RegExp(re.source, "gi");
    let m: RegExpExecArray | null;
    while ((m = g.exec(text))) found.push({ tf, at: m.index, end: m.index + m[0].length });
  }
  return found.sort((a, b) => a.at - b.at);
}

function timeframesIn(text: string): Timeframe[] {
  const found: { tf: Timeframe; at: number }[] = [];
  for (const [re, tf] of TF_WORDS) {
    const g = new RegExp(re.source, "gi");
    let m: RegExpExecArray | null;
    while ((m = g.exec(text))) found.push({ tf, at: m.index });
  }
  found.sort((a, b) => a.at - b.at);
  return found.map((f) => f.tf);
}

const rank = (tf: Timeframe) => TIMEFRAME_ORDER.indexOf(tf);

export function readTopDown(text: string): TopDownReading {
  const recognised: string[] = [];
  const questions: TopDownReading["questions"] = [];
  const ask = (path: string, question: string) => {
    if (!questions.some((q) => q.question === question)) questions.push({ path, question });
  };

  const pair = PAIR.exec(text)?.[1]?.replace("/", "") ?? "";
  const tfs = [...new Set(timeframesIn(text))].sort((a, b) => rank(b) - rank(a));
  const model = emptyStaged(tfs[0] ?? "H1", tfs[tfs.length - 1] ?? "M5");
  model.description = text.trim().slice(0, 2000);
  if (pair) {
    model.instrument = pair;
    recognised.push(`Instrument: ${pair} (every stage reads this same pair).`);
  } else ask("instruments", "Which pair or instrument is this strategy for?");

  const bull = /\b(bullish|long|buy|buys|uptrend)\b/i.test(text);
  const bear = /\b(bearish|short|sell|sells|downtrend)\b/i.test(text);
  if (bull !== bear) {
    model.direction = bull ? "long" : "short";
    recognised.push(`Direction: ${model.direction}.`);
  } else ask("direction", "Does this setup trade long or short?");

  if (tfs.length < 2) {
    ask(
      "workflow.setup",
      "Which higher timeframe is the setup on, and which lower timeframe is the entry on?",
    );
  } else {
    recognised.push(
      `Timeframes: setup on ${tfs[0]}, entry on ${tfs[tfs.length - 1]}` +
        (tfs.length > 2 ? `, confluence on ${tfs.slice(1, -1).join(", ")}` : "") +
        ".",
    );
  }

  // Each pattern or concept belongs to the NEAREST timeframe named in its sentence ("an
  // outside bar on H1 with an inside bar on M5" is two stages, not one); a sentence that
  // names none continues the previous sentence's timeframe.
  const sentences = text
    .split(/(?<=[.;!?])\s+|\bthen\b/i)
    .map((s) => normaliseText(s))
    .filter(Boolean);
  let current: Timeframe | null = null;
  const byTf = new Map<Timeframe, ConceptMatch[]>();
  const put = (tf: Timeframe, m: ConceptMatch) => byTf.set(tf, [...(byTf.get(tf) ?? []), m]);
  for (const s of sentences) {
    const mentions = timeframeMentions(s);
    const matches = findConcepts(s).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
    if (!mentions.length) {
      if (current) for (const m of matches) put(current, m);
      continue;
    }
    for (const m of matches) {
      const at = m.at ?? 0;
      const stop = at + normaliseText(m.phrase).length;
      // Gap between the phrase and each mention, span to span; on a tie the mention after
      // the phrase wins ("a hammer on M5").
      const gap = (x: { at: number; end: number }) =>
        x.at >= stop ? x.at - stop : at >= x.end ? at - x.end : 0;
      let best = mentions[0]!;
      for (const x of mentions) {
        const d = gap(x);
        const bd = gap(best);
        if (d < bd || (d === bd && x.at > best.at)) best = x;
      }
      put(best.tf, m);
    }
    current = mentions[mentions.length - 1]!.tf;
  }

  const stageOf = (tf: Timeframe): "setup" | "confluence" | "entry" =>
    tf === model.setup.timeframe ? "setup" : tf === model.entry.timeframe ? "entry" : "confluence";

  for (const tf of tfs) {
    const stage = stageOf(tf);
    const matches = byTf.get(tf) ?? [];
    const patterns = matches.filter((m) => m.kind === "pattern");
    const concepts = matches.filter((m) => m.kind === "concept");
    if (stage === "confluence") {
      patterns.forEach((p, k) => {
        model.confluence.items.push({
          id: `c${model.confluence.items.length + 1}`,
          label: `${tf} ${p.pattern.label}`,
          timeframe: tf,
          rules: { join: "all", leaves: [{ kind: "pattern", pattern: p.pattern.id }] },
        });
        if (k === 0)
          recognised.push(`Confluence on ${tf}: ${p.pattern.label} (${p.pattern.definition}).`);
      });
    } else {
      const target = stage === "setup" ? model.setup.rules : model.entry.rules;
      for (const p of patterns) {
        target.leaves.push({ kind: "pattern", pattern: p.pattern.id });
        recognised.push(
          `${stage === "setup" ? "Setup" : "Entry trigger"} on ${tf}: ${p.pattern.label} (${p.pattern.definition}).`,
        );
      }
    }
    for (const c of concepts) {
      ask(`workflow.${stage}`, `You said "${c.phrase}" on ${tf}. ${c.concept.question}`);
    }
    if (stage === "entry" && patterns.length === 0) {
      ask(
        "workflow.entry",
        `What exactly triggers the entry on ${tf}? For example a bullish engulfing candle, a break of the N-bar high, or an EMA cross.`,
      );
    }
    if (stage === "setup" && patterns.length === 0 && concepts.length === 0) {
      ask("workflow.setup", `Which pattern or rule defines the setup on ${tf}?`);
    }
  }
  if (tfs.length > 2 && model.confluence.items.length > 1) {
    ask(
      "workflow.confluence.mode",
      "Must all the confluence conditions appear, any one of them, or a minimum number — and in this order?",
    );
  } else if (model.confluence.items.length === 1) {
    model.confluence.mode = "all";
  }
  if (!/\b(invalid|invalidat|cancel|void)\w*/i.test(text)) {
    ask(
      "workflow.invalidation",
      "What invalidates the setup: price closing beyond the setup candle's extreme, an opposite pattern, or nothing?",
    );
  }
  if (!/\b(expire|expiry|valid for|within \d+)\b/i.test(text)) {
    ask(
      "workflow.expiry",
      "How long does a confirmed setup stay valid before it expires (how many bars, on which timeframe)?",
    );
  }
  model.questions = questions.map((q) => ({ ...q }));
  return { model, recognised, questions };
}
