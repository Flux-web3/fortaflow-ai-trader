/** The deletion ports over a service-role Supabase client. Kept apart from `Deno.serve` so the
 *  same code runs in the tests against a real local Auth, database and Storage. */
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.112.3";
import type { Audit, DeletionPorts } from "./core.ts";
import { checkHistory, type Receipt } from "./history.ts";
import {
  Conflict,
  markerName,
  markerOf,
  recordOf,
  REQUIRED_COPIES,
  saveEverywhere,
  type RecordStore,
} from "./records.ts";
import { checkWitness, Unproven, type SealedHistory, type Witness } from "./witness.ts";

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

/** A deletion takes seconds. One still open after this long has stopped. */
const STOPPED_MS = 10 * 60_000;

/**
 * Only for repeating deletions in a database that is closed after a restore. A person has proved the
 * records complete there, and the newest checkpoint may well be old. `null`: the witness was lost.
 */
export interface Restoring {
  restoring: RecordStore | null;
}

export function deletionPorts(
  db: SupabaseClient,
  removeRemoteAccount: DeletionPorts["removeRemoteAccount"],
  stores: readonly RecordStore[],
  witness: Witness | Restoring,
): DeletionPorts {
  const watching = "restoring" in witness ? witness.restoring : witness.store;
  /** Receipts whose start the witness has confirmed. */
  const witnessed = new Set<string>();
  // The person's contact details, read while the login exists and kept only in memory: a copy
  // may hold an email address and no id. A later run no longer knows them and relies on the id
  // and on there being no unclassified place.
  const identifiers = new Map<string, string[]>();
  const known = async (userId: string) => {
    let found = identifiers.get(userId);
    if (!found) {
      const rpc = await db.rpc("account_identifiers", { p_user: userId });
      found = must(rpc, "read the contact details") as string[];
      identifiers.set(userId, found);
    }
    return found;
  };
  const read = async (id: string) =>
    must(
      await db.from("account_deletion_receipts").select("*").eq("id", id).single(),
      "read the receipt",
    ) as Receipt;
  const receipts = () => db.from("account_deletion_receipts").select("*");

  const history: SealedHistory = {
    async numbered(no) {
      const rows = must(await receipts().eq("deletion_no", no), "read the history");
      if ((rows ?? []).length > 1) throw new Conflict(`deletion ${no} is there twice`);
      return (rows?.[0] as Receipt | undefined) ?? null;
    },
    async last() {
      const rows = must(
        await receipts()
          .not("deletion_no", "is", null)
          .order("deletion_no", { ascending: false })
          .limit(1),
        "read the history",
      );
      return Number((rows?.[0] as Receipt | undefined)?.["deletion_no"] ?? 0);
    },
    settled: (receipt) =>
      receipt["finished_at"] !== null ||
      Date.now() - Date.parse(String(receipt["deleting_at"])) > STOPPED_MS,
    async confirmed(receipt, places) {
      const known = (receipt["record_places"] as string[] | null) ?? [];
      must(
        await db
          .from("account_deletion_receipts")
          .update({ record_places: [...new Set([...known, ...places])] })
          .eq("id", String(receipt["id"])),
        "note where the record is",
      );
    },
    async sealSeen(key) {
      const rows = must(
        await db
          .from("deletion_seals")
          .select("no, fingerprint")
          .eq("key_id", key)
          .order("no", { ascending: false })
          .limit(1),
        "read the last checkpoint seen",
      ) as { no: number; fingerprint: string }[] | null;
      return rows?.[0] ?? null;
    },
    async sawSeal(key, seal, fingerprint) {
      must(
        await db.rpc("note_deletion_seal", {
          p_key: key,
          p_no: seal.no,
          p_fingerprint: fingerprint,
          p_made_at: seal.made_at,
        }),
        "remember the checkpoint",
      );
    },
    async countTo(no) {
      const { count, error } = await db
        .from("account_deletion_receipts")
        .select("id", { count: "exact", head: true })
        .lte("deletion_no", no);
      if (error || count === null) throw new Error("count the history");
      return count;
    },
    async problems() {
      return (must(await db.rpc("deletion_history_check"), "check the history") as unknown[])
        .length;
    },
  };

  return {
    async audit(userId) {
      return must(
        await db.rpc("account_data_audit", {
          p_user: userId,
          p_identifiers: await known(userId),
        }),
        "look for the person's data",
      ) as Audit;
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

    async checkHistory() {
      if (!("restoring" in witness)) {
        const gate = must(await db.rpc("database_gate_state"), "ask the gate");
        if (gate !== "open") throw new Unproven(`the gate of this database is ${String(gate)}`);
        await checkWitness(history, witness, stores);
      }
      await checkHistory(history, stores);
    },

    async recordStart(id) {
      must(
        await db
          .from("account_deletion_receipts")
          .update({ deleting_at: new Date().toISOString() })
          .eq("id", id),
        "mark the start",
      );
      const receipt = await read(id);
      if (!receipt["deletion_no"] || !receipt["chain"]) {
        throw new Error("the deletion has no place in the history: is 0033 applied?");
      }
      const { places, conflicts } = await saveEverywhere(stores, recordOf(receipt));
      if (conflicts.length > 0) {
        throw new Conflict(`${conflicts.join(", ")} already has another deletion with this number`);
      }
      if (watching) {
        // Without its word nothing starts, however many stores have it.
        await watching.save(
          markerName(Number(receipt["deletion_no"])),
          markerOf(recordOf(receipt)),
        );
        witnessed.add(id);
      }
      return places.length;
    },

    async closeReceipt(id, update) {
      const final = {
        status: update.status,
        reason_code: update.reason ?? null,
        residual: update.residual,
        mentioned: update.mentioned,
        blockers: update.blockers,
        files_deleted: update.filesDeleted,
        remote_unresolved: update.remoteUnresolved,
        finished_at: new Date().toISOString(),
      };
      const open = await read(id);
      // Before deletion began there is nothing a restore would have to repeat.
      const { places, conflicts } = open["deleting_at"]
        ? await saveEverywhere(stores, recordOf({ ...open, ...final }))
        : { places: [], conflicts: [] };
      if (
        final.status === "completed" &&
        (conflicts.length > 0 || places.length < REQUIRED_COPIES)
      ) {
        final.status = "incomplete";
        final.reason_code = conflicts.length > 0 ? "records_conflict" : "record_failed";
      }
      must(
        await db
          .from("account_deletion_receipts")
          .update({
            ...final,
            record_copies: places.length,
            record_places: [...places, ...(watching && witnessed.has(id) ? [watching.name] : [])],
          })
          .eq("id", id),
        "close the receipt",
      );
      return {
        status: final.status,
        ...(final.reason_code ? { reason: final.reason_code } : {}),
      };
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

    async endSessions(userId) {
      must(await db.rpc("account_end_sessions", { p_user: userId }), "end the sessions");
    },

    async removeFiles(userId) {
      let removed = 0;
      const buckets = must(await db.storage.listBuckets(), "list buckets") ?? [];
      for (const { id: bucket } of buckets) {
        const paths = await listFiles(db, bucket, userId);
        for (let i = 0; i < paths.length; i += PAGE) {
          must(await db.storage.from(bucket).remove(paths.slice(i, i + PAGE)), "delete files");
        }
        // Storage answers a refused delete with success and an empty list, so look again. One
        // uploaded meanwhile is not a refusal: the second clean-up finds it, and the last audit.
        const left = new Set(await listFiles(db, bucket, userId));
        if (paths.some((path) => left.has(path)))
          throw new Error("some files could not be deleted");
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
      // Already gone: an earlier run, or another one at the same moment, got this far.
      if (error && error.status !== 404) throw new Error(`delete the login: ${error.message}`);
    },

    async eraseLoginTraces(userId) {
      must(
        await db.rpc("account_erase_login_traces", {
          p_user: userId,
          p_identifiers: await known(userId),
        }),
        "erase the login history",
      );
    },
  };
}
