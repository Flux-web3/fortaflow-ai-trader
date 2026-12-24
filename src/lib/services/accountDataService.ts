/**
 * Export and delete the signed-in account (FFB-048). Off unless
 * VITE_ACCOUNT_DATA_UI_ENABLED=true (see src/lib/operations/flags.ts).
 */
import { buildExport, type ExportManifest } from "@/lib/account/buildExport";
import { exportSource } from "@/lib/account/exportSource";
import { zip } from "@/lib/account/zip";
import { ACCOUNT_DATA_UI_ENABLED } from "@/lib/operations/flags";
import { getSupabase, requireUserId } from "@/lib/supabase/client";
import { removeLegacyOwnerData } from "@/lib/vie/legacyMigration";
import { researchStore } from "@/lib/vie/localDataService";

function assertEnabled() {
  if (!ACCOUNT_DATA_UI_ENABLED)
    throw new Error("Account export and deletion are not available here.");
}

export interface DeletionOutcome {
  status: "completed" | "incomplete" | "blocked";
  reason?:
    | "remote_cleanup_failed"
    | "storage_failed"
    | "auth_delete_failed"
    | "residual_found"
    | "coverage_unknown"
    | "copies_remain"
    | "audit_failed"
    | "record_failed";
  receiptId: string;
  remoteUnresolved: number;
}

/** The login no longer exists, whether or not every record was confirmed gone. */
export const loginIsGone = (o: DeletionOutcome) =>
  o.status === "completed" || (o.status === "incomplete" && o.reason !== "auth_delete_failed");

export const accountDataService = {
  async exportAll(): Promise<{ file: Blob; name: string; manifest: ExportManifest }> {
    assertEnabled();
    const userId = await requireUserId();
    const { manifest, entries } = await buildExport(exportSource(getSupabase(), userId));
    return {
      file: new Blob([zip(entries)], { type: "application/zip" }),
      name: `fortaflow-export-${manifest.generatedAt.slice(0, 10)}.zip`,
      manifest,
    };
  },

  async deleteAccount(input: {
    confirmEmail: string;
    proceedWithoutRemote: boolean;
  }): Promise<DeletionOutcome> {
    assertEnabled();
    const { data, error } = await getSupabase().functions.invoke<DeletionOutcome>("account-data", {
      body: { action: "delete", ...input },
    });
    if (error) {
      const context = (error as { context?: unknown }).context;
      const body =
        context instanceof Response
          ? ((await context.json().catch(() => null)) as { error?: unknown } | null)
          : null;
      throw new Error(
        typeof body?.error === "string"
          ? body.error
          : "Could not reach the server, so we do not know whether your account was deleted. " +
              "Sign in again to check.",
      );
    }
    if (!data?.status) throw new Error("The server's answer could not be read.");
    return data;
  },

  /**
   * Remove what this browser holds for the account, then its session. Data that other people
   * keep in the same browser is left alone.
   */
  async clearThisDevice(userId: string): Promise<{ localDataRemoved: boolean }> {
    let localDataRemoved = true;
    try {
      await researchStore().purgeOwner(userId);
      await removeLegacyOwnerData(globalThis.indexedDB, userId);
    } catch {
      localDataRemoved = false;
    }
    await getSupabase().auth.signOut({ scope: "local" });
    return { localDataRemoved };
  },
};
