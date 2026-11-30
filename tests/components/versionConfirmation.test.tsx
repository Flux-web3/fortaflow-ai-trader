/**
 * AC-SB-24: the strategy page's confirmation state for the CURRENT version. Unconfirmed says
 * it cannot be backtested and opens the shared review of the stored definition; confirmed
 * says so with its date.
 */
import { describe, expect, test } from "bun:test";
import { withDom } from "./dom";
import type { Strategy, StrategyDefinition } from "../../src/lib/types/index.ts";

const { render, screen, fireEvent } = await withDom();
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { VersionConfirmation } =
  await import("../../src/components/strategy/builder/VersionConfirmation.tsx");

const definition: StrategyDefinition = {
  name: "Stored",
  description: "",
  market: "Forex",
  instruments: ["EUR/USD"],
  timeframe: "H1",
  sessions: [],
  entryConditions: [
    {
      id: "a",
      category: "indicator",
      subject: "RSI(14)",
      operator: "crosses_above",
      value: "30",
      join: "IF",
    },
  ],
  exitConditions: [],
  actions: [],
  risk: {
    riskPerTradePct: 0,
    maxConcurrentPositions: 1,
    maxDailyLossPct: 0,
    stopLoss: "20 pips",
    takeProfit: "2R",
    positionSizing: "",
  },
};
const strategy = (confirmed: boolean): Strategy =>
  ({
    id: "s1",
    name: "Stored",
    version: "1.1",
    versions: [
      {
        version: "1.0",
        createdAt: "2026-11-18T00:00:00Z",
        changeSummary: "",
        id: "v0",
        definition,
        confirmation: {
          id: "c0",
          confirmedAt: "2026-11-18T00:00:00Z",
          definitionMd5: "x",
          dispositions: [],
        },
      },
      {
        version: "1.1",
        createdAt: "2026-11-19T00:00:00Z",
        changeSummary: "",
        id: "v1",
        definition,
        ...(confirmed
          ? {
              confirmation: {
                id: "c1",
                confirmedAt: "2026-11-19T00:00:00Z",
                definitionMd5: "y",
                dispositions: [],
              },
            }
          : {}),
      },
    ],
  }) as unknown as Strategy;

const mount = (s: Strategy) =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <VersionConfirmation strategy={s} />
    </QueryClientProvider>,
  );

describe("VersionConfirmation (component)", () => {
  test("an edited strategy whose new version is unconfirmed cannot be backtested, despite v1.0", () => {
    mount(strategy(false));
    expect(screen.getByTestId("version-status").textContent).toMatch(
      /Version 1.1 is saved but not confirmed.*cannot be backtested/,
    );
    fireEvent.click(screen.getByRole("button", { name: "Review and confirm version 1.1" }));
    expect(screen.getByText("This is my strategy, exactly as shown above.")).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Confirm version 1.1" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });

  test("a confirmed current version says so", () => {
    mount(strategy(true));
    expect(screen.getByTestId("version-status").textContent).toMatch(
      /Version 1.1 confirmed on .* can be backtested/,
    );
  });
});
