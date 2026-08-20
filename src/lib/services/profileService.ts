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
};
