/** The disconnect dialog says what the server's disconnectAction really deletes and keeps. */
import { describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { withDom } from "./dom";

const { render, screen, fireEvent, eventually } = await withDom();
const { DisconnectDialog } = await import(
  join(import.meta.dir, "../../src/components/integrations/DisconnectDialog.tsx")
);

const show = (providerId: string, providerName: string) => {
  const onConfirm = mock((_purge: boolean) => undefined);
  const connection = { providerId, providerName, label: "Main", accounts: [{ id: "a" }] };
  render(
    <DisconnectDialog
      connection={connection}
      open
      onOpenChange={() => undefined}
      onConfirm={onConfirm}
      busy={false}
    />,
  );
  return onConfirm;
};
/** The items listed under a heading. */
const listed = (heading: RegExp) =>
  [...(screen.getByText(heading).parentElement?.querySelectorAll("li") ?? [])].map(
    (li) => (li as HTMLElement).textContent ?? "",
  );

describe("disconnect dialog", () => {
  test("a plain disconnect says the synced history is kept", async () => {
    const onConfirm = show("binance", "Binance");
    await eventually(() => screen.getByText("Kept"));
    expect(listed(/^Deleted$/)).toEqual(["Your stored API credential", "Any sync waiting to run"]);
    expect(listed(/^Kept$/)).toContain("Every trade, order and balance already synced");
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(onConfirm).toHaveBeenCalledWith(false);
  });

  test("deleting the history moves it to the deleted list and still keeps the journal", async () => {
    const onConfirm = show("binance", "Binance");
    await eventually(() => screen.getByText("Kept"));
    fireEvent.click(screen.getByRole("checkbox"));
    expect(listed(/^Deleted, permanently$/)).toContain(
      "Every trade, order and balance synced through it",
    );
    expect(listed(/^Kept$/)).toContain("Your journal entries");
    expect(listed(/^Kept$/).join()).not.toContain("already synced");
    fireEvent.click(screen.getByRole("button", { name: "Disconnect and delete history" }));
    expect(onConfirm).toHaveBeenCalledWith(true);
  });

  test("MetaTrader 5 is told the connector keeps running, and no key is mentioned", async () => {
    show("metatrader5", "MetaTrader 5");
    await eventually(() => screen.getByText(/does not stop the FortaFlow Connector/));
    expect(listed(/^Deleted$/)).toEqual(["Any sync waiting to run"]);
  });
});
