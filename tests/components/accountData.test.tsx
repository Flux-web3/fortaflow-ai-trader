/** FFB-047/048/021: the export, deletion and measurement controls in Settings. */
import { describe, expect, mock, test } from "bun:test";
import { withDom } from "./dom";
import type { DeletionOutcome, SecondStep } from "../../src/lib/services/accountDataService.ts";
import type { MeasurementStatus } from "../../src/lib/services/productMeasurementService.ts";

const { render, screen, fireEvent, eventually } = await withDom();
const { QueryClient, QueryClientProvider } = await import("@tanstack/react-query");
const { DeleteAccountPanel, ExportPanel } =
  await import("../../src/components/settings/AccountDataPanel.tsx");
const { MeasurementPanel } = await import("../../src/components/settings/MeasurementPanel.tsx");

const show = (node: React.ReactNode) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      {node}
    </QueryClientProvider>,
  );
const never = async () => {
  throw new Error("not expected");
};
/** Nobody here has a second step, or leaves for Google, unless a test says so. */
const plain = { secondStep: async (): Promise<SecondStep> => "none", signInAgain: never };

describe("deletion", () => {
  const open = (answers: (DeletionOutcome | Error)[], hasPassword = true) => {
    const deleteAccount = mock(async (_: unknown) => {
      const next = answers.shift()!;
      if (next instanceof Error) throw next;
      return next;
    });
    const onDeleted = mock(() => {});
    show(
      <DeleteAccountPanel
        service={{
          ...plain,
          deleteAccount,
          exportAll: never,
          hasPassword: async () => hasPassword,
        }}
        email="Me@Example.test"
        onDeleted={onDeleted}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete my account" }));
    return { deleteAccount, onDeleted };
  };
  const confirm = () =>
    screen.getByRole("button", { name: "Delete permanently" }) as HTMLButtonElement;
  const type = (value: string, password = "secret") => {
    fireEvent.change(screen.getByLabelText(/to confirm/), { target: { value } });
    const field = screen.queryByLabelText("Your password");
    if (field) fireEvent.change(field, { target: { value: password } });
  };

  test("needs the account's own address, then reports completion once", async () => {
    const w = open([{ status: "completed", receiptId: "r1", remoteUnresolved: 0 }]);
    expect(confirm().disabled).toBe(true);
    type("other@example.test");
    expect(confirm().disabled).toBe(true);
    type(" me@example.test ", "");
    expect(confirm().disabled).toBe(true);
    type(" me@example.test ");
    fireEvent.click(confirm());
    await eventually(() => expect(w.onDeleted).toHaveBeenCalledTimes(1));
    expect(w.deleteAccount.mock.calls[0]?.[0]).toEqual({
      confirmEmail: " me@example.test ",
      password: "secret",
      proceedWithoutRemote: false,
    });
  });

  test("a blocked third-party copy explains itself and lets the person decide", async () => {
    const w = open([
      { status: "blocked", reason: "remote_cleanup_failed", receiptId: "r2", remoteUnresolved: 1 },
      { status: "completed", receiptId: "r3", remoteUnresolved: 1 },
    ]);
    type("me@example.test");
    fireEvent.click(confirm());
    await eventually(() =>
      expect(screen.getByRole("alert").textContent).toMatch(/Nothing was deleted.*r2/),
    );
    expect(w.onDeleted).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(confirm());
    await eventually(() => expect(w.onDeleted).toHaveBeenCalledTimes(1));
    expect(w.deleteAccount.mock.calls[1]?.[0]).toMatchObject({ proceedWithoutRemote: true });
  });

  test("somebody without a password is told to sign in again, not asked for one", async () => {
    const w = open([{ status: "completed", receiptId: "r1", remoteUnresolved: 0 }], false);
    await eventually(() => expect(screen.getByText(/sign in without a password/)).toBeTruthy());
    expect(screen.queryByLabelText("Your password")).toBeNull();
    type("me@example.test");
    fireEvent.click(confirm());
    await eventually(() => expect(w.onDeleted).toHaveBeenCalledTimes(1));
    expect(w.deleteAccount.mock.calls[0]?.[0]).toMatchObject({ password: null });
  });

  test("somebody without a password leaves for Google from here, and comes back to the dialog", async () => {
    const signInAgain = mock(async () => {});
    const service = { ...plain, signInAgain, deleteAccount: never, exportAll: never };
    const panel = (returned: boolean) => (
      <DeleteAccountPanel
        service={{ ...service, hasPassword: async () => false }}
        email="me@example.test"
        returned={returned}
        onDeleted={() => {}}
      />
    );
    show(panel(true));
    await eventually(() => screen.getByRole("dialog"));
    // Coming back deletes nothing by itself: the address still has to be typed.
    expect(confirm().disabled).toBe(true);
    fireEvent.click(
      await eventually(() => screen.getByRole("button", { name: "Sign in with Google again" })),
    );
    await eventually(() => expect(signInAgain).toHaveBeenCalledTimes(1));
  });

  const withStep = (secondStep: () => Promise<SecondStep>, answers: DeletionOutcome[] = []) => {
    const deleteAccount = mock(async (_: unknown) => answers.shift()!);
    show(
      <DeleteAccountPanel
        service={{
          ...plain,
          deleteAccount,
          exportAll: never,
          hasPassword: async () => true,
          secondStep,
        }}
        email="me@example.test"
        onDeleted={() => {}}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete my account" }));
    return deleteAccount;
  };

  test("a second step is asked for each time", async () => {
    const sent = withStep(
      async () => "totp",
      [{ status: "blocked", reason: "history_unproven", receiptId: "r7", remoteUnresolved: 0 }],
    );
    const code = await eventually(() => screen.getByLabelText(/authenticator app/));
    type("me@example.test");
    for (const wrong of ["", "12345", "1234567", "12345a"]) {
      fireEvent.change(code, { target: { value: wrong } });
      expect([wrong, confirm().disabled]).toEqual([wrong, true]);
    }
    fireEvent.change(code, { target: { value: "123 456" } });
    fireEvent.click(confirm());
    await eventually(() =>
      expect(screen.getByRole("alert").textContent).toMatch(/^Nothing was deleted.*r7/),
    );
    expect(sent.mock.calls[0]?.[0]).toMatchObject({ password: "secret", code: "123 456" });
    expect((code as HTMLInputElement).value).toBe("");
    expect(confirm().disabled).toBe(true);
  });

  test("a second step it cannot ask for, or cannot find out about, stops it here", async () => {
    withStep(async () => "other");
    await eventually(() => screen.getByText(/cannot be deleted here/));
    type("me@example.test");
    expect(confirm().disabled).toBe(true);
  });
  test("and so does not knowing", async () => {
    withStep(never);
    await eventually(() => screen.getByText(/could not check how you sign in/));
    type("me@example.test");
    expect(confirm().disabled).toBe(true);
  });

  test("an unreachable server is shown, never taken for success", async () => {
    const w = open([new Error("we do not know whether your account was deleted")]);
    type("me@example.test");
    fireEvent.click(confirm());
    await eventually(() => expect(screen.getByRole("alert").textContent).toMatch(/do not know/));
    expect(w.onDeleted).not.toHaveBeenCalled();
  });
});

describe("every ending says whether the account still exists", () => {
  const ending = async (outcome: Partial<DeletionOutcome>) => {
    const onDeleted = mock(() => {});
    show(
      <DeleteAccountPanel
        service={{
          ...plain,
          exportAll: never,
          hasPassword: async () => true,
          deleteAccount: async () =>
            ({ receiptId: "r9", remoteUnresolved: 0, ...outcome }) as DeletionOutcome,
        }}
        email="me@example.test"
        onDeleted={onDeleted}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Delete my account" }));
    fireEvent.change(screen.getByLabelText(/to confirm/), { target: { value: "me@example.test" } });
    fireEvent.change(screen.getByLabelText("Your password"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    return onDeleted;
  };

  test.each([
    "coverage_unknown",
    "copies_remain",
    "record_failed",
    "sessions_failed",
    "records_conflict",
    "history_unproven",
  ] as const)(
    "blocked, %s: nothing was deleted, and the person stays signed in",
    async (reason) => {
      const onDeleted = await ending({ status: "blocked", reason });
      await eventually(() =>
        expect(screen.getByRole("alert").textContent).toMatch(/^Nothing was deleted.*r9/),
      );
      expect(onDeleted).not.toHaveBeenCalled();
    },
  );
  test.each(["residual_found", "coverage_unknown", "audit_failed", "record_failed"] as const)(
    "incomplete, %s: the login is gone, so the browser is cleared",
    async (reason) => {
      const onDeleted = await ending({ status: "incomplete", reason });
      await eventually(() => expect(onDeleted).toHaveBeenCalledTimes(1));
    },
  );
});

test("an incomplete export is given, and says so", async () => {
  const { URL: RealUrl } = globalThis;
  const made = mock(() => "blob:x");
  Object.assign(RealUrl, { createObjectURL: made, revokeObjectURL: () => {} });
  show(
    <ExportPanel
      service={{
        deleteAccount: never,
        hasPassword: never,
        exportAll: async () => ({
          file: new Blob(["x"]),
          name: "x.zip",
          manifest: {
            complete: false,
            missing: ["1 place"],
            tables: {},
            uploadedFiles: [],
          } as never,
        }),
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Download my data" }));
  await eventually(() =>
    expect(screen.getByRole("alert").textContent).toMatch(/This file is incomplete/),
  );
  expect(made).toHaveBeenCalledTimes(1);
});

test("a failed export says no file was made", async () => {
  show(
    <ExportPanel
      service={{
        deleteAccount: never,
        hasPassword: never,
        exportAll: async () => {
          throw new Error("Could not read your alerts.");
        },
      }}
    />,
  );
  fireEvent.click(screen.getByRole("button", { name: "Download my data" }));
  await eventually(() =>
    expect(screen.getByRole("alert").textContent).toMatch(/alerts\. No file was made/),
  );
});

describe("measurement choice", () => {
  test("offers nothing while the owner's switch is off", async () => {
    show(
      <MeasurementPanel
        service={{
          choose: never,
          status: async () => ({ enabled: false, noticeVersion: null, consent: null }),
        }}
      />,
    );
    await eventually(() => screen.getByText(/switched off for everyone/));
    expect(screen.queryByRole("button")).toBeNull();
  });

  test("starts off, and shows what the server says after a choice", async () => {
    let consent: MeasurementStatus["consent"] = null;
    const choose = mock(async (state: "granted" | "revoked") => {
      consent = state;
    });
    show(
      <MeasurementPanel
        service={{ choose, status: async () => ({ enabled: true, noticeVersion: "n1", consent }) }}
      />,
    );
    await eventually(() => screen.getByText(/Off: nothing is recorded/));
    fireEvent.click(screen.getByRole("button", { name: "Allow recording" }));
    await eventually(() => screen.getByText(/On: you allowed this/));
    fireEvent.click(screen.getByRole("button", { name: "Stop recording" }));
    await eventually(() => screen.getByText(/Off: nothing is recorded/));
    expect(choose.mock.calls).toEqual([
      ["granted", "n1"],
      ["revoked", "n1"],
    ]);
  });
});
