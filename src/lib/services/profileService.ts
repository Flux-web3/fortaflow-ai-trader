import { getSupabase, requireUserId } from "@/lib/supabase/client";

/**
 * Account-level settings that live on public.profiles.
 *
 * Only the trading preferences are here. Identity — name, initials, onboarded —
 * belongs to authService, which owns the session and rebuilds the AuthUser after
 * every change.
 */

/**
 * The balance every percentage on the dashboard is measured against.
 *
 * The default in the database is 10000 (migration 0004). It is a legible round
 * number and not a guess at anyone's real balance — Settings asks for the real
 * one, and until it is set, account equity and drawdown percentages are relative
 * to a placeholder. That is why the Settings field says so.
 */
export const DEFAULT_STARTING_EQUITY = 10000;

/**
 * What onboarding asks for, and what Settings can change afterwards.
 *
 * `markets` and `styles` are open lists rather than enums because both steps let
 * the user add answers the presets do not cover — see migration 0005. `riskPct`
 * is a percentage, not a fraction: 1.5 means 1.5%.
 */
export interface TradingPreferences {
  markets: string[];
  styles: string[];
  riskPct: number;
}

/** Matches the default on profiles.risk_pct. The most common answer, not a guess. */
export const DEFAULT_RISK_PCT = 1;

interface PreferencesRow {
  markets: string[] | null;
  styles: string[] | null;
  risk_pct: number | string | null;
}

/**
 * Trim, drop blanks, and collapse duplicates that differ only by case or spacing
 * — "gold", "Gold " and "GOLD" are one market, and whichever the user typed first
 * is the spelling kept. Applied to the free-text answers before they are stored so
 * the list stays readable when it comes back out.
 */
function normalizeList(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    const trimmed = value.trim().replace(/\s+/g, " ");
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export const profileService = {
  /**
   * The caller's starting balance.
   *
   * Falls back to the default rather than throwing when the profile row is
   * missing: a failed signup trigger should cost the user a wrong denominator on
   * one card, not a dashboard that will not render at all.
   */
  async startingEquity(): Promise<number> {
    const { data, error } = await getSupabase()
      .from("profiles")
      .select("starting_equity")
      .maybeSingle();

    if (error || !data) return DEFAULT_STARTING_EQUITY;
    const value = Number((data as { starting_equity: number | string }).starting_equity);
    // numeric columns can arrive as strings, and a zero balance would make every
    // percentage a division by zero.
    return Number.isFinite(value) && value > 0 ? value : DEFAULT_STARTING_EQUITY;
  },

  /**
   * @param equity must be positive — it is the denominator for equity, drawdown
   *   and monthly return percentages.
   */
  async setStartingEquity(equity: number): Promise<number> {
    if (!Number.isFinite(equity) || equity <= 0) {
      throw new Error("Starting balance has to be a number greater than zero.");
    }

    const userId = await requireUserId();
    const rounded = Math.round(equity * 100) / 100;

    const { error } = await getSupabase()
      .from("profiles")
      .update({ starting_equity: rounded })
      .eq("id", userId);

    if (error) throw new Error(`Could not save your starting balance: ${error.message}`);
    return rounded;
  },

  /**
   * The caller's trading preferences, as answered in onboarding.
   *
   * Degrades to empty lists and the default risk rather than throwing, for the
   * same reason startingEquity does: a profile row that failed to materialise
   * should cost the user a prefilled field, not a screen that will not render.
   */
  async preferences(): Promise<TradingPreferences> {
    const { data, error } = await getSupabase()
      .from("profiles")
      .select("markets, styles, risk_pct")
      .maybeSingle();

    if (error || !data) return { markets: [], styles: [], riskPct: DEFAULT_RISK_PCT };

    const row = data as PreferencesRow;
    // numeric columns can arrive as strings over the wire, and a zero or negative
    // risk would divide by zero wherever it is used to size a position.
    const risk = Number(row.risk_pct);
    return {
      markets: normalizeList(row.markets ?? []),
      styles: normalizeList(row.styles ?? []),
      riskPct: Number.isFinite(risk) && risk > 0 ? risk : DEFAULT_RISK_PCT,
    };
  },

  /**
   * Writes all three answers in one statement, because they are collected in one
   * flow and a partial save would leave the account half-configured with nothing
   * on screen to say which half.
   *
   * @param preferences `riskPct` must land in (0, 100] — the same range migration
   *   0005 enforces with a check constraint, validated here too so the user gets
   *   a sentence rather than a Postgres error code.
   */
  async savePreferences(preferences: TradingPreferences): Promise<TradingPreferences> {
    const markets = normalizeList(preferences.markets);
    const styles = normalizeList(preferences.styles);
    const riskPct = Math.round(preferences.riskPct * 1000) / 1000;

    if (!Number.isFinite(riskPct) || riskPct <= 0 || riskPct > 100) {
      throw new Error("Risk per trade has to be a percentage between 0 and 100.");
    }

    const userId = await requireUserId();
    const { error } = await getSupabase()
      .from("profiles")
      .update({ markets, styles, risk_pct: riskPct })
      .eq("id", userId);

    if (error) throw new Error(`Could not save your trading preferences: ${error.message}`);
    return { markets, styles, riskPct };
  },

  /**
   * Which connected account the trader is currently looking at, or null.
   *
   * Null is a real answer here and not a failure — see migration 0010. FortaFlow
   * works with no broker attached, so "nothing selected" is the steady state for
   * anyone who skipped the connect step, and it is also what the column falls back
   * to when a selected account is disconnected.
   *
   * The id is returned raw rather than resolved to an account, because resolving it
   * needs the connections list this layer does not fetch. `useActiveAccount` joins
   * the two, and is where the fallback to "the first live account" lives.
   */
  async activeAccountId(): Promise<string | null> {
    const { data, error } = await getSupabase()
      .from("profiles")
      .select("active_account_id")
      .maybeSingle();

    // Same graceful degradation as the reads above: an unselected account costs
    // the trader a dropdown that opens on "no account", not a blank dashboard.
    if (error || !data) return null;
    return (data as { active_account_id: string | null }).active_account_id ?? null;
  },

  /**
   * Select an account, or pass null to clear the selection.
   *
   * @param accountId a `provider_accounts.id` belonging to the caller. Ownership is
   *   enforced by a trigger rather than by the foreign key, which only checks that
   *   the row exists — so a wrong id fails at the database and surfaces here as a
   *   sentence rather than being silently accepted.
   */
  async setActiveAccountId(accountId: string | null): Promise<string | null> {
    const userId = await requireUserId();

    const { error } = await getSupabase()
      .from("profiles")
      .update({ active_account_id: accountId })
      .eq("id", userId);

    if (error) {
      /*
       * The trigger in 0010 raises with errcode foreign_key_violation, and so does
       * the foreign key itself, so both arrive as 23503. Either way the cause is
       * the same from the trader's position — the account is gone or was never
       * theirs — and the fix is to pick again from a fresh list.
       */
      if (error.code === "23503") {
        throw new Error("That account is no longer connected. Reload and pick again.");
      }
      throw new Error(`Could not switch accounts: ${error.message}`);
    }

    return accountId;
  },
};
