/**
 * AC-SB-24 / FFB-053: Settings preferences. A failed read shows the error and a retry, never
 * defaults; edits are flagged unsaved; a failed save keeps the edits and offers a retry; a
 * successful save sends exactly the edited values. Market interest shows what is actually
 * backtestable and enables nothing.
 */
import { describe, expect, mock, test } from "bun:test";
import { withDom } from "./dom";
import type { TradingPreferences } from "../../src/lib/services/profileService.ts";

const { render, screen, fireEvent, eventually } = await withDom();
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { PreferencesPanel } = await import("../../src/components/settings/PreferencesPanel.tsx");

const stored: TradingPreferences = {
  markets: ["Forex", "Equities"],
  styles: ["Swing"],
  riskPct: 0.5,
};

function mount(
  service: Parameters<typeof PreferencesPanel>[0] extends infer P
    ? NonNullable<P> extends { service?: infer S }
      ? NonNullable<S>
      : never
    : never,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <PreferencesPanel service={service} />
    </QueryClientProvider>,
  );
}

describe("PreferencesPanel (component)", () => {
  test("a failed read shows the error and a retry, never defaults; retry loads", async () => {
    let calls = 0;
    const readPreferences = mock(async () => {
      calls += 1;
      if (calls === 1) throw new Error("Could not load your trading preferences: network down");
      return stored;
    });
    mount({ readPreferences, savePreferences: mock(async (p: TradingPreferences) => p) });
    await eventually(() => screen.getByText(/network down/));
    expect(screen.queryByTestId("preferences-form")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await eventually(() => screen.getByTestId("preferences-form"));
    expect((screen.getByLabelText("Default risk per trade (%)") as HTMLInputElement).value).toBe(
      "0.5",
    );
  });

  test("market interest is labelled with what is backtestable; equities enable nothing", async () => {
    mount({
      readPreferences: mock(async () => stored),
      savePreferences: mock(async (p: TradingPreferences) => p),
    });
    const coverage = await eventually(() => screen.getByTestId("market-coverage"));
    expect(coverage.textContent).toMatch(/Forex:.*EUR\/USD, GBP\/USD, USD\/JPY/);
    expect(coverage.textContent).toMatch(/Equities:.*does not enable any instrument/);
  });

  test("a failed save keeps the edits and says so; retry sends exactly the edited values", async () => {
    let saves = 0;
    const savePreferences = mock(async (p: TradingPreferences) => {
      saves += 1;
      if (saves === 1) throw new Error("Could not save your trading preferences: injected");
      return p;
    });
    mount({ readPreferences: mock(async () => stored), savePreferences });
    await eventually(() => screen.getByTestId("preferences-form"));
    fireEvent.change(screen.getByLabelText("Default risk per trade (%)"), {
      target: { value: "1.5" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Crypto" }));
    expect(screen.getByTestId("preferences-dirty")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save preferences" }));
    const failure = await eventually(() => screen.getByTestId("preferences-save-failure"));
    expect(failure.textContent).toMatch(/Not saved.*injected.*still here/);
    expect((screen.getByLabelText("Default risk per trade (%)") as HTMLInputElement).value).toBe(
      "1.5",
    );
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await eventually(() => expect(saves).toBe(2));
    expect(savePreferences.mock.calls[1]![0]).toEqual({
      markets: ["Forex", "Equities", "Crypto"],
      styles: ["Swing"],
      riskPct: 1.5,
    });
  });

  test("an invalid risk cannot be saved and says why", async () => {
    mount({
      readPreferences: mock(async () => stored),
      savePreferences: mock(async (p: TradingPreferences) => p),
    });
    await eventually(() => screen.getByTestId("preferences-form"));
    fireEvent.change(screen.getByLabelText("Default risk per trade (%)"), {
      target: { value: "0" },
    });
    expect(screen.getByText(/Enter a percentage above 0/)).toBeTruthy();
    expect(
      (screen.getByRole("button", { name: "Save preferences" }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});
