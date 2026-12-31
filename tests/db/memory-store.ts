/** A store that keeps records in memory, and keeps every promise of `RecordStore`. */
import { randomUUID } from "node:crypto";
import { custodian } from "../../scripts/e2e/test-witness.ts";
import { differs, type RecordStore } from "../../supabase/functions/account-data/records.ts";
import type { Witness } from "../../supabase/functions/account-data/witness.ts";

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

/** A witness that keeps every promise, with one checkpoint signed just now. */
export function memoryWitness(project: string, kept = new Map<string, string>()): Witness {
  const { key, seal } = custodian(project);
  kept.set(...seal());
  return { store: memoryStore(kept), key, project, maxAgeHours: 24 };
}
