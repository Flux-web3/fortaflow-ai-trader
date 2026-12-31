# Product measurement (FFB-021)

**Switched off, and nothing is recorded.** Recording needs all three: the build switch
`VITE_PRODUCT_MEASUREMENT_ENABLED=true`, the owner's row in `product_measurement_settings`, and the
person's own consent. Events stay in our database. No analytics vendor is involved.

## Events

Most are written by the database when the thing really happens, so a click cannot fake one. Three
only the browser can see are marked _client_. An event holds its name, a time, the person and a few
fixed words. It never holds rules, instruments, prices, results or notes.

The list and each event's allowed fields are in `product_event_types`. Two names are proposals that
the canonical taxonomy lacks: `strategy_rules_confirmed` and `planned_vs_actual_viewed` (_client_).
`backtest_result_viewed` and `stress_scenario_completed` are the other two _client_ events.

## Measures

| Measure                                       | Query                                     | Counted over                                                                  |
| --------------------------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------- |
| Activation funnel                             | `kpi_activation_funnel(from, to)`         | People who consented and entered in the window, minus staff and test accounts |
| North Star: reproducibly evaluated strategies | `kpi_reproducibly_evaluated_strategies()` | Strategies with a run that can be repeated from an approved source            |
| Return use                                    | `kpi_return_use(from, to, day)`           | People whose day N has fully passed                                           |
| Coverage                                      | `product_event_coverage(from, to)`        | How much of the real activity the events saw                                  |

- Report coverage beside every measure. People who refused consent are missing, so these are not
  totals.
- `approved_evaluation_sources` is empty, so the North Star is **0**. A profitable backtest never
  counts for more than a losing one.
- The 30% activation figure is a hypothesis. Do not report it as a target.

## Turning it on

First approve: the names above, opt-in as the consent model, a retention period, the notice text and
a privacy review. Then add the settings row with that notice version, retention period and review
reference. `product_events_purge()` deletes events past the period; it needs a schedule.
