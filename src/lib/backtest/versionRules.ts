import type { StrategyDefinition } from "../types";
import type { StrategyRules } from "./engine";

/**
 * The rules a backtest replays: the stored definition of the exact version it is recorded
 * against (FFB-006), never the live strategy row. The live row can only change through a
 * new version since migration 0023, but the run must be reproducible from the snapshot it
 * names regardless, and a confirmation (0022) binds that snapshot, not the row.
 */
export function rulesOfVersion(definition: StrategyDefinition): StrategyRules {
  return {
    name: definition.name,
    description: definition.description ?? "",
    sessions: definition.sessions ?? [],
    entryConditions: definition.entryConditions ?? [],
    exitConditions: definition.exitConditions ?? [],
    actions: definition.actions ?? [],
    risk: definition.risk,
    // A staged version runs as stages. Dropping this would test the entry trigger alone.
    ...(definition.workflow ? { workflow: definition.workflow } : {}),
  };
}
