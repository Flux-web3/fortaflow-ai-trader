import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase, requireUserId } from "@/lib/supabase/client";
import {
  JOURNAL_ENTRY_COLUMNS,
  toJournalEntry,
  toJournalEntryInsert,
  type JournalEntryRow,
} from "@/lib/supabase/rows";
import type { JournalEntry } from "@/lib/types";

/**
 * The trade journal, backed by Supabase.
 *
 * Reads do not filter by user_id — the "own rows" RLS policy on journal_entries
 * already restricts SELECT to the caller.
 */

function fail(action: string, error: PostgrestError): never {
  throw new Error(`Could not ${action}: ${error.message}`);
}

const round = (value: number, digits = 2) => Number(value.toFixed(digits));
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;

/**
 * The one-line read shown under "Rule adherence review" on a trade.
 *
 * Measured against the caller's own history rather than asserted. The previous
 * version claimed trades in a given adherence band "average 0.9R higher than
 * your overall sample" — a fixed number, printed whatever the sample actually
 * said. This compares the two cohorts that exist in the journal and reports the
 * gap it finds, or says there is not enough history to compare yet.
 *
 * @param history entries already logged, not including this one.
 */
function reviewFor(entry: Omit<JournalEntry, "id" | "aiReview">, history: JournalEntry[]): string {
  const clean = entry.rulesFollowed.every((rule) => rule.followed);
  const broken = entry.rulesFollowed.filter((rule) => !rule.followed);

  const cleanR = history
    .filter((e) => e.rulesFollowed.every((r) => r.followed))
    .map((e) => e.rMultiple);
  const brokenR = history
    .filter((e) => e.rulesFollowed.some((r) => !r.followed))
    .map((e) => e.rMultiple);

  // Both cohorts have to exist before a comparison means anything. Three is not a
  // statistically sound threshold, and is not claimed to be — it is the point
  // below which quoting an average would be actively misleading.
  const comparable = cleanR.length >= 3 && brokenR.length >= 3;
  const gap = comparable ? round(mean(cleanR) - mean(brokenR)) : 0;

  const evidence = comparable
    ? ` Across your ${cleanR.length + brokenR.length} previous logged trades, the ones that followed every rule averaged ${gap >= 0 ? `${gap.toFixed(2)}R better` : `${Math.abs(gap).toFixed(2)}R worse`} than the ones that did not.`
    : ` Not enough logged trades yet to compare rule-following against rule-breaking — that read appears once you have a few of each.`;

  if (clean) {
    return `Every rule in the plan was followed on this trade.${evidence}`;
  }
  return (
    `${broken.length === 1 ? "One rule was" : `${broken.length} rules were`} not followed here: ` +
    `${broken.map((rule) => rule.rule).join("; ")}.${evidence}`
  );
}

export const journalService = {
  /** The caller's logged trades, most recent trade date first. */
  async list(params?: { strategyId?: string; outcome?: string }): Promise<JournalEntry[]> {
    let request = getSupabase()
      .from("journal_entries")
      .select(JOURNAL_ENTRY_COLUMNS)
      .order("traded_at", { ascending: false });

    if (params?.strategyId) request = request.eq("strategy_id", params.strategyId);
    if (params?.outcome && params.outcome !== "all")
      request = request.eq("outcome", params.outcome);

    const { data, error } = await request;
    if (error) fail("load your journal", error);
    return (data as unknown as JournalEntryRow[]).map(toJournalEntry);
  },

  async get(id: string): Promise<JournalEntry | undefined> {
    const { data, error } = await getSupabase()
      .from("journal_entries")
      .select(JOURNAL_ENTRY_COLUMNS)
      .eq("id", id)
      .maybeSingle();

    if (error) fail("load that trade", error);
    if (!data) return undefined;
    return toJournalEntry(data as unknown as JournalEntryRow);
  },

  async create(entry: Omit<JournalEntry, "id" | "aiReview">): Promise<JournalEntry> {
    const userId = await requireUserId();
    // The review compares this trade against the rest of the journal, so the
    // history has to be read before the write — afterwards this entry would be
    // in its own comparison cohort.
    const history = await journalService.list();

    const { data, error } = await getSupabase()
      .from("journal_entries")
      .insert(toJournalEntryInsert({ ...entry, aiReview: reviewFor(entry, history) }, userId))
      .select(JOURNAL_ENTRY_COLUMNS)
      .single();

    if (error) fail("log the trade", error);
    return toJournalEntry(data as unknown as JournalEntryRow);
  },

  /**
   * Writes many trades at once, for a CSV import.
   *
   * Separate from `create()` for two reasons, both of which are wrong to paper over.
   *
   * The first is cost. `create()` reads the whole journal before every insert,
   * because its review compares the new trade against the trades already logged.
   * Looping it over a 900-row MetaTrader export issues 1,800 round trips and reads
   * the journal 900 times, growing as it goes. Here the insert is chunked and the
   * history is not re-read per row at all.
   *
   * The second is honesty, and it is why `aiReview` is the caller's to supply rather
   * than computed here. `reviewFor()` decides its headline with
   * `entry.rulesFollowed.every((rule) => rule.followed)`, and `[].every(...)` is
   * `true` — so an imported trade, which has no plan attached and therefore an empty
   * `rulesFollowed`, would be captioned "Every rule in the plan was followed on this
   * trade." That is a claim about discipline invented from the absence of data. The
   * import path passes `importedReview()` from `@/lib/import` instead, which says
   * where the row came from and what the file did not contain.
   *
   * @returns the inserted trades, in insertion order.
   */
  async createMany(entries: Array<Omit<JournalEntry, "id">>): Promise<JournalEntry[]> {
    if (entries.length === 0) return [];
    const userId = await requireUserId();

    const rows = entries.map((entry) => toJournalEntryInsert(entry, userId));

    // Chunked because a single statement carrying a few thousand rows is refused on
    // request body size before Postgres ever sees it, and that failure reaches the
    // trader as a generic network error after they have already waited. 250 keeps
    // every request well clear of the limit even on the widest row this table has.
    const CHUNK = 250;
    const written: JournalEntry[] = [];

    for (let start = 0; start < rows.length; start += CHUNK) {
      const { data, error } = await getSupabase()
        .from("journal_entries")
        .insert(rows.slice(start, start + CHUNK))
        .select(JOURNAL_ENTRY_COLUMNS);

      if (error) {
        // Naming the position matters here in a way it does not for a single write:
        // earlier chunks have already committed, so the trader needs to know that
        // part of the file landed, and roughly where it stopped.
        fail(
          `import your trades — ${written.length} of ${entries.length} were saved ` +
            `before this failed`,
          error,
        );
      }
      written.push(...(data as unknown as JournalEntryRow[]).map(toJournalEntry));
    }

    return written;
  },

  /**
   * Headline figures over every logged trade.
   *
   * Named stats() rather than weeklyStats(), which is what it used to be called
   * while summing the entire journal. The four cards it feeds are labelled "Net
   * P&L", "Win rate", "Average R" and "Logged trades" with no period on any of
   * them, so the totals were right and only the name was lying.
   */
  async stats(): Promise<{ totalPnl: number; winRate: number; avgR: number; trades: number }> {
    const entries = await journalService.list();
    if (!entries.length) return { totalPnl: 0, winRate: 0, avgR: 0, trades: 0 };

    const wins = entries.filter((e) => e.outcome === "win").length;
    return {
      totalPnl: round(entries.reduce((total, e) => total + e.pnl, 0)),
      winRate: round((wins / entries.length) * 100, 1),
      avgR: round(mean(entries.map((e) => e.rMultiple))),
      trades: entries.length,
    };
  },
};
