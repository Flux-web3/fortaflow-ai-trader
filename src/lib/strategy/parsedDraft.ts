/**
 * The interpreter's output shape, before it becomes a StrategyDraft. Lives in lib/strategy,
 * not lib/services, so the engine package can name it without pulling in Supabase clients.
 * `@/lib/services` re-exports it for existing callers.
 */
import type { StrategyCondition, Timeframe } from "../types";
import type { DraftAssumption, DraftOrigin } from "./confirmation";

export interface ParsedStrategyDraft {
  name: string;
  description: string;
  market: string;
  instruments: string[];
  timeframe: Timeframe;
  entryConditions: StrategyCondition[];
  exitConditions: StrategyCondition[];
  riskNotes: string[];
  /**
   * Values in this draft that the trader did not state. The draft's types need an
   * instrument and a timeframe, so when the text names neither a placeholder is used —
   * and recorded here, so the review can ask the trader to accept or change it rather
   * than presenting it as something they said.
   */
  assumptions?: DraftAssumption[];
  /** How the rules were produced. Absent on drafts from older callers: treat as text. */
  origin?: DraftOrigin;
  /** Things the parser saw but could only partly capture, reported for a disposition. */
  parserNotes?: { kind: string; subject: string; detail: string }[];
}
