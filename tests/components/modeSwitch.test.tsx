/**
 * AC-SB-24: switching between "Build with blocks" and "Describe your strategy" never loses
 * the draft. The route keeps ONE draft and only marks the mode (markMode); these render the
 * real components either side of a switch and check the rules, their AND/OR grouping and the
 * record of modes used survive the round trip.
 */
import { describe, expect, mock, test } from "bun:test";
import { withDom } from "./dom";
import { emptyDraft, markMode, type StrategyDraft } from "../../src/lib/strategy/draft.ts";
import { startInterview } from "../../src/lib/strategy/interview.ts";

const { render, screen, fireEvent } = await withDom();
const { GuidedBuilder } = await import("../../src/components/strategy/builder/GuidedBuilder.tsx");
const { StrategyConversation } =
  await import("../../src/components/strategy/builder/StrategyConversation.tsx");

const built: StrategyDraft = {
  ...emptyDraft("guided"),
  name: "Blocks first",
  instruments: ["EUR/USD"],
  market: "Forex",
  timeframe: "H1",
  explicitFields: ["instrument", "timeframe"],
  entryConditions: [
    {
      id: "a",
      category: "indicator",
      subject: "RSI(14)",
      operator: "crosses_above",
      value: "30",
      join: "IF",
    },
    {
      id: "b",
      category: "price",
      subject: "Price",
      operator: "crosses_above",
      value: "EMA(50)",
      join: "OR",
    },
  ],
  risk: { ...emptyDraft("guided").risk, stopLoss: "20 pips", maxBarsInTrade: 6 },
};

const readsAs = () => screen.getByText("How this reads").parentElement!.textContent ?? "";

describe("mode switching (component)", () => {
  test("blocks → describe → blocks keeps every rule, the OR group and the exits", () => {
    const toText = mock(() => {});
    const guided = render(
      <GuidedBuilder
        draft={built}
        onChange={() => {}}
        step="entry"
        onStep={() => {}}
        onSwitchToText={toText}
        review={null}
      />,
    );
    const before = readsAs();
    expect(before).toMatch(/IF .*RSI/);
    expect(before).toMatch(/OR .*EMA\(50\)/);
    fireEvent.click(screen.getByRole("button", { name: /Continue by describing it instead/ }));
    expect(toText).toHaveBeenCalledTimes(1);
    guided.unmount();

    // Text mode on the SAME draft: the composer is offered, nothing about the rules changes.
    const inText = markMode(built, "text");
    const onState = mock(() => {});
    const toBlocks = mock(() => {});
    const conversation = render(
      <StrategyConversation
        state={startInterview(inText)}
        onState={onState}
        onReview={() => {}}
        onSwitchToBlocks={toBlocks}
      />,
    );
    expect(screen.getByRole("textbox", { name: "Your strategy" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Build with blocks instead/ }));
    expect(toBlocks).toHaveBeenCalledTimes(1);
    expect(onState).not.toHaveBeenCalled(); // switching back wrote nothing over the draft
    conversation.unmount();

    const back = markMode(inText, "guided");
    render(
      <GuidedBuilder
        draft={back}
        onChange={() => {}}
        step="entry"
        onStep={() => {}}
        onSwitchToText={() => {}}
        review={null}
      />,
    );
    expect(readsAs()).toBe(before);
    expect(back.entryConditions).toEqual(built.entryConditions);
    expect(back.risk).toEqual(built.risk);
    expect(back.authoring.modesUsed).toEqual(["guided", "text"]);
  });

  test("the exit step shows the time exits that were set and says what is not offered", () => {
    render(
      <GuidedBuilder
        draft={built}
        onChange={() => {}}
        step="exit"
        onStep={() => {}}
        onSwitchToText={() => {}}
        review={null}
      />,
    );
    expect(
      (screen.getByLabelText("Close the trade after this many bars") as HTMLInputElement).value,
    ).toBe("6");
    expect(screen.getByText(/the day ends at 00:00 UTC/)).toBeTruthy();
    expect(
      screen.getByText(/Exits at a clock time or on a given weekday are not offered/),
    ).toBeTruthy();
  });
});
