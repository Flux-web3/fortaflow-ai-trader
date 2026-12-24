/**
 * FFB-022 (NAC-001.4): the coach sends Anthropic what the privacy notice says and no more.
 *
 * Every private field of the trader's records carries a marker. The real statistics code runs
 * over them, and no marker may appear in what would be sent. The control shows that the fields
 * the notice does disclose are there, so an empty payload cannot pass.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Loaded by path: these modules use the app's own config (aliases, import.meta.env types).
const ROOT = join(import.meta.dir, "../..");
const service = async <T>(file: string, name: string) =>
  ((await import(join(ROOT, "src/lib/services", file))) as Record<string, T>)[name] as T;
const journal = await service<{ list(): Promise<unknown> }>("journalService.ts", "journalService");
const strategies = await service<{ list(): Promise<unknown> }>(
  "strategyService.ts",
  "strategyService",
);
const runs = await service<{ list(): Promise<unknown> }>("backtestService.ts", "backtestService");
const profile = await service<{ startingEquityState(): Promise<unknown> }>(
  "profileService.ts",
  "profileService",
);
const coach = await service<{ buildContext(): Promise<unknown> }>(
  "coachService.ts",
  "coachService",
);

const PRIVATE = "PRIVATE-MARKER";
const entry = (index: number) => ({
  id: `${PRIVATE}-entry-id-${index}`,
  date: `2026-0${1 + (index % 6)}-1${index % 9}T09:00:00.000Z`,
  instrument: "EUR/USD",
  direction: "long",
  strategyId: "s1",
  strategyName: "London breakout",
  entry: 1.234567,
  exit: 1.345678,
  positionSize: 7654.321,
  riskPct: 1,
  rMultiple: index % 2 ? 2 : -1,
  pnl: index % 2 ? 200 : -100,
  outcome: index % 2 ? "win" : "loss",
  session: "London",
  adherenceScore: 50,
  rulesFollowed: [{ rule: "Wait for the close", followed: false }],
  notes: `${PRIVATE}-notes`,
  marketConditions: `${PRIVATE}-conditions`,
  aiReview: `${PRIVATE}-review`,
  source: "provider",
  providerAccountId: `${PRIVATE}-account`,
  providerPositionExternalId: `${PRIVATE}-position`,
  images: [{ id: `${PRIVATE}-image`, path: `${PRIVATE}-path`, position: 0 }],
});
const strategy = {
  id: "s1",
  name: "London breakout",
  description: `${PRIVATE}-description`,
  market: "Forex",
  instruments: ["EUR/USD"],
  timeframe: "H1",
  sessions: ["London"],
  status: "active",
  tags: [`${PRIVATE}-tag`],
  entryConditions: [],
  exitConditions: [],
  actions: [],
  risk: {
    riskPerTradePct: 1,
    maxConcurrentPositions: 1,
    maxDailyLossPct: 3,
    stopLoss: "20 pips",
    takeProfit: "2R",
    positionSizing: "fixed",
  },
  spec: { originalText: `${PRIVATE}-original` },
  createdAt: "",
  updatedAt: "",
  version: "1.0",
  versions: [{ changeSummary: `${PRIVATE}-change` }],
  backtestIds: [`${PRIVATE}-run`],
  alertIds: [`${PRIVATE}-alert`],
  stats: { trades: 12, winRate: 50, profitFactor: 2, netReturnPct: 1, expectancyR: 0.5 },
};

const spies: { mockRestore(): void }[] = [];
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
});
async function payload(startingEquitySet: boolean): Promise<string> {
  spies.push(
    spyOn(journal, "list").mockResolvedValue(Array.from({ length: 12 }, (_, i) => entry(i))),
    spyOn(strategies, "list").mockResolvedValue([strategy]),
    spyOn(runs, "list").mockResolvedValue([]),
    spyOn(profile, "startingEquityState").mockResolvedValue({
      value: 54_321,
      isSet: startingEquitySet,
    }),
  );
  return JSON.stringify(await coach.buildContext());
}

describe("what the coach sends", () => {
  test("no note, image, identifier, account or single trade's figures", async () => {
    const sent = await payload(true);
    expect(sent).not.toContain(PRIVATE);
    for (const figure of ["1.2345", "1.3456", "7654", "7,654"]) expect(sent).not.toContain(figure);
  });

  test("control: the figures and rules the notice discloses are there", async () => {
    const sent = await payload(true);
    for (const expected of ["London breakout", "EUR/USD", "20 pips", '"label":"Account equity"'])
      expect(sent).toContain(expected);
  });

  test("account equity is left out when the trader never set a balance", async () => {
    expect(await payload(false)).not.toContain('"label":"Account equity"');
  });

  test("the notice discloses equity, rules and results, and says notes are not sent", () => {
    const notice = readFileSync(join(ROOT, "src/routes/privacy.tsx"), "utf8").replace(/\s+/g, " ");
    expect(notice).toContain("if you set a starting balance, your account equity");
    expect(notice).toContain(
      "Your free-text journal notes and individual journal trades are not part of what is sent",
    );
  });
});
