/** The disconnect screens: what is deleted, what is kept, and what is only claimed when known. */
import { describe, expect, mock, test } from "bun:test";
import { join } from "node:path";
import { withDom } from "./dom";

const { render, screen, fireEvent, eventually, cleanup } = await withDom();
const load = (name: string) =>
  import(join(import.meta.dir, `../../src/components/integrations/${name}.tsx`));
const { DisconnectDialog } = await load("DisconnectDialog");
const { DisconnectedPanel } = await load("DisconnectedPanel");

const connection = (providerId: string, providerName: string, more = {}) => ({
  id: "c",
  providerId,
  providerName,
  label: "Main",
  status: "connected",
  accounts: [{ id: "a" }],
  disconnectedAt: null,
  ...more,
});
const MT5 = ["metatrader5", "MetaTrader 5"] as const;

const dialog = async (from: ReturnType<typeof connection>, historyOnly = false) => {
  const onConfirm = mock((_purge: boolean) => undefined);
  const element = (c: typeof from) => (
    <DisconnectDialog
      connection={c}
      historyOnly={historyOnly}
      open
      onOpenChange={() => undefined}
      onConfirm={onConfirm}
      busy={false}
    />
  );
  const { rerender } = render(element(from));
  await eventually(() => screen.getByText("Kept"));
  return { onConfirm, rerender: (c: typeof from) => rerender(element(c)) };
};
/** The items listed under a heading. */
const listed = (heading: string) =>
  [...(screen.getByText(heading).parentElement?.querySelectorAll("li") ?? [])].map(
    (li) => (li as HTMLElement).textContent ?? "",
  );

describe("disconnect dialog", () => {
  test("a plain disconnect keeps the history and says so", async () => {
    const { onConfirm } = await dialog(connection("binance", "Binance"));
    expect(listed("Stopped or deleted")).toEqual([
      "Your stored API credential",
      "Any sync that is waiting or running",
    ]);
    expect(listed("Kept")).toContain("Every trade, order and balance already synced");
    expect(screen.getByRole("alertdialog").textContent).toContain("Delete the key at Binance too");
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(onConfirm).toHaveBeenCalledWith(false);
  });

  test("ticking the box moves the history to the deleted list, never the journal", async () => {
    const { onConfirm } = await dialog(connection("binance", "Binance"));
    fireEvent.click(screen.getByRole("checkbox"));
    expect(listed("Deleted, permanently")).toContain(
      "Every trade, order and balance synced through it",
    );
    expect(listed("Kept")).toContain("Your journal entries");
    expect(listed("Kept").join()).not.toContain("already synced");
    fireEvent.click(screen.getByRole("button", { name: "Disconnect and delete history" }));
    expect(onConfirm).toHaveBeenCalledWith(true);
  });

  test("MetaTrader 5: no key is mentioned, and it does not claim to close the connector", async () => {
    await dialog(connection(...MT5));
    const text = screen.getByRole("alertdialog").textContent ?? "";
    expect(text).toContain("cannot close the connector");
    expect(text).not.toMatch(/key|credential/i);
  });

  test("a server without the disconnect migration is not credited with stopping computers", async () => {
    await dialog(connection(...MT5, { disconnectedAt: undefined }));
    expect(screen.getByRole("alertdialog").textContent).toContain("does not stop the FortaFlow");
    expect(listed("Stopped or deleted")).toEqual(["Any sync that is waiting or running"]);
  });

  test("a disconnect from another tab does not turn the open question into a deletion", async () => {
    const { onConfirm, rerender } = await dialog(connection(...MT5));
    rerender(connection(...MT5, { status: "disconnected" }));
    fireEvent.click(screen.getByRole("button", { name: "Disconnect" }));
    expect(onConfirm).toHaveBeenCalledWith(false);
  });

  test("asking only about the history has no checkbox and always deletes it", async () => {
    const { onConfirm } = await dialog(connection(...MT5, { status: "disconnected" }), true);
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Delete the history" }));
    expect(onConfirm).toHaveBeenCalledWith(true);
  });
});

describe("disconnected panel", () => {
  const show = (more: Record<string, unknown>, provider: readonly [string, string] = MT5) => {
    cleanup();
    const { container } = render(
      <DisconnectedPanel
        connection={connection(...provider, { status: "disconnected", ...more })}
        checking={false}
        onCheckAgain={() => undefined}
        onDeleteHistory={() => undefined}
      />,
    );
    return (container as HTMLElement).textContent ?? "";
  };
  const computer = (more = {}) => ({
    connector: {
      devices: [],
      retired: [{ id: "d", label: "PC", refusedAt: null, unpairedAt: null, ...more }],
    },
  });
  const AT = "2026-12-01T10:00:00Z";

  test("silence from a computer is never shown as confirmation", () => {
    const text = show(computer());
    expect(text).toContain("Not confirmed yet");
    expect(text).toContain("fortaflow_connector unpair");
    expect(text).not.toContain("Confirmed:");
    expect(text).toContain("Check again");
  });

  test("a refusal and a reported removal are confirmed, each as what it was", () => {
    expect(show(computer({ refusedAt: AT }))).toMatch(/Confirmed: it tried to send .* was refused/);
    const removed = show(computer({ refusedAt: AT, unpairedAt: AT }));
    expect(removed).toContain("Confirmed: it reported removing its pairing");
    expect(removed).not.toContain("Check again");
  });

  test("nothing paired, and an exchange key FortaFlow cannot revoke", () => {
    expect(show({})).toContain("No computer was ever paired");
    const exchange = show({}, ["binance", "Binance"]);
    expect(exchange).toContain("still works at Binance until you delete it there");
    expect(exchange).toContain("has not checked");
  });
});
