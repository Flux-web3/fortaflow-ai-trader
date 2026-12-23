/**
 * The person's choice about product measurement, and the three moments only the browser can
 * see (migration 0030). Off unless VITE_PRODUCT_MEASUREMENT_ENABLED=true, and even then the
 * database records nothing without the owner's switch AND this person's consent.
 */
import { PRODUCT_MEASUREMENT_ENABLED } from "@/lib/operations/flags";
import { getSupabase } from "@/lib/supabase/client";

export interface MeasurementStatus {
  enabled: boolean;
  noticeVersion: string | null;
  /** This person's latest answer to the current notice. */
  consent: "granted" | "revoked" | null;
}

export type PresentationEvent =
  "backtest_result_viewed" | "stress_scenario_completed" | "planned_vs_actual_viewed";

export const productMeasurementService = {
  async status(): Promise<MeasurementStatus> {
    const { data, error } = await getSupabase().rpc("product_measurement_status").maybeSingle();
    if (error) throw new Error("Could not read your measurement choice.");
    const row = data as {
      enabled: boolean;
      notice_version: string | null;
      consent: "granted" | "revoked" | null;
    } | null;
    return {
      enabled: row?.enabled === true,
      noticeVersion: row?.notice_version ?? null,
      consent: row?.consent ?? null,
    };
  },

  async choose(state: "granted" | "revoked", noticeVersion: string): Promise<void> {
    const { error } = await getSupabase().rpc("record_product_measurement_consent", {
      p_state: state,
      p_notice_version: noticeVersion,
    });
    if (error) throw new Error("Could not save your choice. Nothing changed.");
  },

  /** Best effort: a screen must never fail or wait because of this. */
  async present(event: PresentationEvent, subjectId: string): Promise<void> {
    if (!PRODUCT_MEASUREMENT_ENABLED) return;
    try {
      await getSupabase().rpc("record_presentation_event", {
        p_event: event,
        p_event_id: crypto.randomUUID(),
        p_subject: subjectId,
      });
    } catch {
      // Deliberately nothing.
    }
  },
};
