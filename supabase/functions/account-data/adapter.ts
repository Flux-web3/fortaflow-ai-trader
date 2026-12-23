/** The deletion ports over a service-role Supabase client. Kept apart from `Deno.serve` so the
 *  same code runs in the tests against a real local Auth, database and Storage. */
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.112.3";
import type { DeletionPorts, Footprint } from "./core.ts";

const PAGE = 100;

function must<T>(result: { data: T; error: { message: string } | null }, action: string): T {
  if (result.error) throw new Error(`${action}: ${result.error.message}`);
  return result.data;
}

/** Every file path under `prefix`, following folders. */
async function listFiles(db: SupabaseClient, bucket: string, prefix: string): Promise<string[]> {
  const files: string[] = [];
  const folders = [prefix];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    for (let offset = 0; ; offset += PAGE) {
      const page =
        must(
          await db.storage.from(bucket).list(folder, {
            limit: PAGE,
            offset,
            sortBy: { column: "name", order: "asc" },
          }),
          "list files",
        ) ?? [];
      // Storage reports a folder as an entry without an id.
      for (const entry of page) {
        (entry.id === null ? folders : files).push(`${folder}/${entry.name}`);
      }
      if (page.length < PAGE) break;
    }
  }
  return files;
}

export function deletionPorts(
  db: SupabaseClient,
  removeRemoteAccount: DeletionPorts["removeRemoteAccount"],
): DeletionPorts {
  return {
    async footprint(userId) {
      return must(
        await db.rpc("account_footprint", { p_user: userId }),
        "read the footprint",
      ) as Footprint;
    },

    async openReceipt(userId, before) {
      const digest = must(
        await db.rpc("account_subject_digest", { p_user: userId }),
        "digest the subject",
      ) as string;
      const row = must(
        await db
          .from("account_deletion_receipts")
          .insert({ subject_digest: digest, rows_before: before })
          .select("id")
          .single(),
        "open a receipt",
      ) as { id: string };
      return row.id;
    },

    async closeReceipt(id, update) {
      must(
        await db
          .from("account_deletion_receipts")
          .update({
            status: update.status,
            reason_code: update.reason ?? null,
            residual: update.residual,
            files_deleted: update.filesDeleted,
            remote_unresolved: update.remoteUnresolved,
            finished_at: new Date().toISOString(),
          })
          .eq("id", id),
        "close the receipt",
      );
    },

    async remoteAccounts(userId) {
      const rows = must(
        await db
          .from("broker_connections")
          .select("external_account_id")
          .eq("user_id", userId)
          .neq("platform", "ctrader")
          .neq("external_account_id", ""),
        "list connected accounts",
      ) as { external_account_id: string | null }[];
      return rows.flatMap((row) => (row.external_account_id ? [row.external_account_id] : []));
    },

    removeRemoteAccount,

    async removeFiles(userId) {
      let removed = 0;
      const buckets = must(await db.storage.listBuckets(), "list buckets") ?? [];
      for (const { id: bucket } of buckets) {
        const paths = await listFiles(db, bucket, userId);
        for (let i = 0; i < paths.length; i += PAGE) {
          must(await db.storage.from(bucket).remove(paths.slice(i, i + PAGE)), "delete files");
        }
        // Storage answers a refused delete with success and an empty list, so look again.
        const left = await listFiles(db, bucket, userId);
        if (left.length > 0) throw new Error("some files could not be deleted");
        removed += paths.length;
      }
      return removed;
    },

    async deleteAuthUser(userId) {
      // First, in its own transaction: a computer that is sending right now is then refused
      // (0031) instead of deadlocking with the cascade, which cancels the deletion after the
      // files are already gone.
      must(
        await db
          .from("provider_connections")
          .update({ status: "disconnected" })
          .eq("user_id", userId)
          .neq("status", "disconnected"),
        "close the connections",
      );
      const { error } = await db.auth.admin.deleteUser(userId);
      if (error) throw new Error(`delete the login: ${error.message}`);
    },
  };
}
