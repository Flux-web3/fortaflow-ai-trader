import { notFound } from "@tanstack/react-router";

/**
 * SPR-08 journal attribution: is the UI part of this build?
 *
 * A build-time, fail-closed switch, the same contract as VITE_VIE_ALERTS_UI_ENABLED. Only
 * the exact value `true` (surrounding whitespace ignored) turns it on. Unset, empty,
 * `false`, `1`, `yes`, `TRUE` or anything else leaves it off, so a build made from `main`
 * behaves exactly as before SPR-08 until someone deliberately sets
 * `VITE_JOURNAL_ATTRIBUTION_UI_ENABLED=true` for an environment, AFTER migration 0027 is
 * applied there (docs/operations/journal-attribution-runbook.md).
 *
 * Off means: no version picker, no trade-time and zone fields, the legacy CSV importer, no
 * planned-versus-actual panel, no event history, no attribution filter, no per-version
 * summary, and not one query that names a 0027 table or column. The app therefore works
 * against a database WITHOUT 0027 (production today).
 *
 * NOT an authorization boundary. It is compiled into public JavaScript and grants nothing:
 * RLS, the 0027 triggers and the SECURITY DEFINER import decide what anyone can write.
 */
export function parseJournalAttributionUiFlag(raw: unknown): boolean {
  return typeof raw === "string" && raw.trim() === "true";
}

export const JOURNAL_ATTRIBUTION_UI_ENABLED = parseJournalAttributionUiFlag(
  import.meta.env.VITE_JOURNAL_ATTRIBUTION_UI_ENABLED,
);

export const JOURNAL_ATTRIBUTION_DISABLED_MESSAGE =
  "Trade attribution is not available in this build.";

/** `beforeLoad` for any route that exists only with the flag on: a plain "not found". */
export function journalAttributionRouteGuard(
  enabled: boolean = JOURNAL_ATTRIBUTION_UI_ENABLED,
): void {
  if (!enabled) throw notFound();
}

/** First line of every attribution service method: refuse before touching Supabase. */
export function assertJournalAttributionUiEnabled(
  enabled: boolean = JOURNAL_ATTRIBUTION_UI_ENABLED,
): void {
  if (!enabled) throw new Error(JOURNAL_ATTRIBUTION_DISABLED_MESSAGE);
}
