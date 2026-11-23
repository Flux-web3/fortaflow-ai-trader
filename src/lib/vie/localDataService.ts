/**
 * Authenticated client-side facade for the local VIE import/store foundation.
 *
 * Call these functions only from browser interactions. User identity is derived from the
 * current Supabase session; callers cannot supply or override it. Raw files and candle events
 * remain in IndexedDB and are never sent to Supabase.
 */
import { requireUserId } from "../supabase/client";
import {
  importUserSuppliedFile,
  type LocalImportInput,
  type LocalImportResult,
} from "./localImport";
import {
  clearLocalSeriesForUser,
  deleteLocalSeries,
  IndexedDbLocalSeriesStore,
  listLocalSeriesForDisplay,
  loadLocalSeriesForBacktest,
  localRecordFromImport,
  saveLocalSeries,
} from "./localStore";

type BrowserImportOptions = Omit<LocalImportInput, "bytes" | "fileName" | "userId">;

function newSeriesId(): string {
  if (!globalThis.crypto?.randomUUID) throw new Error("Secure random ID generation is unavailable");
  return globalThis.crypto.randomUUID();
}

/** Parse and validate a selected File. This is a preview only; it does not persist anything. */
export async function previewUserSuppliedFile(
  file: File,
  options: BrowserImportOptions,
): Promise<LocalImportResult> {
  const userId = await requireUserId();
  return importUserSuppliedFile({
    ...options,
    bytes: await file.arrayBuffer(),
    fileName: file.name,
    userId,
  });
}

/** Persist only after the user reviews the import preview and explicitly confirms. */
export async function persistImportedSeries(
  result: LocalImportResult,
): Promise<{ id: string; entitlementId: string }> {
  const userId = await requireUserId();
  if (result.attestation.userId !== userId) {
    throw new Error("This import preview belongs to a different signed-in user");
  }
  if (!result.storageAllowed) {
    throw new Error("The source entitlement does not permit local storage");
  }
  const record = localRecordFromImport(result, userId, newSeriesId());
  const decision = await saveLocalSeries(record, new IndexedDbLocalSeriesStore());
  return { id: record.id, entitlementId: decision.entitlementId ?? record.entitlementId };
}

export async function listSavedLocalSeries() {
  const userId = await requireUserId();
  return listLocalSeriesForDisplay(userId, new IndexedDbLocalSeriesStore());
}

export async function getSavedLocalSeriesForBacktest(id: string) {
  const userId = await requireUserId();
  return loadLocalSeriesForBacktest(id, userId, new IndexedDbLocalSeriesStore());
}

export async function deleteSavedLocalSeries(id: string): Promise<boolean> {
  const userId = await requireUserId();
  return deleteLocalSeries(id, userId, new IndexedDbLocalSeriesStore());
}

export async function clearAllSavedLocalSeries(): Promise<number> {
  const userId = await requireUserId();
  return clearLocalSeriesForUser(userId, new IndexedDbLocalSeriesStore());
}
