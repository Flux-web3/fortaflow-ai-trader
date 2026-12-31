/**
 * FFR-070 screens' honest states: an empty evaluation log is "never evaluated" (not "all
 * quiet"), a lagging evaluator says so, a permission error is named as one, and outcome
 * pills carry their words.
 */
import { describe, expect, test } from "bun:test";
import { withDom } from "./dom";

const { render, screen } = await withDom();
const { EvaluatorStatus, OutcomePill, QueryError, SyntheticPill } =
  await import("../../src/components/vieAlerts/shared.tsx");
const { PermissionDenied } = await import("../../src/lib/services/vieAlertService.ts");

const NOW = Date.UTC(2026, 0, 1, 12);

describe("EvaluatorStatus", () => {
  test("rules on, nothing evaluated: says it has never run, not that markets are quiet", () => {
    render(
      <EvaluatorStatus
        lastEvaluatedAt={null}
        rules={[{ timeframe: "5m", enabled: true }]}
        nowMs={NOW}
      />,
    );
    expect(screen.getByText("Your rules have not been evaluated yet.")).toBeTruthy();
    expect(screen.getByText(/says nothing about the markets/)).toBeTruthy();
  });

  test("evaluator behind: flags the list as out of date", () => {
    render(
      <EvaluatorStatus
        lastEvaluatedAt={new Date(NOW - 60 * 60_000).toISOString()}
        rules={[{ timeframe: "5m", enabled: true }]}
        nowMs={NOW}
      />,
    );
    expect(screen.getByText("Evaluation is behind.")).toBeTruthy();
  });

  test("evaluator current: no notice", () => {
    const { container } = render(
      <EvaluatorStatus
        lastEvaluatedAt={new Date(NOW - 60_000).toISOString()}
        rules={[{ timeframe: "5m", enabled: true }]}
        nowMs={NOW}
      />,
    );
    expect(container.textContent).toBe("");
  });
});

describe("QueryError", () => {
  test("permission denied is named as such", () => {
    render(
      <QueryError
        error={new PermissionDenied("load your volume alerts")}
        what="your volume alerts"
      />,
    );
    expect(screen.getByText("You do not have access to this")).toBeTruthy();
  });
  test("other failures say nothing was changed", () => {
    render(<QueryError error={new Error("network down")} what="the log" />);
    expect(screen.getByText("Could not load the log.")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Nothing was changed.");
  });
});

describe("pills", () => {
  test("suppression outcome and synthetic label carry words, not just colour", () => {
    render(
      <>
        <OutcomePill outcome="suppressed_stale" />
        <SyntheticPill />
      </>,
    );
    expect(screen.getByText("Suppressed: stale data")).toBeTruthy();
    expect(screen.getByText("Synthetic data")).toBeTruthy();
  });
});
