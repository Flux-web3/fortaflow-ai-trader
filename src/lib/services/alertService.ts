import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase, requireUserId } from "@/lib/supabase/client";
import { ALERT_COLUMNS, toAlert, toAlertInsert, type AlertRow } from "@/lib/supabase/rows";
import type { Alert, AlertStatus, Timeframe } from "@/lib/types";

/**
 * Alerts, backed by Supabase.
 *
 * Reads do not filter by user_id — the "own rows" RLS policy on alerts already
 * restricts SELECT to the caller, and repeating the filter in the query would
 * suggest it is what provides the isolation.
 *
 * Nothing evaluates these yet: an alert is a stored intent. There is no alert
 * evaluator in supabase/functions (broker, coach, connector, integrations and
 * market-data are the only ones), so last_checked_at is null on every row and
 * every condition stays "pending" forever. Both alert screens say so plainly
 * rather than rendering a monitor that does not exist.
 */

function fail(action: string, error: PostgrestError): never {
  throw new Error(`Could not ${action}: ${error.message}`);
}

export const alertService = {
  /** The caller's alerts, newest first. */
  async list(status?: AlertStatus | "all"): Promise<Alert[]> {
    let request = getSupabase()
      .from("alerts")
      .select(ALERT_COLUMNS)
      .order("created_at", { ascending: false });

    if (status && status !== "all") request = request.eq("status", status);

    const { data, error } = await request;
    if (error) fail("load your alerts", error);
    return (data as unknown as AlertRow[]).map(toAlert);
  },

  async get(id: string): Promise<Alert | undefined> {
    const { data, error } = await getSupabase()
      .from("alerts")
      .select(ALERT_COLUMNS)
      .eq("id", id)
      .maybeSingle();

    if (error) fail("load that alert", error);
    if (!data) return undefined;
    return toAlert(data as unknown as AlertRow);
  },

  async create(input: {
    name: string;
    instrument: string;
    timeframe: Timeframe;
    naturalLanguage: string;
    conditions: { label: string }[];
    strategyId?: string;
    strategyName?: string;
  }): Promise<Alert> {
    const userId = await requireUserId();

    const { data, error } = await getSupabase()
      .from("alerts")
      .insert(
        toAlertInsert(
          {
            name: input.name,
            ...(input.strategyId ? { strategyId: input.strategyId } : {}),
            ...(input.strategyName ? { strategyName: input.strategyName } : {}),
            instrument: input.instrument,
            timeframe: input.timeframe,
            status: "active",
            naturalLanguage: input.naturalLanguage,
            // Condition ids are positional and only have to be unique within the
            // alert — they key a list in the UI, they are not foreign keys.
            conditions: input.conditions.map((condition, index) => ({
              id: `ac-${index}`,
              label: condition.label,
              state: "pending" as const,
            })),
            // in-app only, which is also the column default. This wrote ["push", "in-app"],
            // and the detail page rendered it back as the trader's delivery configuration
            // and promised to push a notification through both. The form collects no
            // channels, there is no push registration and there is no sender, so the widest
            // honest claim is the one channel the app could in principle satisfy itself.
            channels: ["in-app"],
          },
          userId,
        ),
      )
      .select(ALERT_COLUMNS)
      .single();

    if (error) fail("create the alert", error);
    return toAlert(data as unknown as AlertRow);
  },

  /**
   * Pause, resume, or mark an alert.
   *
   * triggered_at is set the first time an alert reaches "triggered" and never
   * cleared afterwards — it records that the alert fired once, which stays true
   * after the alert is paused or resumed.
   */
  async setStatus(id: string, status: AlertStatus): Promise<Alert> {
    const { data, error } = await getSupabase()
      .from("alerts")
      .update({
        status,
        ...(status === "triggered" ? { triggered_at: new Date().toISOString() } : {}),
      })
      .eq("id", id)
      .select(ALERT_COLUMNS)
      .single();

    if (error) fail("update the alert", error);
    return toAlert(data as unknown as AlertRow);
  },
};
