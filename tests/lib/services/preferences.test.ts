/**
 * FFB-053 preference persistence, against a stub of the Supabase client (the real
 * database path is covered by the browser journeys against local PostgREST).
 *
 * - a save that matched no row is a failure, not a success (PostgREST answers 200 + []);
 * - a save returns what the database holds, not what was sent;
 * - the strict read never presents a default as the trader's stored answer.
 */
import { beforeEach, describe, expect, mock, test } from "bun:test";

type Result = { data: unknown; error: { message: string } | null };
let updateResult: Result = { data: [], error: null };
let selectResult: Result = { data: null, error: null };
const updates: unknown[] = [];

const builder = {
  update(values: unknown) {
    updates.push(values);
    return {
      eq: () => ({ select: async () => updateResult }),
    };
  },
  select: () => ({ maybeSingle: async () => selectResult }),
};

mock.module("@/lib/supabase/client", () => ({
  getSupabase: () => ({ from: () => builder }),
  requireUserId: async () => "00000000-0000-0000-0000-000000000001",
}));

const { profileService } = await import("../../../src/lib/services/profileService.ts");

beforeEach(() => {
  updates.length = 0;
  updateResult = { data: [], error: null };
  selectResult = { data: null, error: null };
});

describe("savePreferences", () => {
  test("an update that matched no row is reported as a failure", async () => {
    updateResult = { data: [], error: null };
    await expect(
      profileService.savePreferences({ markets: ["Forex"], styles: [], riskPct: 1 }),
    ).rejects.toThrow(/not found/);
  });

  test("a database error is reported with its message", async () => {
    updateResult = { data: null, error: { message: "permission denied" } };
    await expect(
      profileService.savePreferences({ markets: [], styles: [], riskPct: 1 }),
    ).rejects.toThrow(/permission denied/);
  });

  test("invalid risk is refused before anything is sent", async () => {
    for (const riskPct of [0, -1, 101, Number.NaN]) {
      await expect(
        profileService.savePreferences({ markets: [], styles: [], riskPct }),
      ).rejects.toThrow(/between 0 and 100/);
    }
    expect(updates).toHaveLength(0);
  });

  test("all three answers go in one update and the stored row is returned", async () => {
    updateResult = {
      data: [{ markets: ["Forex", "Crypto"], styles: ["Swing"], risk_pct: "0.5" }],
      error: null,
    };
    const stored = await profileService.savePreferences({
      markets: ["Forex", "forex", "Crypto"],
      styles: ["Swing"],
      riskPct: 0.5,
    });
    expect(updates).toEqual([{ markets: ["Forex", "Crypto"], styles: ["Swing"], risk_pct: 0.5 }]);
    expect(stored).toEqual({ markets: ["Forex", "Crypto"], styles: ["Swing"], riskPct: 0.5 });
  });
});

describe("readPreferences (strict)", () => {
  test("a read error throws instead of returning defaults", async () => {
    selectResult = { data: null, error: { message: "network down" } };
    await expect(profileService.readPreferences()).rejects.toThrow(/network down/);
  });

  test("a missing profile throws instead of returning defaults", async () => {
    selectResult = { data: null, error: null };
    await expect(profileService.readPreferences()).rejects.toThrow(/could not be found/);
  });

  test("a stored row is returned as stored", async () => {
    selectResult = {
      data: { markets: ["Equities"], styles: [], risk_pct: 2 },
      error: null,
    };
    expect(await profileService.readPreferences()).toEqual({
      markets: ["Equities"],
      styles: [],
      riskPct: 2,
    });
  });
});
