import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase, requireUserId } from "@/lib/supabase/client";
import {
  JOURNAL_ENTRY_COLUMNS,
  toJournalEntry,
  toJournalEntryInsert,
  type JournalEntryRow,
} from "@/lib/supabase/rows";
import type { JournalEntry, JournalEntryDraft, JournalEntryPatch, TradeOutcome } from "@/lib/types";
import type { ProviderJournalCandidate } from "@/lib/analysis/providerJournal";

/**
 * The trade journal, backed by Supabase.
 *
 * Reads do not filter by user_id — the "own rows" RLS policy on journal_entries
 * already restricts SELECT to the caller.
 */

function fail(action: string, error: PostgrestError): never {
  // The database's code and hint ride along unchanged: migration 0027's triggers put a
  // stable reason code in the hint, which the attribution UI turns into a sentence.
  throw Object.assign(new Error(`Could not ${action}: ${error.message}`), {
    code: error.code,
    hint: error.hint,
  });
}

const round = (value: number, digits = 2) => Number(value.toFixed(digits));
const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;

/**
 * The review line on a provider-built entry. Fixed, and deliberately makes no
 * claim about rule adherence: the entry was reconstructed from a broker's deal
 * history, which carries no plan and no checklist, so {@link reviewFor} cannot
 * speak to it without inventing discipline from an empty `rulesFollowed`.
 */
const PROVIDER_REVIEW =
  "Built from your broker's deal history rather than logged by hand, so it carries no rule " +
  "checklist and no adherence score. The prices and P&L are the broker's record; correct " +
  "them if they read wrong.";

/**
 * The one-line read shown under "Rule adherence review" on a trade.
 *
 * Measured against the caller's own history rather than asserted. The previous
 * version claimed trades in a given adherence band "average 0.9R higher than
 * your overall sample" — a fixed number, printed whatever the sample actually
 * said. This compares the two cohorts that exist in the journal and reports the
 * gap it finds, or says there is not enough history to compare yet.
 *
 * Takes only `rulesFollowed` because that is all it reads — narrow enough to be
 * handed a freshly merged edit as easily as a draft.
 *
 * @param history entries already logged, not including this one.
 */
function reviewFor(entry: Pick<JournalEntry, "rulesFollowed">, history: JournalEntry[]): string {
  const clean = entry.rulesFollowed.every((rule) => rule.followed);
  const broken = entry.rulesFollowed.filter((rule) => !rule.followed);

  // `length > 0` guard on the clean cohort, and nowhere else: `[].every(...)`
  // is `true`, so an import- or provider-sourced entry — which has no rule
  // checklist at all — would otherwise be counted as a trade that "followed
  // every rule" and pad this comparison with trades that never had rules. The
  // broken cohort needs no such guard: `[].some(...)` is already `false`.
  const cleanR = history
    .filter((e) => e.rulesFollowed.length > 0 && e.rulesFollowed.every((r) => r.followed))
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

  /**
   * `extra` adds columns to the insert, and only the SPR-08 attribution service passes it
   * (migration 0027 columns, behind VITE_JOURNAL_ATTRIBUTION_UI_ENABLED). Without it the
   * insert is exactly the pre-0027 one.
   */
  async create(draft: JournalEntryDraft, extra?: Record<string, unknown>): Promise<JournalEntry> {
    const userId = await requireUserId();
    // The review compares this trade against the rest of the journal, so the
    // history has to be read before the write — afterwards this entry would be
    // in its own comparison cohort.
    const history = await journalService.list();

    // The writer, not the caller, decides these three: a trade typed into the
    // log form is `manual` by definition, starts with no pictures, and its
    // review is computed here rather than supplied.
    const full: Omit<JournalEntry, "id"> = {
      ...draft,
      source: "manual",
      images: [],
      aiReview: reviewFor(draft, history),
    };

    const { data, error } = await getSupabase()
      .from("journal_entries")
      .insert({ ...toJournalEntryInsert(full, userId), ...(extra ?? {}) })
      .select(JOURNAL_ENTRY_COLUMNS)
      .single();

    if (error) fail("log the trade", error);
    return toJournalEntry(data as unknown as JournalEntryRow);
  },

  /**
   * Applies a correction to one entry and returns the saved result.
   *
   * A patch carries only the fields the edit form changed (see
   * {@link JournalEntryPatch}); `source`, the provider ids and the images are
   * not among them, because a trade's origin is a fact and its pictures are
   * managed through the image service, not this write.
   *
   * Two fields are recomputed rather than trusted from the patch unless it set
   * them explicitly:
   *
   *   - `outcome` follows the sign of P&L. A trader who corrects a losing
   *     trade's P&L to a positive number means it was a win, and leaving the
   *     old `loss` would put a green trade in the loss column of every stat.
   *   - `adherenceScore` is the share of rules kept — but only when the entry
   *     has a rule checklist. A provider or import entry has none, and its
   *     stored score must be left alone rather than recomputed to 0.
   *
   * The review is likewise only recomputed when there are rules to speak to,
   * for the same reason `createMany` does not compute one: `reviewFor` reads an
   * empty checklist as "every rule followed".
   */
  async update(id: string, patch: JournalEntryPatch): Promise<JournalEntry> {
    const userId = await requireUserId();
    const current = await journalService.get(id);
    if (!current) throw new Error("Could not update that trade: it no longer exists.");

    const merged: JournalEntry = { ...current, ...patch };
    const rules = merged.rulesFollowed;

    const outcome: TradeOutcome =
      patch.outcome ?? (merged.pnl > 0 ? "win" : merged.pnl < 0 ? "loss" : "breakeven");

    const adherenceScore =
      patch.adherenceScore ??
      (rules.length
        ? Math.round((rules.filter((r) => r.followed).length / rules.length) * 100)
        : current.adherenceScore);

    const aiReview = rules.length
      ? reviewFor(
          merged,
          (await journalService.list()).filter((e) => e.id !== id),
        )
      : current.aiReview;

    const { data, error } = await getSupabase()
      .from("journal_entries")
      .update(toJournalEntryInsert({ ...merged, outcome, adherenceScore, aiReview }, userId))
      .eq("id", id)
      .select(JOURNAL_ENTRY_COLUMNS)
      .single();

    if (error) fail("update the trade", error);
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
   * Files a batch of trades reconstructed from a broker's deal history.
   *
   * Distinct from {@link createMany} in two ways that matter. Every row is
   * stamped `source: 'provider'` and carries the broker position id it was
   * built from, and the review is the fixed {@link PROVIDER_REVIEW} rather than
   * a computed one — a deal history has no rule checklist to review against.
   *
   * Idempotent against the partial unique index from migration 0015 §3. The
   * caller is expected to have already filtered out positions it has filed
   * before (that is the normal path, via {@link listProviderPositionIds}); this
   * is what holds when that read loses a race. A chunk that trips the index is
   * retried a row at a time, and each row that trips it is counted as skipped
   * rather than raised — a position filed twice is not an error, it is the
   * second sync doing nothing, which is the point.
   *
   * @returns the entries created, plus how many were skipped as already filed.
   */
  async createFromProvider(
    entries: ReadonlyArray<ProviderJournalCandidate>,
  ): Promise<{ created: JournalEntry[]; skipped: number }> {
    if (entries.length === 0) return { created: [], skipped: 0 };
    const userId = await requireUserId();

    const rows = entries.map((entry) =>
      toJournalEntryInsert(
        { ...entry, source: "provider", images: [], aiReview: PROVIDER_REVIEW },
        userId,
      ),
    );

    const CHUNK = 250;
    const created: JournalEntry[] = [];
    let skipped = 0;

    for (let start = 0; start < rows.length; start += CHUNK) {
      const slice = rows.slice(start, start + CHUNK);
      const { data, error } = await getSupabase()
        .from("journal_entries")
        .insert(slice)
        .select(JOURNAL_ENTRY_COLUMNS);

      if (error) {
        // 23505 = the partial unique index rejecting a position already filed
        // for this account. Expected under a race with the read-side filter, so
        // fall back to inserting the chunk one row at a time and skip only the
        // rows that actually collide — the rest of the chunk still lands.
        if (error.code === "23505") {
          for (const row of slice) {
            const single = await getSupabase()
              .from("journal_entries")
              .insert(row)
              .select(JOURNAL_ENTRY_COLUMNS);
            if (single.error) {
              if (single.error.code === "23505") {
                skipped += 1;
                continue;
              }
              fail("import your broker trades", single.error);
            }
            created.push(...(single.data as unknown as JournalEntryRow[]).map(toJournalEntry));
          }
          continue;
        }
        fail("import your broker trades", error);
      }
      created.push(...(data as unknown as JournalEntryRow[]).map(toJournalEntry));
    }

    return { created, skipped };
  },

  /**
   * The broker position ids already journalled for one synced account.
   *
   * The importer's read-side dedupe: a position in this set has been filed and
   * must not be filed again. Scoped to the account and to rows that carry a
   * position id — the partial index in 0015 §3 makes this a cheap, narrow read.
   */
  async listProviderPositionIds(accountId: string): Promise<Set<string>> {
    const { data, error } = await getSupabase()
      .from("journal_entries")
      .select("provider_position_external_id")
      .eq("provider_account_id", accountId)
      .not("provider_position_external_id", "is", null);

    if (error) fail("check which broker trades are already journalled", error);

    const ids = new Set<string>();
    for (const row of (data ?? []) as Array<{ provider_position_external_id: string | null }>) {
      if (row.provider_position_external_id) ids.add(row.provider_position_external_id);
    }
    return ids;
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
