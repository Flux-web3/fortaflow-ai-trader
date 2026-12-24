/**
 * Account deletion, in the only order that can be proved (FFB-048).
 *
 *   1. Audit: everything held now, in every schema. Stop, with nothing deleted, if any place
 *      cannot be accounted for, or holds a copy that deleting the account would not remove.
 *   2. Third parties holding the trader's credentials must confirm their copy is deleted
 *      WHILE we still know its id. If one cannot, stop: nothing has been deleted, and the
 *      trader decides whether to go on. Only an old MetaTrader row can reach this, and its
 *      bridge is gone (F-3), so it always stops here.
 *   3. Ask the places that keep records whether the history of deletions is whole (history.ts), and
 *      the witness for a recent checkpoint that a person signed (witness.ts).
 *      If one knows a deletion that this database does not, the database was put back to an
 *      earlier state. Then save a record in two places outside the database that deletion is starting. Without it a
 *      restored backup could bring the person back unnoticed, so otherwise stop.
 *   4. End every session of the person, so nothing signed in elsewhere can renew itself.
 *   5. Files. Storage rows have no key to the user, so nothing cascades to them.
 *   6. The auth user; every table cascades from it. Then login history, which has no key either.
 *   7. Files again: a request already in flight could have uploaded one in between.
 *   8. Audit again, and save how it ended outside the database too. Only an empty audit with
 *      nothing unaccounted for and a saved record is "completed".
 *
 * Running it again after any failure is safe: every step ends in the same state.
 */

import { Conflict, REQUIRED_COPIES } from "./records.ts";
import { Unproven } from "./witness.ts";

export type Footprint = Record<string, number>;
export interface Blocker {
  place: string;
  problem: string;
  code?: string;
}

export interface Audit {
  /** Rows with the person's id or contact details, by place. */
  held: Footprint;
  /** The part of `held` that deleting the account does not remove. */
  manual: Footprint;
  /** Rows of other accounts that mention this person. Reported, never removed. */
  mentioned: Footprint;
  /** Places nobody has classified, or that could not be read. */
  blockers: Blocker[];
}

export type ReceiptReason =
  | "remote_cleanup_failed"
  | "storage_failed"
  | "auth_delete_failed"
  | "residual_found"
  | "coverage_unknown"
  | "copies_remain"
  | "audit_failed"
  | "record_failed"
  | "sessions_failed"
  | "records_conflict"
  | "history_unproven";

export interface ReceiptUpdate {
  status: "completed" | "incomplete" | "blocked";
  reason?: ReceiptReason;
  residual: Footprint;
  mentioned: Footprint;
  blockers: Blocker[];
  filesDeleted: number;
  remoteUnresolved: number;
}

export interface DeletionPorts {
  audit(userId: string): Promise<Audit>;
  openReceipt(userId: string, before: Footprint): Promise<string>;
  /**
   * Resolves when two outside places answer and none contradicts this database (`Conflict`), and
   * the witness has a recent signed checkpoint that fits (`Unproven`).
   */
  checkHistory(): Promise<void>;
  /**
   * Mark the point of no return and save it outside the database; how many places confirmed.
   * Rejects with `Conflict` when one of them already has something else.
   */
  recordStart(id: string): Promise<number>;
  /** Save how it ended outside the database, then close the receipt. Returns the final state. */
  closeReceipt(
    id: string,
    update: ReceiptUpdate,
  ): Promise<Pick<ReceiptUpdate, "status" | "reason">>;
  /** Accounts a third party holds credentials for. */
  remoteAccounts(userId: string): Promise<string[]>;
  /** Resolves when the third party has confirmed; throws otherwise. */
  removeRemoteAccount(externalId: string): Promise<void>;
  /** Sign the person out everywhere. Resolves when no session is left to renew. */
  endSessions(userId: string): Promise<void>;
  /** Delete every file under the user's prefix in every bucket; returns how many. */
  removeFiles(userId: string): Promise<number>;
  /** Resolves when the login is gone, including when it already was. */
  deleteAuthUser(userId: string): Promise<void>;
  /** Remove login history that names the person. Only after the login is gone. */
  eraseLoginTraces(userId: string): Promise<void>;
}

export interface DeletionResult {
  status: ReceiptUpdate["status"];
  reason?: ReceiptReason;
  receiptId: string;
  /** Third-party copies we could not confirm as deleted. */
  remoteUnresolved: number;
}

const isEmpty = (counts: Footprint) => Object.keys(counts).length === 0;

export async function deleteAccount(
  ports: DeletionPorts,
  userId: string,
  options: { proceedWithoutRemote: boolean },
): Promise<DeletionResult> {
  const before = await ports.audit(userId);
  const receiptId = await ports.openReceipt(userId, before.held);
  let filesDeleted = 0;
  let remoteUnresolved = 0;

  const close = async (
    status: ReceiptUpdate["status"],
    reason?: ReceiptReason,
    found: Partial<Pick<Audit, "held" | "mentioned" | "blockers">> = {},
  ): Promise<DeletionResult> => {
    const { held = {}, mentioned = {}, blockers = [] } = found;
    const final = await ports.closeReceipt(receiptId, {
      status,
      residual: held,
      mentioned,
      blockers,
      filesDeleted,
      remoteUnresolved,
      ...(reason ? { reason } : {}),
    });
    return {
      status: final.status,
      receiptId,
      remoteUnresolved,
      ...(final.reason ? { reason: final.reason } : {}),
    };
  };

  if (before.blockers.length > 0) {
    return close("blocked", "coverage_unknown", { ...before, held: before.manual });
  }
  if (!isEmpty(before.manual)) {
    return close("blocked", "copies_remain", { ...before, held: before.manual });
  }

  for (const externalId of await ports.remoteAccounts(userId)) {
    try {
      await ports.removeRemoteAccount(externalId);
    } catch {
      remoteUnresolved += 1;
    }
  }
  if (remoteUnresolved > 0 && !options.proceedWithoutRemote) {
    return close("blocked", "remote_cleanup_failed");
  }

  try {
    await ports.checkHistory();
    if ((await ports.recordStart(receiptId)) < REQUIRED_COPIES) {
      return await close("blocked", "record_failed");
    }
  } catch (error) {
    if (error instanceof Conflict) return close("blocked", "records_conflict");
    return close("blocked", error instanceof Unproven ? "history_unproven" : "record_failed");
  }

  try {
    await ports.endSessions(userId);
  } catch {
    return close("blocked", "sessions_failed");
  }

  try {
    filesDeleted += await ports.removeFiles(userId);
  } catch {
    return close("blocked", "storage_failed");
  }

  /** What is left, or null when that could not be established. */
  const look = () => ports.audit(userId).catch(() => null);

  try {
    await ports.deleteAuthUser(userId);
  } catch {
    return close("incomplete", "auth_delete_failed", (await look()) ?? {});
  }

  // The account is gone, so a failure here is residue to report, not a reason to stop: the
  // audit counts whatever is left. More than once, because Auth writes a line of sign-in history
  // when it deletes a login, and another run for the same person may cause one just after ours.
  let after: Audit | null = null;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    await ports.eraseLoginTraces(userId).catch(() => {});
    try {
      filesDeleted += await ports.removeFiles(userId);
    } catch {
      // As above.
    }
    after = await look();
    if (after && isEmpty(after.held)) break;
  }
  if (!after) return close("incomplete", "audit_failed");
  if (!isEmpty(after.held)) return close("incomplete", "residual_found", after);
  if (after.blockers.length > 0) return close("incomplete", "coverage_unknown", after);
  return close("completed", undefined, after);
}
