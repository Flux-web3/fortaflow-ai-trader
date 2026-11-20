/**
 * AC-SB-24: the shared review's confirmation eligibility. Blocking items cannot be waived;
 * every open item needs a disposition and the attestation; unsupported (day/clock) rules are
 * shown with their reason and dispositions, never hidden.
 */
import { describe, expect, mock, test } from "bun:test";
import { withDom } from "./dom";
import type { ReviewItem } from "../../src/lib/strategy/confirmation.ts";

const { render, screen, fireEvent } = await withDom();
const { StrategyReview } = await import("../../src/components/strategy/builder/StrategyReview.tsx");

const definition = {
  name: "Review fixture",
  description: "Long when RSI(14) crosses above 30, only on Fridays.",
  market: "Forex",
  instruments: ["EUR/USD"],
  timeframe: "H1",
  sessions: [],
  entryConditions: [
    {
      id: "a",
      category: "indicator" as const,
      subject: "RSI(14)",
      operator: "crosses_above" as const,
      value: "30",
      join: "IF" as const,
    },
  ],
  exitConditions: [],
  stopLoss: "20 pips",
  takeProfit: "2R",
  riskPerTradePct: null,
  maxDailyLossPct: null,
  maxBarsInTrade: 12,
  flatAtUtcDayEnd: true,
};
const friday: ReviewItem = {
  key: "unsupported-time-rule:Fridays",
  kind: "unsupported-time-rule",
  subject: "Fridays",
  detail: "Day-of-week rules cannot be tested.",
  blocking: false,
  options: ["acknowledged-limitation", "excluded-from-test"],
};
const noEntry: ReviewItem = {
  key: "no-entry:",
  kind: "no-entry",
  subject: "No testable entry rule",
  detail: "Nothing to test.",
  blocking: true,
  options: [],
};
const confirmButton = () => screen.getByRole("button", { name: "Save and confirm this version" });
const attest = () => screen.getByLabelText("This is my strategy, exactly as shown above.");

describe("StrategyReview (component)", () => {
  test("a blocking item cannot be waived: confirm stays disabled even when attested", () => {
    render(
      <StrategyReview
        definition={definition}
        items={[noEntry, friday]}
        busy={false}
        primaryLabel="Save and confirm this version"
        onConfirm={() => {}}
      />,
    );
    expect(screen.getByText(/Must be fixed before this version can be confirmed/)).toBeTruthy();
    fireEvent.click(screen.getByLabelText("Not part of the strategy I'm testing"));
    fireEvent.click(attest());
    expect((confirmButton() as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/1 item must be fixed first/)).toBeTruthy();
  });

  test("an unsupported day rule is shown with its reason and needs a disposition", () => {
    const onConfirm = mock(() => {});
    render(
      <StrategyReview
        definition={definition}
        items={[friday]}
        busy={false}
        primaryLabel="Save and confirm this version"
        onConfirm={onConfirm}
      />,
    );
    expect(screen.getByText("Fridays")).toBeTruthy();
    expect(screen.getByText("Day-of-week rules cannot be tested.")).toBeTruthy();
    fireEvent.click(attest());
    expect((confirmButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Not part of the strategy I'm testing"));
    expect((confirmButton() as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(confirmButton());
    expect(onConfirm).toHaveBeenCalledWith([
      { kind: "unsupported-time-rule", subject: "Fridays", disposition: "excluded-from-test" },
    ]);
  });

  test("the time-based exits the trader chose are shown in the definition", () => {
    render(
      <StrategyReview
        definition={definition}
        items={[]}
        busy={false}
        primaryLabel="Save and confirm this version"
        onConfirm={() => {}}
      />,
    );
    expect(screen.getByText("close after 12 bars; close at the end of the UTC day")).toBeTruthy();
  });

  test("with nothing open, only the attestation stands between the trader and confirming", () => {
    render(
      <StrategyReview
        definition={definition}
        items={[]}
        busy={false}
        primaryLabel="Save and confirm this version"
        onConfirm={() => {}}
      />,
    );
    expect((confirmButton() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(attest());
    expect((confirmButton() as HTMLButtonElement).disabled).toBe(false);
  });
});
