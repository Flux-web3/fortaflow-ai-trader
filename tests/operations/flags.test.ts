/** SPR-09 switches: off unless exactly "true", and off means nothing is sent. */
import { describe, expect, mock, test } from "bun:test";
import { join } from "node:path";

// Loaded by path: these modules use the app's own config (aliases, import.meta.env types).
const load = (path: string) => import(join(import.meta.dir, "../..", path));
const {
  ACCOUNT_DATA_UI_ENABLED,
  BACKTEST_ATTEMPTS_ENABLED,
  parseFlag,
  PRODUCT_MEASUREMENT_ENABLED,
} = (await load("src/lib/operations/flags.ts")) as Record<string, boolean> & {
  parseFlag: (raw: unknown) => boolean;
};
interface Recorder {
  begin(timeframe: string): void;
  stage(stage: string, detail?: { provider?: string; bars?: number }): void;
  finish(state: string, detail: { reason?: string; backtestId?: string }): void;
}
const { attemptRecorder } = (await load("src/lib/services/backtestAttemptService.ts")) as {
  attemptRecorder: (id: string, on: boolean, rpc: (name: string) => Promise<unknown>) => Recorder;
};

describe("flags", () => {
  test("only the exact word turns one on", () => {
    for (const off of [undefined, null, "", "1", "TRUE", "yes", "false", true])
      expect(parseFlag(off)).toBe(false);
    expect(parseFlag(" true ")).toBe(true);
  });
  test("this build, with none set, has all three off", () => {
    if (process.env["VITE_BACKTEST_ATTEMPTS_ENABLED"]) return;
    expect([
      ACCOUNT_DATA_UI_ENABLED,
      BACKTEST_ATTEMPTS_ENABLED,
      PRODUCT_MEASUREMENT_ENABLED,
    ]).toEqual([false, false, false]);
  });
});

describe("attempt recorder", () => {
  test("sends nothing when off", async () => {
    const rpc = mock(async () => ({}));
    const r = attemptRecorder("id", false, rpc);
    r.begin("H1");
    r.finish("failed", { reason: "unknown" });
    await Bun.sleep(1);
    expect(rpc).not.toHaveBeenCalled();
  });
  test("reports in order and survives a failing report", async () => {
    const seen: string[] = [];
    const r = attemptRecorder("id", true, async (name) => {
      seen.push(name);
      if (seen.length === 1) throw new Error("offline");
    });
    r.begin("H1");
    r.stage("replay", { provider: "someone-else", bars: 5 });
    r.finish("succeeded", { backtestId: "b" });
    await Bun.sleep(5);
    expect(seen).toEqual([
      "begin_backtest_attempt",
      "advance_backtest_attempt",
      "finish_backtest_attempt",
    ]);
  });
});
