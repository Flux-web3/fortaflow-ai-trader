/**
 * FFB-134 §6 — the customer's managed MT5 surface: the connect form (investor password only,
 * consent required, password never kept), every status the customer can see (stale is never
 * shown as connected/live), disconnect, and fail-closed when the deployment lacks the feature.
 */
import { describe, expect, mock, test } from "bun:test";
import { withDom } from "./dom";
import type { ManagedConnection } from "../../src/lib/integrations/managedMt.ts";
import type { ManagedMtService } from "../../src/components/integrations/ManagedMtPanel.tsx";

const { render, screen, fireEvent, eventually, act } = await withDom();
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { createRootRoute, createRouter, RouterProvider, createMemoryHistory } =
  await import("@tanstack/react-router");
const { ManagedMtPanel } = await import("../../src/components/integrations/ManagedMtPanel.tsx");

const NOW = Date.parse("2026-11-30T12:00:00Z");
const PW = "inv-UI-S3cret!";

function conn(over: Partial<ManagedConnection>): ManagedConnection {
  return {
    connectionId: "11111111-1111-4111-8111-111111111111",
    userId: "u",
    platform: "mt5",
    server: "Broker-Demo",
    login: "5551234",
    state: "active",
    reason: "",
    lastSuccessAt: "2026-11-30T11:30:00Z",
    historyFrom: "2026-09-01T00:00:00Z",
    historyTo: "2026-11-30T11:30:00Z",
    historyPartial: false,
    cursor: null,
    consentAt: "2026-11-01T00:00:00Z",
    consentVersion: "mt-managed-readonly-v1",
    revokedAt: null,
    createdAt: "2026-11-01T00:00:00Z",
    ...over,
  };
}

function service(over: Partial<ManagedMtService> = {}): ManagedMtService {
  return {
    listManagedConnections: mock(async () => [] as ManagedConnection[]),
    managedConnect: mock(async () => ({ connectionId: "x", state: "pending" as const })),
    managedRevoke: mock(async (_id: string, purge = false) => ({
      revoked: true as const,
      purged: purge,
    })),
    ...over,
  };
}

async function mount(svc: ManagedMtService) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const root = createRootRoute({
    component: () => <ManagedMtPanel service={svc} now={() => NOW} />,
  });
  const router = createRouter({
    routeTree: root,
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await act(async () => {
    render(
      <QueryClientProvider client={client}>
        <RouterProvider router={router as never} />
      </QueryClientProvider>,
    );
  });
}

const field = (label: RegExp) => screen.getByLabelText(label) as HTMLInputElement;

describe("ManagedMtPanel", () => {
  test("asks for the investor password only; no master/trading password field exists", async () => {
    await mount(service());
    await eventually(() => screen.getByTestId("managed-mt-form"));
    expect(field(/Investor password/).type).toBe("password");
    expect(screen.queryByLabelText(/master/i)).toBeNull();
    expect(screen.queryByLabelText(/trading password/i)).toBeNull();
    expect(document.body.textContent).toMatch(/nothing to\s+install/);
    expect(document.body.textContent).toMatch(/cannot trade it/);
  });

  test("consent is required; submit sends exactly the typed values once and clears the password", async () => {
    const svc = service();
    await mount(svc);
    await eventually(() => screen.getByTestId("managed-mt-form"));
    fireEvent.change(field(/Broker server/), { target: { value: " Broker-Demo " } });
    fireEvent.change(field(/Account number/), { target: { value: "5551234" } });
    field(/Investor password/).value = PW;
    const submit = screen.getByRole("button", {
      name: /Connect MetaTrader 5/,
    }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.click(screen.getByRole("checkbox"));
    expect(submit.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(submit);
    });
    await eventually(() => expect(svc.managedConnect).toHaveBeenCalledTimes(1));
    expect(svc.managedConnect).toHaveBeenCalledWith({
      server: "Broker-Demo",
      login: "5551234",
      investorPassword: PW,
      consent: true,
    });
    expect(field(/Investor password/).value).toBe("");
    // The password is nowhere in the rendered page or in storage.
    expect(document.body.innerHTML).not.toContain(PW);
    expect(JSON.stringify({ ...localStorage })).not.toContain(PW);
    expect(JSON.stringify({ ...sessionStorage })).not.toContain(PW);
  });

  test("a failed connect shows the server's reason and keeps no password", async () => {
    const svc = service({
      managedConnect: mock(async () => {
        throw new Error("Only MetaTrader 5 is supported.");
      }),
    });
    await mount(svc);
    await eventually(() => screen.getByTestId("managed-mt-form"));
    fireEvent.change(field(/Broker server/), { target: { value: "Broker-Demo" } });
    fireEvent.change(field(/Account number/), { target: { value: "5551234" } });
    field(/Investor password/).value = PW;
    fireEvent.click(screen.getByRole("checkbox"));
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Connect MetaTrader 5/ }));
    });
    await eventually(() => screen.getByRole("alert"));
    expect(screen.getByRole("alert").textContent).toContain("Only MetaTrader 5");
    expect(field(/Investor password/).value).toBe("");
    expect(document.body.innerHTML).not.toContain(PW);
  });

  test("each state is labelled honestly; stale is never 'Connected' and says it is not live", async () => {
    const cases: Array<[Partial<ManagedConnection>, string, RegExp]> = [
      [
        { state: "pending", lastSuccessAt: null, historyFrom: null, historyTo: null },
        "Pending",
        /Waiting/,
      ],
      [{ state: "validating", lastSuccessAt: null }, "Validating", /signing in/],
      [{}, "Connected", /syncing/],
      [{ lastSuccessAt: "2026-11-30T05:00:00Z" }, "Stale — not live", /not current/],
      [{ historyPartial: true }, "Partial history", /only part/],
      [
        { state: "auth_failed", reason: "The broker rejected the login." },
        "Sign-in failed",
        /rejected/,
      ],
      [{ state: "trade_credential_refused" }, "Sign-in failed", /allows trading/],
      [{ state: "unsupported", reason: "" }, "Unsupported", /not supported/],
      [{ state: "worker_unavailable", reason: "" }, "Worker unavailable", /capacity/],
    ];
    for (const [over, label, msg] of cases) {
      await mount(service({ listManagedConnections: mock(async () => [conn(over)]) }));
      const card = await eventually(() => screen.getByTestId("managed-mt-connection"));
      expect(card.textContent).toContain(label);
      expect(card.textContent).toMatch(msg);
      if (label === "Stale — not live") {
        expect(card.textContent).not.toMatch(/Connected and syncing/);
        expect(card.textContent).toMatch(/This data is not live/);
        expect(card.textContent).toMatch(/Last successful sync/);
      }
      if (label === "Connected") expect(card.textContent).not.toMatch(/not live/);
      if (label === "Partial history") expect(card.textContent).toMatch(/\(partial\)/);
      document.body.innerHTML = "";
    }
  });

  test("revoked connections are not shown as accounts", async () => {
    await mount(
      service({
        listManagedConnections: mock(async () => [
          conn({ state: "revoked", revokedAt: "2026-11-29T00:00:00Z" }),
        ]),
      }),
    );
    await eventually(() => screen.getByTestId("managed-mt-form"));
    expect(screen.queryByTestId("managed-mt-connection")).toBeNull();
  });

  test("disconnect asks first, then revokes with or without deleting history", async () => {
    const svc = service({ listManagedConnections: mock(async () => [conn({})]) });
    await mount(svc);
    await eventually(() => screen.getByTestId("managed-mt-connection"));
    fireEvent.click(screen.getByRole("button", { name: /^Disconnect$/ }));
    expect(svc.managedRevoke).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Disconnect, keep history/ }));
    });
    await eventually(() =>
      expect(svc.managedRevoke).toHaveBeenCalledWith("11111111-1111-4111-8111-111111111111", false),
    );
  });

  test("a deployment without the feature collects no password and points to CSV import", async () => {
    const err = Object.assign(new Error("not available"), { kind: "notSupported" });
    await mount(
      service({
        listManagedConnections: mock(async () => {
          throw err;
        }),
      }),
    );
    await eventually(() => screen.getByTestId("managed-mt-unavailable"));
    expect(screen.queryByTestId("managed-mt-form")).toBeNull();
    expect(document.querySelector('input[type="password"]')).toBeNull();
    expect(screen.getByRole("link", { name: /CSV export/ }).getAttribute("href")).toBe(
      "/journal/import",
    );
  });
});
