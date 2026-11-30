/**
 * AC-SB-24: unconfirmed-backtest prevention in the UI. Only the CURRENT version's
 * confirmation counts; an older confirmed version does not make an edited strategy runnable.
 */
import { describe, expect, test } from "bun:test";
import { withDom } from "./dom";
import { backtestEligibility } from "../../src/lib/backtest/eligibility.ts";

const { render, screen } = await withDom();
const { BacktestEligibilityNotice } =
  await import("../../src/components/backtest/BacktestEligibilityNotice.tsx");

const v = (version: string, confirmed: boolean) => ({
  version,
  createdAt: "2026-11-19T00:00:00Z",
  changeSummary: "",
  ...(confirmed
    ? {
        confirmation: {
          id: "c",
          confirmedAt: "2026-11-19T00:00:00Z",
          definitionMd5: "x",
          dispositions: [],
        },
      }
    : {}),
});

describe("backtestEligibility", () => {
  test("no strategy chosen, still loading, confirmed, unconfirmed", () => {
    expect(backtestEligibility("", undefined, false)).toBe("none");
    expect(backtestEligibility("s1", undefined, true)).toBe("checking");
    expect(backtestEligibility("s1", { version: "1.0", versions: [v("1.0", true)] }, false)).toBe(
      "confirmed",
    );
    expect(backtestEligibility("s1", { version: "1.0", versions: [v("1.0", false)] }, false)).toBe(
      "unconfirmed",
    );
  });

  test("an older confirmed version does not make the current one eligible", () => {
    const detail = { version: "1.1", versions: [v("1.0", true), v("1.1", false)] };
    expect(backtestEligibility("s1", detail, false)).toBe("unconfirmed");
  });
});

describe("BacktestEligibilityNotice (component)", () => {
  test("unconfirmed: says it cannot be backtested and offers the confirm link", () => {
    render(
      <BacktestEligibilityNotice
        eligibility="unconfirmed"
        version="1.1"
        confirmLink={<a href="/strategies/s1">Review and confirm it</a>}
      />,
    );
    expect(screen.getByText(/Version 1.1 of this strategy is not confirmed/)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Review and confirm it" })).toBeTruthy();
  });

  test("confirmed, checking and none", () => {
    const { rerender, container } = render(
      <BacktestEligibilityNotice eligibility="confirmed" version="2.0" confirmLink={null} />,
    );
    expect(screen.getByText("Version 2.0 is confirmed and can be backtested.")).toBeTruthy();
    rerender(
      <BacktestEligibilityNotice eligibility="checking" version={undefined} confirmLink={null} />,
    );
    expect(screen.getByText(/Checking whether this version is confirmed/)).toBeTruthy();
    rerender(
      <BacktestEligibilityNotice eligibility="none" version={undefined} confirmLink={null} />,
    );
    expect(container.textContent).toBe("");
  });
});
