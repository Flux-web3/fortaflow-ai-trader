/**
 * Account deletion, in the only order that can be proved (FFB-048).
 *
 *   1. Take the footprint: what is held now.
 *   2. Third parties holding the trader's credentials must confirm their copy is deleted
 *      WHILE we still know its id. If one cannot, stop: nothing has been deleted, and the
 *      trader decides whether to go on. Only an old MetaTrader row can reach this, and its
 *      bridge is gone (F-3), so it always stops here.
 *   3. Files. Storage rows have no key to the user, so nothing cascades to them.
 *   4. The auth user; every table cascades from it.
 *   5. Files again: a request already in flight could have uploaded one in between.
 *   6. Take the footprint again. Only an empty one is "completed".
 *
 * Running it again after any failure is safe: every step ends in the same state.
 */

export type Footprint = Record<string, number>;

export type ReceiptReason =
  "remote_cleanup_failed" | "storage_failed" | "auth_delete_failed" | "residual_found";

export interface ReceiptUpdate {
  status: "completed" | "incomplete" | "blocked";
  reason?: ReceiptReason;
  residual: Footprint;
  filesDeleted: number;
  remoteUnresolved: number;
}

export interface DeletionPorts {
  footprint(userId: string): Promise<Footprint>;
  openReceipt(userId: string, before: Footprint): Promise<string>;
  closeReceipt(id: string, update: ReceiptUpdate): Promise<void>;
  /** Accounts a third party holds credentials for. */
  remoteAccounts(userId: string): Promise<string[]>;
  /** Resolves when the third party has confirmed; throws otherwise. */
  removeRemoteAccount(externalId: string): Promise<void>;
  /** Delete every file under the user's prefix in every bucket; returns how many. */
  removeFiles(userId: string): Promise<number>;
  deleteAuthUser(userId: string): Promise<void>;
}

export interface DeletionResult {
  status: ReceiptUpdate["status"];
  reason?: ReceiptReason;
  receiptId: string;
  /** Third-party copies we could not confirm as deleted. */
  remoteUnresolved: number;
}

export async function deleteAccount(
  ports: DeletionPorts,
  userId: string,
  options: { proceedWithoutRemote: boolean },
): Promise<DeletionResult> {
  const receiptId = await ports.openReceipt(userId, await ports.footprint(userId));
  let filesDeleted = 0;
  let remoteUnresolved = 0;

  const close = async (
    status: ReceiptUpdate["status"],
    residual: Footprint,
    reason?: ReceiptReason,
  ): Promise<DeletionResult> => {
    const why = reason ? { reason } : {};
    await ports.closeReceipt(receiptId, {
      status,
      residual,
      filesDeleted,
      remoteUnresolved,
      ...why,
    });
    return { status, receiptId, remoteUnresolved, ...why };
  };

  for (const externalId of await ports.remoteAccounts(userId)) {
    try {
      await ports.removeRemoteAccount(externalId);
    } catch {
      remoteUnresolved += 1;
    }
  }
  if (remoteUnresolved > 0 && !options.proceedWithoutRemote) {
    return close("blocked", {}, "remote_cleanup_failed");
  }

  try {
    filesDeleted += await ports.removeFiles(userId);
  } catch {
    return close("blocked", {}, "storage_failed");
  }

  try {
    await ports.deleteAuthUser(userId);
  } catch {
    return close("incomplete", await ports.footprint(userId), "auth_delete_failed");
  }

  // The account is gone, so a failure here is residue to report, not a reason to stop.
  try {
    filesDeleted += await ports.removeFiles(userId);
  } catch {
    // The footprint below counts whatever is left.
  }
  const residual = await ports.footprint(userId);
  return Object.keys(residual).length > 0
    ? close("incomplete", residual, "residual_found")
    : close("completed", {});
}
