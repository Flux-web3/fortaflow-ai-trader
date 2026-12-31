/** FFB-048: the order of a deletion, and what each failure leaves behind. */
import { describe, expect, test } from "bun:test";
import {
  deleteAccount,
  type Audit,
  type DeletionPorts,
  type ReceiptUpdate,
} from "../../../supabase/functions/account-data/core.ts";
import { Conflict } from "../../../supabase/functions/account-data/records.ts";

function world(over: Partial<DeletionPorts> = {}, remote: string[] = []) {
  const calls: string[] = [];
  const closed: ReceiptUpdate[] = [];
  let present = true;
  const held: Record<string, number> = { "public.strategies": 2 };
  const empty = { manual: {}, mentioned: {}, blockers: [] };
  const ports: DeletionPorts = {
    audit: async () => (calls.push("audit"), { ...empty, held: present ? held : {} }),
    openReceipt: async () => (calls.push("open"), "r1"),
    closeReceipt: async (_, u) => (
      calls.push("close"),
      closed.push(u),
      { status: u.status, ...(u.reason ? { reason: u.reason } : {}) }
    ),
    checkHistory: async () => {},
    recordStart: async () => (calls.push("record"), 2),
    endSessions: async () => void calls.push("sessions"),
    remoteAccounts: async () => remote,
    removeRemoteAccount: async (id) => void calls.push(`remote:${id}`),
    removeFiles: async () => (calls.push("files"), present ? 3 : 0),
    deleteAuthUser: async () => void (calls.push("user"), (present = false)),
    eraseLoginTraces: async () => void calls.push("traces"),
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
      "audit",
      "open",
      "remote:m1",
      "record",
      "sessions",
      "files",
      "user",
      "traces",
      "files",
      "audit",
      "close",
    ]);
    expect(result).toEqual({ status: "completed", receiptId: "r1", remoteUnresolved: 0 });
    expect(w.closed).toEqual([
      {
        status: "completed",
        residual: {},
        mentioned: {},
        blockers: [],
        filesDeleted: 3,
        remoteUnresolved: 0,
      },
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

  const audited = (...answers: (Partial<Audit> | Error)[]) => ({
    audit: async () => {
      const next = answers.length > 1 ? answers.shift()! : answers[0]!;
      if (next instanceof Error) throw next;
      return { held: {}, manual: {}, mentioned: {}, blockers: [], ...next };
    },
  });
  const unknown = { place: "x.y", problem: "unknown_table" };

  test("an unclassified place, or a copy deletion would leave, stops it before anything", async () => {
    for (const [found, reason] of [
      [{ blockers: [unknown] }, "coverage_unknown"],
      [{ held: { "b.p": 1 }, manual: { "b.p": 1 } }, "copies_remain"],
    ] as const) {
      const w = world(audited(found as Partial<Audit>), ["m1"]);
      expect(await deleteAccount(w.ports, "u", { proceedWithoutRemote: true })).toMatchObject({
        status: "blocked",
        reason,
      });
      expect(w.calls).toEqual(["open", "close"]);
    }
  });

  test("history written by another run a moment later is erased, not reported as left over", async () => {
    const line = { held: { "auth.audit_log_entries": 1 } };
    const w = world(audited({}, line, line, {}));
    expect(await deleteAccount(w.ports, "u", careful)).toMatchObject({ status: "completed" });
    expect(w.calls.filter((c) => c === "traces").length).toBe(3);

    const stays = world(audited({}, line));
    expect(await deleteAccount(stays.ports, "u", careful)).toMatchObject({
      status: "incomplete",
      reason: "residual_found",
    });
    expect(stays.calls.filter((c) => c === "traces").length).toBe(3);
    expect(stays.closed[0]?.residual).toEqual(line.held);
  });

  test("without a first look there is no deletion at all", async () => {
    const w = world(audited(new Error("timeout")));
    await expect(deleteAccount(w.ports, "u", careful)).rejects.toThrow("timeout");
    expect(w.calls).toEqual([]);
  });

  test("fewer than two records outside the database, no deletion", async () => {
    for (const copies of [0, 1]) {
      const w = world({ recordStart: async () => copies });
      expect(await deleteAccount(w.ports, "u", careful)).toMatchObject({
        status: "blocked",
        reason: "record_failed",
      });
      expect(w.calls.filter((call) => /^(files|user|traces|remote|sessions)/.test(call))).toEqual(
        [],
      );
    }
  });

  test("a place that contradicts the database stops it before anything, and is not a mere fault", async () => {
    const conflict = async () => {
      throw new Conflict("another story");
    };
    for (const [over, reason] of [
      [{ checkHistory: conflict }, "records_conflict"],
      [{ checkHistory: fail }, "record_failed"],
      [{ recordStart: conflict }, "records_conflict"],
      [{ recordStart: fail }, "record_failed"],
    ] as const) {
      const w = world(over);
      expect(await deleteAccount(w.ports, "u", careful)).toMatchObject({
        status: "blocked",
        reason,
      });
      for (const step of ["sessions", "files", "user"]) expect(w.calls).not.toContain(step);
    }
  });

  test("everybody is signed out before the first thing is removed, or nothing is", async () => {
    const w = world();
    await deleteAccount(w.ports, "u", careful);
    expect(w.calls.indexOf("sessions")).toBeGreaterThan(w.calls.indexOf("record"));
    expect(w.calls.indexOf("sessions")).toBeLessThan(w.calls.indexOf("files"));
    const stuck = world({
      endSessions: async () => {
        throw new Error("no");
      },
    });
    expect(await deleteAccount(stuck.ports, "u", careful)).toMatchObject({
      status: "blocked",
      reason: "sessions_failed",
    });
    expect(stuck.calls.filter((call) => /^(files|user|traces)/.test(call))).toEqual([]);
  });

  test("anything left, unknown or unseen afterwards is never called completed", async () => {
    for (const [after, reason] of [
      [{ held: { "storage.objects": 1 } }, "residual_found"],
      [{ blockers: [unknown] }, "coverage_unknown"],
      [new Error("timeout"), "audit_failed"],
    ] as const) {
      const w = world(audited({}, after as Partial<Audit> | Error));
      expect(await deleteAccount(w.ports, "u", careful)).toMatchObject({
        status: "incomplete",
        reason,
      });
    }
  });

  test("the receipt's own answer wins: an unsaved record turns completed into incomplete", async () => {
    const w = world({
      closeReceipt: async () => ({ status: "incomplete", reason: "record_failed" }),
    });
    expect(await deleteAccount(w.ports, "u", careful)).toMatchObject({
      status: "incomplete",
      reason: "record_failed",
    });
  });
});
