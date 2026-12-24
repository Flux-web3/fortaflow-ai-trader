/** FFB-048: the order of a deletion, and what each failure leaves behind. */
import { describe, expect, test } from "bun:test";
import {
  deleteAccount,
  type DeletionPorts,
  type ReceiptUpdate,
} from "../../../supabase/functions/account-data/core.ts";

function world(over: Partial<DeletionPorts> = {}, remote: string[] = []) {
  const calls: string[] = [];
  const closed: ReceiptUpdate[] = [];
  let present = true;
  const held: Record<string, number> = { "public.strategies": 2 };
  const ports: DeletionPorts = {
    footprint: async () => (calls.push("footprint"), present ? held : {}),
    openReceipt: async () => (calls.push("open"), "r1"),
    closeReceipt: async (_, u) => void (calls.push("close"), closed.push(u)),
    remoteAccounts: async () => remote,
    removeRemoteAccount: async (id) => void calls.push(`remote:${id}`),
    removeFiles: async () => (calls.push("files"), present ? 3 : 0),
    deleteAuthUser: async () => void (calls.push("user"), (present = false)),
    ...over,
  };
  return { ports, calls, closed };
}
const fail = async () => {
  throw new Error("no");
};
const careful = { proceedWithoutRemote: false };

describe("deleteAccount", () => {
  test("third party, files, login, files again, then proof", async () => {
    const w = world({}, ["m1"]);
    const result = await deleteAccount(w.ports, "u", careful);
    expect(w.calls).toEqual([
      "footprint",
      "open",
      "remote:m1",
      "files",
      "user",
      "files",
      "footprint",
      "close",
    ]);
    expect(result).toEqual({ status: "completed", receiptId: "r1", remoteUnresolved: 0 });
    expect(w.closed).toEqual([
      { status: "completed", residual: {}, filesDeleted: 3, remoteUnresolved: 0 },
    ]);
  });

  test("an unconfirmed third-party copy stops it before anything is deleted", async () => {
    const w = world({ removeRemoteAccount: fail }, ["m1", "m2"]);
    const result = await deleteAccount(w.ports, "u", careful);
    expect(result).toMatchObject({
      status: "blocked",
      reason: "remote_cleanup_failed",
      remoteUnresolved: 2,
    });
    expect(w.calls).not.toContain("files");
    expect(w.calls).not.toContain("user");
  });

  test("the person may go on, and the receipt says what was not confirmed", async () => {
    const w = world({ removeRemoteAccount: fail }, ["m1"]);
    const result = await deleteAccount(w.ports, "u", { proceedWithoutRemote: true });
    expect(result).toMatchObject({ status: "completed", remoteUnresolved: 1 });
    expect(w.closed[0]?.remoteUnresolved).toBe(1);
  });

  test("files that cannot be deleted keep the login, so it can be retried", async () => {
    const w = world({ removeFiles: fail });
    expect(await deleteAccount(w.ports, "u", careful)).toMatchObject({
      status: "blocked",
      reason: "storage_failed",
    });
    expect(w.calls).not.toContain("user");
  });

  test("a login that cannot be deleted is incomplete, with what is left", async () => {
    const w = world({ deleteAuthUser: fail });
    expect(await deleteAccount(w.ports, "u", careful)).toMatchObject({
      status: "incomplete",
      reason: "auth_delete_failed",
    });
    expect(w.closed[0]?.residual).toEqual({ "public.strategies": 2 });
  });

  test("anything left afterwards is never called completed", async () => {
    const w = world({ footprint: async () => ({ "storage.objects": 1 }) });
    expect(await deleteAccount(w.ports, "u", careful)).toMatchObject({
      status: "incomplete",
      reason: "residual_found",
    });
  });
});
