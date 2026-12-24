/** A store that keeps records in memory, and keeps every promise of `RecordStore`. */
import { randomUUID } from "node:crypto";
import { differs, type RecordStore } from "../../supabase/functions/account-data/records.ts";

export function memoryStore(kept = new Map<string, string>()): RecordStore {
  return {
    name: `memory ${randomUUID()}`,
    read: async (name) => kept.get(name) ?? null,
    save: async (name, text) => {
      const there = kept.get(name);
      if (there !== undefined && there !== text) throw differs(name, there);
      kept.set(name, text);
    },
  };
}
