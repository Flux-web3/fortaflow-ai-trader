# FortaFlow — Intelligence Terminal

Faithful implementation of the attached Stitch export: a dark, technical trading-strategy research terminal.

## What the design actually contains

55 screens across desktop and mobile, plus three spec documents that name the "frozen MVP" preferred variants. I'll build the preferred variants and drop the alternates:

- Auth: main (email / Google / Apple), email step, returning-user states, mobile auth
- Onboarding: welcome, decision (Build First Strategy / Skip for Now), AI strategy creation
- Command Center dashboard (connected variant) + mobile dashboard
- Strategy library (connected) and strategy detail with IF/AND/THEN logic tree + version timeline
- AI Strategy Builder V2 (natural language -> structured breakdown)
- Backtest workspace, processing state, results V2, comparison, session history
- Alerts dashboard, AI alert builder, alert detail/monitoring, triggered-alert overlay
- Journal overview, 3-step Log Trade flow, trade review deep-dive
- Enhanced analytics dashboard (P&L heatmap, session bars, strategy distribution)
- Settings

## Design system (taken directly from the export)

- Dark-only Material-style token set: background `#111317`, surface-container `#1e2024`, surface-container-low `#1a1c20`, surface-bright `#37393e`, outline `#8c909f`, on-background `#e2e2e8`
- Primary `#adc6ff` (accent blue), secondary/success `#4edea3`, error `#ffb4ab`, 8px radius
- Type: Hanken Grotesk (headings), Inter (body), JetBrains Mono (all numerics — the design uses mono for every metric)
- Navigation: fixed 280px desktop sidebar (Overview, Journal, Strategies, Backtests, Alerts, Analytics + AI Copilot, with Settings/Help/Profile pinned to the bottom); 5-item bottom bar on mobile (Home, Journal, Strategies, Alerts, AI Chat)

All tokens go into `src/styles.css` as theme variables; fonts load via `<link>` in the root route.

## Architecture

```text
src/
  lib/types/        strategy, condition, backtest, alert, journal, analytics models
  lib/services/     auth, strategy, backtest, alert, journal, analytics, ai (mock impls
                    behind interfaces, swappable for real APIs later)
  lib/mock/         centralized realistic seed data
  components/ui/    tokens-aligned primitives (MetricCard, DataTable, Panel, StatusPill,
                    LogicTree, EquityCurve, Sparkline, SegmentedControl, AIInsightCard)
  components/layout/ AppSidebar, MobileTabBar, AppShell, PageHeader
  routes/           file-based routes, _authenticated gate
```

Strategy model is structured, not text: id, name, description, market, timeframe, entry/exit condition trees (IF / AND / OR / THEN nodes), risk rules, sizing, SL/TP, filters, tags, status, version list, backtest ids, alert config. Every version is appended, never overwritten — the detail page's version timeline reads from it.

Routes: `/` auth, `/onboarding/*`, `/dashboard`, `/strategies`, `/strategies/$id`, `/strategies/new` (AI builder), `/backtests`, `/backtests/$id`, `/backtests/compare`, `/alerts`, `/alerts/new`, `/alerts/$id`, `/journal`, `/journal/log`, `/journal/$id`, `/analytics`, `/settings`.

Auth is an app-level context over `authService` with a mock provider; swapping in real auth later touches only that service.

## Build order

1. Design tokens, fonts, app shell (sidebar + mobile tab bar), UI primitives
2. Auth + onboarding flow with auth context and route gate
3. Types, mock data, service layer
4. Command Center dashboard (desktop + mobile layouts)
5. Strategy library, strategy detail (logic tree + versioning), AI builder
6. Backtest workspace -> processing -> results V2 -> comparison, session history
7. Alerts (dashboard, AI builder, detail/monitoring, triggered overlay)
8. Journal (overview, 3-step log flow, trade deep-dive)
9. Analytics + Settings
10. Responsive pass against the mobile screens, SEO head metadata per route

## Notes

- Mock data only in this pass (realistic instruments, sessions, R-multiples — no placeholder text). No backend is provisioned; Lovable Cloud can be added later behind the same services without UI changes.
- Charts (equity curve, drawdown, R-distribution, heatmap, scatter) render with Recharts styled to the export's look.
- This is a large build; I'll work through the order above in sequence within this session.
