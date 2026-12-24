/**
 * Export and delete the signed-in account (FFB-048). Off unless
 * VITE_ACCOUNT_DATA_UI_ENABLED=true (see src/lib/operations/flags.ts).
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { buildExport, type ExportManifest } from "@/lib/account/buildExport";
import { exportSource } from "@/lib/account/exportSource";
import { zip } from "@/lib/account/zip";
import { forgetDeletion, rememberDeletion } from "@/lib/account/deletionReturn";
import { authService } from "@/lib/services/authService";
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
    | "records_conflict"
    | "history_unproven";
  receiptId: string;
  remoteUnresolved: number;
}

/** The login no longer exists, whether or not every record was confirmed gone. */
export const loginIsGone = (o: DeletionOutcome) =>
  o.status === "completed" || (o.status === "incomplete" && o.reason !== "auth_delete_failed");

/** A second step after the password or Google. "other" is one that this screen cannot ask for. */
export type SecondStep = "none" | "totp" | "other";

/** Prove the second step on this session. The code may be from any of the person's authenticator apps. */
async function enterCode(client: SupabaseClient, code: string): Promise<void> {
  const { data, error } = await client.auth.mfa.listFactors();
  if (error) throw new Error("We could not check your code. Nothing was deleted. Try again.");
  let refused = true;
  for (const factor of data.totp) {
    const answer = await client.auth.mfa.challengeAndVerify({ factorId: factor.id, code });
    if (!answer.error) return;
    refused &&= (answer.error.status ?? 500) < 500 && answer.error.status !== 429;
  }
  throw new Error(
    refused
      ? "That code is not right, or was used already. Nothing was deleted. Wait for the next one."
      : "We could not check your code. Nothing was deleted. Try again in a few minutes.",
  );
}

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

  /** What the person set up besides their password or Google. Deleting asks for it again. */
  async secondStep(): Promise<SecondStep> {
    const { data, error } = await getSupabase().auth.getUser();
    if (error) throw error;
    const set = (data.user.factors ?? []).filter((factor) => factor.status === "verified");
    if (set.length === 0) return "none";
    return set.some((factor) => factor.factor_type === "totp") ? "totp" : "other";
  },

  /** For somebody without a password: leave for Google, and come back to the dialog. */
  async signInAgain(): Promise<void> {
    const { data, error } = await getSupabase().auth.getUser();
    if (error) throw new Error("We could not reach the sign-in service. Try again.");
    rememberDeletion(data.user.id);
    try {
      await authService.signInWithProvider("google", data.user.email);
    } catch (failure) {
      forgetDeletion();
      throw failure;
    }
  },

  /**
   * The server only accepts a sign-in of the last few minutes, and accepts it once. With a
   * password we make one here. Without, the person's own must be recent.
   */
  async deleteAccount(input: {
    confirmEmail: string;
    password: string | null;
    /** From the authenticator app, when there is one. */
    code?: string | undefined;
    proceedWithoutRemote: boolean;
  }): Promise<DeletionOutcome> {
    assertEnabled();
    const { password, code, ...request } = input;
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
    if (code !== undefined) await enterCode(client, code.replace(/\s/g, ""));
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
