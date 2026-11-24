/**
 * AC-SB-24 / FFB-053: the backtest form's risk field as the form wires it
 * (useRiskPrecedence). A late profile read never overwrites a typed value; switching
 * strategy keeps it; "Use the default" returns to the precedence.
 */
import { describe, expect, test } from "bun:test";
import { withDom } from "./dom";

const { render, screen, fireEvent } = await withDom();
const { useRiskPrecedence } = await import("../../src/hooks/use-risk-precedence.ts");

function Field(props: {
  strategyRisk: number | null;
  profileRisk: number | null;
  profilePending: boolean;
}) {
  const { risk, setOverride, reset } = useRiskPrecedence(props);
  return (
    <div>
      <label htmlFor="r">Risk</label>
      <input id="r" value={risk.display} onChange={(e) => setOverride(e.target.value)} />
      <p data-testid="source" data-source={risk.source}>
        {risk.explanation}
      </p>
      <button type="button" onClick={reset}>
        Use the default
      </button>
    </div>
  );
}
const input = () => screen.getByLabelText("Risk") as HTMLInputElement;
const source = () => screen.getByTestId("source").getAttribute("data-source");

describe("useRiskPrecedence (component)", () => {
  test("a delayed profile read never overwrites what the trader typed", () => {
    const { rerender } = render(<Field strategyRisk={null} profileRisk={null} profilePending />);
    expect(source()).toBe("fallback");
    expect(screen.getByTestId("source").textContent).toMatch(/loads/);
    fireEvent.change(input(), { target: { value: "3" } });
    rerender(<Field strategyRisk={null} profileRisk={1.5} profilePending={false} />);
    expect(input().value).toBe("3");
    expect(source()).toBe("override");
    fireEvent.click(screen.getByRole("button", { name: "Use the default" }));
    expect(input().value).toBe("1.5");
    expect(source()).toBe("profile");
  });

  test("a strategy's declared risk outranks the profile; switching strategy keeps a typed value", () => {
    const { rerender } = render(
      <Field strategyRisk={0.75} profileRisk={1.5} profilePending={false} />,
    );
    expect(input().value).toBe("0.75");
    expect(source()).toBe("strategy");
    fireEvent.change(input(), { target: { value: "2" } });
    rerender(<Field strategyRisk={0.5} profileRisk={1.5} profilePending={false} />);
    expect(input().value).toBe("2");
    fireEvent.click(screen.getByRole("button", { name: "Use the default" }));
    expect(input().value).toBe("0.5");
  });
});
