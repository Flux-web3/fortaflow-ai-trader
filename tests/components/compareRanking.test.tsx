/**
 * Compare page ranking presentation: what the page may claim about which run is ahead.
 *
 * - A run with no trades is never ranked or marked best, and no leader is named.
 * - Level scores are shown as a tie, not as whichever run the sort put first.
 * - A matrix value is "best" only against another run with trades; values that print the
 *   same are "tied".
 * - The trophy goes only to a firm (non-provisional) lead.
 */
import { describe, expect, test } from "bun:test";
import { withDom } from "./dom";
import {
  listNames,
  markRow,
  rankingState,
  type RankableRun,
} from "../../src/components/backtest/rankingRules.ts";
import type { ComparisonVerdict } from "../../src/lib/services/index.ts";

const { render, screen } = await withDom();
const { CompareRanking } = await import("../../src/components/backtest/CompareRanking.tsx");

const run = (id: string, totalTrades: number, score: number): RankableRun => ({
  id,
  name: `Run ${id}`,
  totalTrades,
  score,
});

describe("rankingState", () => {
  test("any run without trades means nothing is ranked", () => {
    expect(rankingState([run("a", 40, 12), run("b", 0, 0)], 30)).toEqual({
      kind: "no-trades",
      withoutTrades: ["Run b"],
    });
    expect(rankingState([run("a", 0, 0), run("b", 0, 0)], 30)).toEqual({
      kind: "no-trades",
      withoutTrades: ["Run a", "Run b"],
    });
  });

  test("level top scores are a tie, including float noise", () => {
    expect(rankingState([run("a", 40, 10), run("b", 50, 10)], 30)).toEqual({
      kind: "tie",
      tied: ["Run a", "Run b"],
    });
    expect(
      rankingState([run("a", 40, 0.1 + 0.2), run("b", 40, 0.3), run("c", 40, -5)], 30),
    ).toEqual({ kind: "tie", tied: ["Run a", "Run b"] });
  });

  test("a clear leader is ranked; provisional below the sample floor", () => {
    expect(rankingState([run("a", 40, 3), run("b", 60, 9)], 30)).toEqual({
      kind: "ranked",
      winnerId: "b",
      provisional: false,
    });
    expect(rankingState([run("a", 12, 3), run("b", 60, 9)], 30)).toEqual({
      kind: "ranked",
      winnerId: "b",
      provisional: true,
    });
  });
});

describe("markRow", () => {
  const cell = (num: number, display = String(num), ranked = true) => ({ num, display, ranked });

  test("one clear best", () => {
    expect(markRow([cell(1), cell(3), cell(2)], true)).toEqual([null, "best", null]);
    expect(markRow([cell(1), cell(3), cell(2)], false)).toEqual(["best", null, null]);
  });

  test("level values are tied, not best", () => {
    expect(markRow([cell(0), cell(0)], true)).toEqual(["tied", "tied"]);
    expect(markRow([cell(5), cell(5), cell(1)], true)).toEqual(["tied", "tied", null]);
  });

  test("values that print the same are tied even if they differ past the shown precision", () => {
    expect(markRow([cell(1.234, "1.23"), cell(1.231, "1.23")], true)).toEqual(["tied", "tied"]);
  });

  test("runs without trades are never marked, and one ranked run is not a comparison", () => {
    expect(markRow([cell(0, "0", false), cell(0, "0", false)], true)).toEqual([null, null]);
    expect(markRow([cell(4), cell(0, "0", false)], true)).toEqual([null, null]);
    expect(markRow([cell(4), cell(9, "9", false), cell(2)], true)).toEqual(["best", null, null]);
  });

  test("an infinite profit factor can lead; NaN is ignored", () => {
    expect(markRow([cell(Infinity, "∞"), cell(2)], true)).toEqual(["best", null]);
    expect(markRow([cell(NaN, "—"), cell(2), cell(1)], true)).toEqual([null, "best", null]);
  });
});

test("listNames joins with commas and a final 'and'", () => {
  expect(listNames(["A"])).toBe("A");
  expect(listNames(["A", "B"])).toBe("A and B");
  expect(listNames(["A", "B", "C"])).toBe("A, B and C");
});

describe("<CompareRanking>", () => {
  const verdict: ComparisonVerdict = {
    winnerId: "b",
    headline: "Run b ranks higher on this comparison",
    body: "Body text.",
    notes: ["A note."],
    provisional: false,
  };
  const noop = () => {};

  test("no trades: says so and names no leader, even if a verdict arrived", () => {
    render(
      <CompareRanking
        state={{ kind: "no-trades", withoutTrades: ["Run a"] }}
        verdict={verdict}
        failed={false}
        onRetry={noop}
      />,
    );
    expect(screen.getByText("Not ranked: no trades to compare")).toBeTruthy();
    expect(screen.queryByText(/ranks higher/)).toBeNull();
  });

  test("tie: shows the tie, not the verdict's headline", () => {
    render(
      <CompareRanking
        state={{ kind: "tie", tied: ["Run a", "Run b"] }}
        verdict={verdict}
        failed={false}
        onRetry={noop}
      />,
    );
    expect(screen.getByText("Level: Run a and Run b rank the same")).toBeTruthy();
    expect(screen.queryByText(/ranks higher/)).toBeNull();
  });

  test("ranked: shows the verdict, labelled provisional when it is", () => {
    render(
      <CompareRanking
        state={{ kind: "ranked", winnerId: "b", provisional: true }}
        verdict={verdict}
        failed={false}
        onRetry={noop}
      />,
    );
    expect(screen.getByText("Run b ranks higher on this comparison")).toBeTruthy();
    expect(screen.getByText("Provisional ranking")).toBeTruthy();
  });

  test("a verdict naming a different leader than the page is not shown", () => {
    const { container } = render(
      <CompareRanking
        state={{ kind: "ranked", winnerId: "a", provisional: false }}
        verdict={verdict}
        failed={false}
        onRetry={noop}
      />,
    );
    expect(container.textContent).toBe("");
  });

  test("a failed verdict offers a retry", () => {
    render(
      <CompareRanking
        state={{ kind: "ranked", winnerId: "b", provisional: false }}
        verdict={undefined}
        failed
        onRetry={noop}
      />,
    );
    expect(screen.getByText("The ranking did not load.")).toBeTruthy();
    expect(screen.getByRole("button", { name: /try again/i })).toBeTruthy();
  });
});
