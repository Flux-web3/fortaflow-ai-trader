import { getSupabase, requireUserId } from "@/lib/supabase/client";

/**
 * Account-level settings that live on public.profiles.
 *
 * Only the trading preferences are here. Identity — name, initials, onboarded —
 * belongs to authService, which owns the session and rebuilds the AuthUser after
 * every change.
 */

/**
 * The balance a percentage is measured against when the trader has not given one.
 *
 * NO LONGER A DATABASE DEFAULT. Migration 0004 set `starting_equity not null
 * default 10000` and called it a legible placeholder, but the Command Center
 * renders account equity as `starting_equity + sum(pnl)`, so every account that
 * skipped the broker connection and journalled nothing was shown "Account equity
 * $10,000" — an invented balance, presented as real, on the one screen where a
 * number has to be trustworthy. Migration 0013 makes the column nullable so that
 * "never set" is representable.
 *
 * This constant survives only as the denominator of last resort for callers that
 * genuinely cannot render an absent value, and it must never be used to populate
 * something the trader will read as their balance. Prefer `startingEquityState`,
 * which reports whether the number came from a person.
 */
export const DEFAULT_STARTING_EQUITY = 10000;

/**
 * A starting balance, plus whether it came from the trader or from us.
 *
 * The flag is the point. A bare number cannot distinguish "this trader runs a
 * 10,000 account" from "nobody has told us anything", and every equity figure on
 * the dashboard depends on that difference being visible.
 */
export interface StartingEquityState {
  /** Always positive and safe to divide by, whether or not it was set. */
  value: number;
  /** False when the column is NULL — the trader has never set a balance. */
  isSet: boolean;
}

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

/**
 * Shared by both starting-balance reads so they cannot drift apart.
 *
 * A module function rather than a method, so neither entry point depends on
 * `this` — `const { startingEquity } = profileService` stays callable.
 */
async function readStartingEquity(): Promise<StartingEquityState> {
  const { data, error } = await getSupabase()
    .from("profiles")
    .select("starting_equity")
    .maybeSingle();

  if (error || !data) return { value: DEFAULT_STARTING_EQUITY, isSet: false };

  const raw = (data as { starting_equity: number | string | null }).starting_equity;
  if (raw === null) return { value: DEFAULT_STARTING_EQUITY, isSet: false };

  // numeric columns can arrive as strings, and a zero balance would make every
  // percentage a division by zero. Migration 0013's CHECK rules out a non-positive
  // stored value, so this guards the wire format rather than the data.
  const value = Number(raw);
  return Number.isFinite(value) && value > 0
    ? { value, isSet: true }
    : { value: DEFAULT_STARTING_EQUITY, isSet: false };
}

export const profileService = {
  /**
   * The caller's starting balance, and whether they ever set one.
   *
   * Since migration 0013 the column is nullable, and NULL is a real answer rather
   * than a failure: a trader who signed up and skipped the broker connection has
   * not told us their balance. Callers that render equity must branch on `isSet`
   * instead of showing `value`, which is only a safe divisor.
   *
   * Degrades to `{ value: DEFAULT, isSet: false }` rather than throwing when the
   * profile row is missing, for the same reason the reads below degrade: a failed
   * signup trigger should cost the trader one unavailable card, not a dashboard
   * that will not render. `isSet: false` is also the honest answer there — a row
   * that does not exist has certainly not had a balance set on it.
   */
  startingEquityState(): Promise<StartingEquityState> {
    return readStartingEquity();
  },

  /**
   * The caller's starting balance as a bare number, substituting the placeholder
   * when unset.
   *
   * Only for callers that need a divisor and have no way to render an absent
   * value. Anything that shows the result to the trader wants
   * `startingEquityState` instead, so it can say "not set" rather than claim a
   * balance nobody entered.
   */
  async startingEquity(): Promise<number> {
    return (await readStartingEquity()).value;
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
   * The stored preferences, or an error. Unlike `preferences()`, which degrades to defaults
   * so a screen still renders, this never presents a default as the trader's saved answer:
   * Settings and the backtest form need to know whether what they show was actually stored.
   */
  async readPreferences(): Promise<TradingPreferences> {
    const { data, error } = await getSupabase()
      .from("profiles")
      .select("markets, styles, risk_pct")
      .maybeSingle();
    if (error) throw new Error(`Could not load your trading preferences: ${error.message}`);
    if (!data)
      throw new Error("Your profile could not be found, so no preferences are stored yet.");
    const row = data as PreferencesRow;
    const risk = Number(row.risk_pct);
    if (!(Number.isFinite(risk) && risk > 0 && risk <= 100)) {
      throw new Error(
        "Your stored default risk is not a valid percentage. Set it again in Settings.",
      );
    }
    return {
      markets: normalizeList(row.markets ?? []),
      styles: normalizeList(row.styles ?? []),
      riskPct: risk,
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
    // `.select()` so an update that matched no row (a missing profile, or one RLS hides)
    // is reported instead of being taken for success: PostgREST returns 200 and an empty
    // list for that. What is returned is what the database now holds.
    const { data, error } = await getSupabase()
      .from("profiles")
      .update({ markets, styles, risk_pct: riskPct })
      .eq("id", userId)
      .select("markets, styles, risk_pct");

    if (error) throw new Error(`Could not save your trading preferences: ${error.message}`);
    const row = (data as PreferencesRow[] | null)?.[0];
    if (!row) {
      throw new Error("Could not save your trading preferences: your profile was not found.");
    }
    return {
      markets: normalizeList(row.markets ?? []),
      styles: normalizeList(row.styles ?? []),
      riskPct: Number(row.risk_pct),
    };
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
