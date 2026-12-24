/**
 * Export and delete the signed-in account (FFB-048). Off unless
 * VITE_ACCOUNT_DATA_UI_ENABLED=true (see src/lib/operations/flags.ts).
 */
import { buildExport, type ExportManifest } from "@/lib/account/buildExport";
import { exportSource } from "@/lib/account/exportSource";
import { zip } from "@/lib/account/zip";
import { ACCOUNT_DATA_UI_ENABLED } from "@/lib/operations/flags";
import { freshSignIn, getSupabase, requireUserId } from "@/lib/supabase/client";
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
    | "record_failed"
    | "sessions_failed"
    | "records_conflict";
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

  /** False for somebody who only ever used Google or another provider. */
  async hasPassword(): Promise<boolean> {
    const { data, error } = await getSupabase().auth.getUser();
    if (error) throw error;
    return (data.user.identities ?? []).some((identity) => identity.provider === "email");
  },

  /**
   * The server only accepts a sign-in of the last five minutes, and accepts it once. With a
   * password we make one here. Without, the person's own must be recent.
   */
  async deleteAccount(input: {
    confirmEmail: string;
    password: string | null;
    proceedWithoutRemote: boolean;
  }): Promise<DeletionOutcome> {
    assertEnabled();
    const { password, ...request } = input;
    let client = getSupabase();
    if (password !== null) {
      client = await freshSignIn(input.confirmEmail.trim(), password).catch((error: unknown) => {
        const wrong = (error as { code?: unknown }).code === "invalid_credentials";
        throw new Error(
          wrong
            ? "That password is not right. Nothing was deleted."
            : "We could not check your password. Nothing was deleted. Try again.",
        );
      });
    }
    const { data, error } = await client.functions.invoke<DeletionOutcome>("account-data", {
      body: { action: "delete", ...request },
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
