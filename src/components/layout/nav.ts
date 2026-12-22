import {
  Activity,
  Bell,
  BookOpen,
  Bot,
  Database,
  GitCompare,
  History,
  LayoutDashboard,
  LineChart,
  Network,
  Plug,
  Settings,
} from "lucide-react";

import { VIE_ALERTS_UI_ENABLED } from "@/lib/vieAlerts/flag";

/**
 * Every destination in the app's navigation, tagged with the group it belongs to.
 *
 * One flat array rather than one per group, because `as const` on a single tuple
 * is what keeps `to` a union of literal route paths — which is the only reason
 * TanStack's `<Link>` can type-check these at all. Grouping happens at render.
 *
 * Its own module, and not a second export from AppSidebar, so that three
 * components can share one table without any of them losing fast refresh.
 *
 * WHAT IS DELIBERATELY NOT HERE
 * Three things were asked for and left out, because a nav item that goes nowhere
 * is worse than a missing one:
 *
 * - Markets. There is no `/markets` route and no price-chart component anywhere in
 *   the app. That is a real product gap, not a wiring gap, and it does not get a
 *   placeholder in the meantime.
 * - Strategy DNA (`/strategies/$strategyId/dna`) and Stress Tests
 *   (`/backtests/$backtestId/stress-test`). Both are per-entity: neither can be
 *   reached without first choosing a strategy or a run, so a flat entry point
 *   would have nothing to point at. They belong on the detail pages that own the
 *   entity, which is where they already are.
 *
 * Help and Profile are gone for the inverse reason — they existed, and both
 * pointed at `/settings`, so the rail listed one destination three times under
 * three different names and two of the labels were false.
 */
const allNav = [
  { group: "workspace", to: "/dashboard", label: "Dashboard", icon: LayoutDashboard },
  { group: "workspace", to: "/strategies", label: "Strategies", icon: Network },
  { group: "workspace", to: "/backtests", label: "Backtests", icon: History },
  // Device-local personal datasets (FFB-131): imported files never leave this browser.
  { group: "workspace", to: "/data", label: "Personal data", icon: Database },
  { group: "workspace", to: "/journal", label: "Journal", icon: BookOpen },
  { group: "workspace", to: "/alerts", label: "Alerts", icon: Bell },
  /*
   * Analytics and the coach are grouped together because the coach is not a
   * feature category of its own — it is "conversational analysis over your own
   * trading record", which is the analytics page's job done by asking instead of
   * by reading. Putting it here also retires the odd special case it used to be:
   * a single link below a divider, in its own colour, outside every group.
   */
  { group: "analysis", to: "/analytics", label: "Analytics", icon: LineChart },
  // FFR-070: unusual crypto turnover, with evidence. A clue to investigate, not a signal to
  // trade, so it sits with analysis rather than with the trader's own workspace records.
  { group: "analysis", to: "/vie-alerts", label: "Volume alerts", icon: Activity },
  { group: "analysis", to: "/copilot", label: "AI Coach", icon: Bot },
  // Configured once and then forgotten, unlike everything above it.
  { group: "account", to: "/accounts", label: "Accounts", icon: Plug },
  { group: "account", to: "/settings", label: "Settings", icon: Settings },
] as const;

/**
 * The navigation for a build. Volume alerts appear only when their UI is switched on
 * (VITE_VIE_ALERTS_UI_ENABLED=true, see src/lib/vieAlerts/flag.ts): a production build
 * made before migration 0026 is applied must not link to pages it cannot serve.
 */
export function navFor(flags: { vieAlertsUi: boolean }) {
  return allNav.filter((item) => item.to !== "/vie-alerts" || flags.vieAlertsUi);
}

export const primaryNav = navFor({ vieAlertsUi: VIE_ALERTS_UI_ENABLED });

export const navGroups = [
  { id: "workspace", label: "Workspace" },
  { id: "analysis", label: "Analysis" },
  { id: "account", label: "Account" },
] as const;

/**
 * The five destinations MobileTabBar shows, derived from the table above rather
 * than listed again beside it.
 *
 * That is the point: the phone gets the same five workspace surfaces in the same
 * order with the same icons and labels as the rail, and it stays that way because
 * there is only one list to edit. A hand-maintained copy is how `/backtests` came
 * to be missing from the tab bar in the first place — it was added to the rail and
 * the second list was never updated.
 */
export const workspaceNav = primaryNav.filter((item) => item.group === "workspace");

/**
 * `/backtests/compare` had zero inbound links anywhere in the app — a finished
 * route nobody could reach.
 *
 * A child of Backtests rather than a peer: comparing runs is something you do to a
 * run history, not a separate area of the product, and promoting it to the top
 * level would imply otherwise.
 */
export const compareNav = {
  to: "/backtests/compare",
  label: "Compare runs",
  icon: GitCompare,
} as const;

/**
 * The phone's bottom bar: the workspace list minus Alerts. The grid holds five, and
 * Personal data made the workspace six, so the sixth wrapped onto a second row under
 * the bar. Alerts is the one to leave because it has a permanent duplicate in
 * AppShell's header (the bell is shown at every width), which no other workspace
 * destination has.
 */
export const mobileTabNav = workspaceNav.filter((item) => item.to !== "/alerts");
