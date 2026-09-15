/*
 * Auto-journalling: turning a synced account's deal history into journal entries.
 *
 * WHERE THIS SITS IN THE FLOW
 *   MT5 connector → provider_* tables → providerService (read) → THIS → journalService (write) → UI
 * It orchestrates; it does not reach past the data layer. Deals are read through
 * `providerService.getDeals`, which is RLS-scoped to the caller, and entries are
 * written through `journalService.createFromProvider`. The mapping in between is
 * the pure `mapProviderTradesToJournal`. Nothing here talks to the connector, and
 * nothing here trusts a client-supplied account id past the RLS boundary those
 * two services already enforce.
 *
 * OPT-IN, OFF BY DEFAULT
 * `auto_journal_provider_trades` on `profiles` (migration 0015 §4) gates whether a
 * trader wants this at all. It defaults false because importing months of history
 * unasked would bury a journal that is meant to be their own writing and move
 * every analytics figure. This service reads and writes that flag but does not act
 * on it on a schedule — there is no daemon. `preview` and `run` are called from the
 * journal screen, in front of the trader, who is told how many entries `run` will
 * create before it creates them.
 *
 * IDEMPOTENT
 * `preview` reads the positions already filed for the account and hands them to the
 * mapper as `alreadyFiled`, so a second run maps only what is new. The partial
 * unique index (0015 §3) is the backstop under a race; see `createFromProvider`.
 */

import { getSupabase, requireUserId } from "@/lib/supabase/client";
import { providerService } from "@/lib/services/providerService";
import { journalService } from "@/lib/services/journalService";
import {
  mapProviderTradesToJournal,
  type ProviderJournalMapping,
} from "@/lib/analysis/providerJournal";
import type { JournalEntry } from "@/lib/types";

/** The opt-in column on `profiles` (migration 0015 §4). */
const PREF_COLUMN = "auto_journal_provider_trades";

/**
 * How many fills to read per import. Matches the row cap `providerService.getDeals`
 * clamps to, so asking for more would be silently trimmed anyway; stated here so the
 * ceiling is visible at the call site. A history deeper than this imports its most
 * recent 1,000 fills, and a later run picks up where it left off via the dedupe.
 */
const MAX_IMPORT = 1000;

/** A dry run: what {@link ProviderJournalService.run} would file, without filing it. */
export interface ProviderJournalPreview extends ProviderJournalMapping {
  /** Closed positions for this account already in the journal — skipped, not re-filed. */
  alreadyFiledCount: number;
  /** Fills read from the account's history for this preview. */
  executionsRead: number;
}

/** The outcome of an import. */
export interface ProviderJournalRunResult {
  created: JournalEntry[];
  /** Positions the database rejected as already filed under a race (see createFromProvider). */
  skipped: number;
  /** Certified round turns that could not be mapped into an honest row, with reasons. */
  rejected: ProviderJournalMapping["rejected"];
  alreadyFiledCount: number;
}

export const providerJournalService = {
  /** Whether the trader has turned auto-journalling on. False when unset. */
  async isEnabled(): Promise<boolean> {
    const { data, error } = await getSupabase().from("profiles").select(PREF_COLUMN).maybeSingle();
    if (error) throw new Error(`Could not read your auto-journal setting: ${error.message}`);
    const row = data as { auto_journal_provider_trades?: boolean | null } | null;
    return row?.auto_journal_provider_trades ?? false;
  },

  /** Turn auto-journalling on or off. Deletes nothing when turned off (migration 0015 §4). */
  async setEnabled(enabled: boolean): Promise<void> {
    const userId = await requireUserId();
    const { error } = await getSupabase()
      .from("profiles")
      .update({ [PREF_COLUMN]: enabled })
      .eq("id", userId);
    if (error) throw new Error(`Could not save your auto-journal setting: ${error.message}`);
  },

  /**
   * What an import would produce for one account, without writing anything.
   *
   * @param accountId    the `provider_accounts` id (RLS-scoped by the read below).
   * @param accountLabel a human name for the account, shown in each entry's notes.
   */
  async preview(accountId: string, accountLabel: string): Promise<ProviderJournalPreview> {
    // Read the history and the already-filed set together — neither depends on the
    // other, and the import is something the trader is waiting on.
    const [executions, alreadyFiled] = await Promise.all([
      providerService.getDeals(accountId, { limit: MAX_IMPORT }),
      journalService.listProviderPositionIds(accountId),
    ]);

    const mapping = mapProviderTradesToJournal(executions, {
      accountId,
      accountLabel,
      alreadyFiled,
    });

    return {
      ...mapping,
      alreadyFiledCount: alreadyFiled.size,
      executionsRead: executions.length,
    };
  },

  /**
   * Import an account's new closed trades into the journal.
   *
   * Previews first, then files the candidates. The preview's `rejected` and
   * `alreadyFiledCount` are carried through so a caller can report the full
   * picture — created, skipped, rejected — rather than only the count that landed.
   */
  async run(accountId: string, accountLabel: string): Promise<ProviderJournalRunResult> {
    const preview = await providerJournalService.preview(accountId, accountLabel);
    const { created, skipped } = await journalService.createFromProvider(preview.candidates);
    return {
      created,
      skipped,
      rejected: preview.rejected,
      alreadyFiledCount: preview.alreadyFiledCount,
    };
  },
};
