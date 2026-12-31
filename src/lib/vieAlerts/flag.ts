import { notFound } from "@tanstack/react-router";

/**
 * FFR-070 volume alerts: is the UI part of this build?
 *
 * A build-time, fail-closed switch. Only the exact value `true` (surrounding whitespace
 * ignored) turns the alerts UI on. Unset, empty, `false`, `1`, `yes`, `TRUE` or anything
 * else leaves it off, so a production build made from `main` stays dark until someone
 * deliberately sets `VITE_VIE_ALERTS_UI_ENABLED=true` for that environment, AFTER the
 * backend release prerequisites (migration 0026 and the rest of
 * docs/operations/vie-alerts-runbook.md) are met.
 *
 * NOT an authorization boundary. It is a VITE_ value compiled into public JavaScript, and
 * flipping it grants nothing: the database's RLS policies and service_role-only functions
 * decide what anyone can read or write, flag or no flag. It exists so the UI never sends
 * queries for tables a given environment does not have yet.
 */
export function parseVieAlertsUiFlag(raw: unknown): boolean {
  return typeof raw === "string" && raw.trim() === "true";
}

export const VIE_ALERTS_UI_ENABLED = parseVieAlertsUiFlag(
  import.meta.env.VITE_VIE_ALERTS_UI_ENABLED,
);

export const VIE_ALERTS_DISABLED_MESSAGE = "Volume alerts are not available in this build.";

/**
 * `beforeLoad` for every /vie-alerts route. When the UI is off the route is a plain "not
 * found": TanStack stops before the component (and so every query in it) is rendered.
 */
export function vieAlertsRouteGuard(enabled: boolean = VIE_ALERTS_UI_ENABLED): void {
  if (!enabled) throw notFound();
}

/** Second line of defence in the data layer: refuse before any Supabase call is made. */
export function assertVieAlertsUiEnabled(enabled: boolean = VIE_ALERTS_UI_ENABLED): void {
  if (!enabled) throw new Error(VIE_ALERTS_DISABLED_MESSAGE);
}
