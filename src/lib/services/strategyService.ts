import { compareVersions, formatVersion } from "../strategy/versionLabel";
import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase, requireUserId } from "@/lib/supabase/client";
import type { Disposition } from "@/lib/strategy/confirmation";
import {
  STRATEGY_COLUMNS,
  STRATEGY_VERSION_COLUMNS,
  toStrategy,
  toStrategyDefinition,
  toStrategyInsert,
  toStrategyVersion,
  type StrategyRow,
  type StrategyVersionRow,
} from "@/lib/supabase/rows";
import type {
  RiskRules,
  Strategy,
  StrategyAction,
  StrategyCondition,
  StrategyDefinition,
  StrategyStatus,
  StrategyVersion,
} from "@/lib/types";

/**
 * Strategies, backed by Supabase.
 *
 * No mock fallback. Once authentication became real, an unconfigured Supabase
 * meant AuthGate never let a visitor past the sign-in page, so a fallback here
 * could not be reached — it would have been dead code that still had to be kept
 * in step with the real implementation.
 *
 * Reads do not filter by user_id. The "own rows" RLS policy on strategies already
 * restricts SELECT to the caller, and repeating it in the query would suggest the
 * filter is what provides the isolation.
 */

/** Turns a Postgres error into something worth showing a person. */
function fail(action: string, error: PostgrestError): never {
  throw new Error(`Could not ${action}: ${error.message}`);
}

const nowIso = () => new Date().toISOString();

/**
 * A save that started from a version that is no longer current (migration 0023 refuses it
 * with PT409, HTTP 409, instead of merging). The screen reloads and the trader re-applies
 * the change.
 */
export class StaleVersionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StaleVersionError";
  }
}

/** The columns create_strategy accepts (its whitelist); identity and state are the server's. */
const CREATE_KEYS = [
  "name",
  "description",
  "market",
  "instruments",
  "timeframe",
  "sessions",
  "tags",
  "entry_conditions",
  "exit_conditions",
  "actions",
  "risk",
  "stats",
  "spec",
  "workflow",
] as const;

interface SaveResult {
  strategy: StrategyRow;
  version_id: string;
  replayed: boolean;
}

/**
 * Strategy and first version in ONE transaction (create_strategy, migration 0023). The
 * request id makes a retried submit return the strategy it already created.
 */
async function createWithFirstVersion(
  insert: Omit<StrategyRow, "id">,
  changeSummary: string,
  authoring: Record<string, unknown> | undefined,
  requestId: string,
): Promise<SaveResult> {
  const payload = Object.fromEntries(
    CREATE_KEYS.map((key) => [key, (insert as unknown as Record<string, unknown>)[key]]),
  );
  const { data, error } = await getSupabase().rpc("create_strategy", {
    p_strategy: payload,
    p_change_summary: changeSummary,
    p_authoring: authoring ?? null,
    p_request_id: requestId,
  });
  if (error) fail("save the strategy", error);
  return data as unknown as SaveResult;
}

/**
 * A retried create (same request id) returns what the FIRST call stored, which may since
 * have been edited: re-read, and put the version that call created first, so a caller
 * confirming `versions[0]` confirms the definition that version actually holds.
 */
async function replayedCreate(strategyId: string, versionId: string): Promise<Strategy> {
  const fresh = await strategyService.get(strategyId);
  if (!fresh) throw new Error("Strategy not found");
  const first = fresh.versions.find((v) => v.id === versionId);
  return first
    ? { ...fresh, versions: [first, ...fresh.versions.filter((v) => v !== first)] }
    : fresh;
}

/**
 * Versions are numbered without a leading "v" — the UI supplies that itself when
 * it renders `v{version}`, so storing "v1.0" would show up as "vv1.0".
 *
 * The column default in migration 0001 is 'v1.0', which disagrees. Harmless,
 * because every insert below sets the value explicitly, but worth knowing before
 * anyone relies on that default.
 */
const FIRST_VERSION = "1.0";

/**
 * Filled in for fields the caller left out when creating a strategy.
 *
 * These used to be copied from the fourth mock strategy, which meant reordering
 * that array silently changed what a new draft looked like. Stated outright
 * instead, so the defaults survive the mock catalogue being deleted.
 */
/*
 * Sprint 03: these no longer invent trading rules. They used to give every new strategy a
 * London-only session filter, a 3% daily loss stop, a "3R fixed target", a structural
 * stop and 1% risk — and the backtest engine reads sessions, maxDailyLossPct, stopLoss
 * and takeProfit, so every run of a builder strategy silently tested rules the trader
 * never stated. Empty / zero now means "not stated": the engine applies its own documented
 * default for a missing stop or target and says so in the run's notes; a 0 risk or daily
 * limit means "not declared". `timeframe` stays only because the column is not null:
 * the builder always passes an explicitly chosen (or explicitly accepted) timeframe.
 */
const draftDefaults = {
  description: "",
  market: "",
  instruments: [] as string[],
  timeframe: "H1",
  sessions: [] as Strategy["sessions"],
  entryConditions: [] as StrategyCondition[],
  exitConditions: [] as StrategyCondition[],
  actions: [] as StrategyAction[],
  risk: {
    riskPerTradePct: 0,
    maxConcurrentPositions: 1,
    maxDailyLossPct: 0,
    stopLoss: "",
    takeProfit: "",
    positionSizing: "",
  } satisfies RiskRules,
  stats: { trades: 0, winRate: 0, profitFactor: 0, netReturnPct: 0, expectancyR: 0 },
} satisfies Partial<Strategy>;

/** Maps the domain field names in a patch onto their columns, skipping absent keys. */
function toStrategyPatch(changes: Partial<Strategy>): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  if (changes.name !== undefined) patch["name"] = changes.name;
  if (changes.description !== undefined) patch["description"] = changes.description;
  if (changes.market !== undefined) patch["market"] = changes.market;
  if (changes.instruments !== undefined) patch["instruments"] = changes.instruments;
  if (changes.timeframe !== undefined) patch["timeframe"] = changes.timeframe;
  if (changes.sessions !== undefined) patch["sessions"] = changes.sessions;
  if (changes.status !== undefined) patch["status"] = changes.status;
  if (changes.tags !== undefined) patch["tags"] = changes.tags;
  if (changes.entryConditions !== undefined) patch["entry_conditions"] = changes.entryConditions;
  if (changes.exitConditions !== undefined) patch["exit_conditions"] = changes.exitConditions;
  if (changes.actions !== undefined) patch["actions"] = changes.actions;
  if (changes.risk !== undefined) patch["risk"] = changes.risk;
  if (changes.stats !== undefined) patch["stats"] = changes.stats;
  if (changes.spec !== undefined) patch["spec"] = changes.spec;
  if (changes.workflow !== undefined) patch["workflow"] = changes.workflow;
  return patch;
}

export const strategyService = {
  /**
   * The caller's library, newest edit first.
   *
   * `status` and `tag` are filtered in Postgres — both are exact matches that the
   * indexes can answer. `query` is filtered here in JavaScript, because it is a
   * substring search across name, description *and* the tags array, and pushing
   * that down would mean either an ilike-per-column `or()` that cannot reach into
   * the array, or changing what the search matches. One person's strategy library
   * is tens of rows, so the row count does not justify changing the behaviour. If
   * libraries ever grow, add a generated tsvector column and search that instead.
   */
  async list(params?: { query?: string; status?: string; tag?: string }): Promise<Strategy[]> {
    let request = getSupabase()
      .from("strategies")
      .select(STRATEGY_COLUMNS)
      .order("updated_at", { ascending: false });

    if (params?.status && params.status !== "all") request = request.eq("status", params.status);
    if (params?.tag) request = request.contains("tags", [params.tag]);

    const { data, error } = await request;
    if (error) fail("load your strategies", error);

    // Version history is left empty here on purpose: only the detail page renders
    // it, and fetching every version of every strategy to populate a list that
    // ignores them would be a second query for nothing.
    let items = (data as unknown as StrategyRow[]).map((row) => toStrategy(row));

    if (params?.query) {
      const q = params.query.toLowerCase();
      items = items.filter(
        (s) =>
          s.name.toLowerCase().includes(q) ||
          s.description.toLowerCase().includes(q) ||
          s.tags.some((t) => t.includes(q)),
      );
    }
    return items;
  },

  /** One strategy with its full version history, oldest first. */
  async get(id: string): Promise<Strategy | undefined> {
    const { data, error } = await getSupabase()
      .from("strategies")
      .select(`${STRATEGY_COLUMNS}, strategy_versions (${STRATEGY_VERSION_COLUMNS})`)
      .eq("id", id)
      .maybeSingle();

    if (error) fail("load that strategy", error);
    if (!data) return undefined;

    const row = data as unknown as StrategyRow & {
      strategy_versions?: StrategyVersionRow[] | null;
    };
    const versions = (row.strategy_versions ?? [])
      .map(toStrategyVersion)
      // Oldest first; equal timestamps fall back to NUMERIC label order (1.9 < 1.10).
      .sort(
        (a, b) => a.createdAt.localeCompare(b.createdAt) || compareVersions(a.version, b.version),
      );

    return toStrategy(row, versions);
  },

  /**
   * Save a new strategy and its first version, UNCONFIRMED. Saving never confirms: the
   * caller confirms separately (confirmVersion) after the trader's explicit review, so a
   * failed confirmation leaves an honest saved-but-unconfirmed draft behind.
   */
  async create(
    input: Partial<Strategy> & { name: string },
    options: {
      changeSummary?: string;
      authoring?: Record<string, unknown>;
      /** Same id for a retried submit of the same draft (idempotency key). */
      requestId?: string;
    } = {},
  ): Promise<Strategy> {
    const userId = await requireUserId();
    const createdAt = nowIso();
    const changeSummary = options.changeSummary ?? "Created with the Strategy Builder";
    const result = await createWithFirstVersion(
      toStrategyInsert(
        {
          ...draftDefaults,
          ...input,
          name: input.name,
          status: "draft",
          tags: input.tags ?? ["ai-generated"],
          version: FIRST_VERSION,
          createdAt,
          updatedAt: createdAt,
        },
        userId,
      ),
      changeSummary,
      options.authoring,
      options.requestId ?? crypto.randomUUID(),
    );
    const row = result.strategy;
    if (result.replayed) return replayedCreate(row.id, result.version_id);
    // The snapshot the server stored is built from the row it wrote; this mirrors it.
    const version: StrategyVersion & { definition: StrategyDefinition } = {
      id: result.version_id,
      version: row.version,
      createdAt: row.created_at,
      changeSummary,
      definition: toStrategyDefinition(row),
      definitionSource: "snapshot",
      lineage: "root",
    };
    return toStrategy(row, [version]);
  },

  /**
   * Record the trader's explicit confirmation of one exact version (migration 0022).
   *
   * `reviewedDefinition` is the definition that was on the trader's screen; the database
   * refuses if it is not the one stored for this version (a stale screen), and refuses a
   * version the caller does not own. Idempotent: confirming twice returns the original.
   */
  async confirmVersion(
    versionId: string,
    reviewedDefinition: StrategyDefinition,
    dispositions: Disposition[],
  ): Promise<NonNullable<StrategyVersion["confirmation"]>> {
    const { data, error } = await getSupabase()
      .rpc("confirm_strategy_version", {
        p_version_id: versionId,
        p_reviewed_definition: reviewedDefinition,
        p_dispositions: dispositions,
      })
      .single();
    if (error) fail("confirm this version", error);
    const row = data as {
      id: string;
      confirmed_at: string;
      definition_md5: string;
      dispositions: Disposition[] | null;
    };
    return {
      id: row.id,
      confirmedAt: row.confirmed_at,
      definitionMd5: row.definition_md5,
      dispositions: row.dispositions ?? [],
    };
  },

  /**
   * Updates append a new version rather than overwriting — the detail page
   * promises "definitions are versioned, never overwritten", and since migration
   * 0009 that promise is kept by the database rather than merely displayed.
   *
   * One statement, not two. The bump and the history row go through the
   * `save_strategy_version` RPC, which does both inside a single transaction, so a
   * strategy can no longer sit at v1.1 with nothing on file saying what v1.1 is.
   *
   * That mattered less before 0009 and matters a great deal now. The previous
   * two-statement form chose the recoverable order — bump first, history second —
   * on the grounds that a failed second write left a gap the next save simply
   * skipped past. But the history row now carries the definition snapshot, so a
   * missing one is not a cosmetic gap: any backtest run in that window points at a
   * version with no rules recorded, which is precisely the corruption 0009 exists
   * to prevent. Non-atomic was survivable when the row was metadata. It is not
   * survivable now that the row is the evidence.
   *
   * The version number is computed in SQL, not here. There is deliberately no
   * client-side `bumpVersion` left to disagree with it: two implementations of
   * "what follows 1.9" would collide on the `unique (strategy_id, version)`
   * constraint and surface as an error about something else entirely. `create` and
   * `duplicate` still set `FIRST_VERSION` directly, because starting a history is
   * not the same operation as extending one.
   */
  async saveVersion(
    id: string,
    changes: Partial<Strategy>,
    changeSummary: string,
    options: {
      /** The version row the trader edited. A different current version is a conflict. */
      expectedVersionId: string | null;
      /** Same id for a retried submit of the same edit (idempotency key). */
      requestId: string;
      authoring?: Record<string, unknown>;
    },
  ): Promise<Strategy> {
    const { data, error } = await getSupabase().rpc("save_strategy_version", {
      p_strategy_id: id,
      p_patch: toStrategyPatch(changes),
      p_change_summary: changeSummary,
      p_expected_version_id: options.expectedVersionId,
      p_request_id: options.requestId,
      p_authoring: options.authoring ?? null,
    });
    if (error) {
      if (error.code === "PT409") {
        throw new StaleVersionError(
          `${error.message}. Your change was not saved; reload to see the current version, then apply it again.`,
        );
      }
      if (error.code === "22023" && /nothing in the strategy/i.test(error.message)) {
        throw new Error("Nothing in the rules changed, so no new version was saved.");
      }
      fail("save the new version", error);
    }
    // Re-read so the history (with lineage) is exactly what the database holds. A replayed
    // retry (same request id) lands here too and reads the version the first call saved.
    void data;
    const saved = await strategyService.get(id);
    if (!saved) throw new Error("Strategy not found");
    return saved;
  },

  /**
   * Move a strategy between library states.
   *
   * A plain update, deliberately not `saveVersion`. Status is not part of the
   * definition a backtest was measured against, so filing one as archived would
   * otherwise mint a v1.1 whose rules are byte-identical to v1.0 — a history entry
   * recording that nothing happened to the logic, which every backtest comparison
   * then has to explain away. `saveVersion` is for changes to the rules; this is
   * filing, and filing does not deserve a version.
   *
   * Worth being plain about what this does *not* do, because "activate" invites the
   * assumption. Nothing in the app branches on status: it orders and filters the
   * library, colours a pill, and gets mentioned when the coach describes a strategy.
   * Activating one does not arm it, place an order, or start evaluating alerts —
   * there is no evaluator yet — so the menu that calls this has to say so.
   */
  async setStatus(id: string, status: StrategyStatus): Promise<Strategy> {
    // updated_at is left to the strategies_touch trigger, as in saveVersion: a value
    // sent from here would only be overwritten inside the same transaction.
    const { data, error } = await getSupabase()
      .from("strategies")
      .update({ status })
      .eq("id", id)
      .select(STRATEGY_COLUMNS)
      .single();

    if (error) fail("update the strategy", error);

    // History is not re-read. The callers are a library row and a header menu, and
    // neither renders versions — `list` leaves them empty for the same reason.
    return toStrategy(data as unknown as StrategyRow);
  },

  async duplicate(id: string, requestId: string = crypto.randomUUID()): Promise<Strategy> {
    const userId = await requireUserId();
    const source = await strategyService.get(id);
    if (!source) throw new Error("Strategy not found");

    const createdAt = nowIso();
    const changeSummary = `Duplicated from ${source.name} ${formatVersion(source.version)}`;
    // A genuine snapshot even though the rules came from elsewhere: this row is the copy's
    // v1.0. It is a ROOT: the copy has no ancestry of its own (the source's history stays
    // the source's), and the summary names where it came from.
    const result = await createWithFirstVersion(
      toStrategyInsert(
        {
          ...source,
          name: `${source.name} (Copy)`,
          status: "draft",
          version: FIRST_VERSION,
          createdAt,
          updatedAt: createdAt,
        },
        userId,
      ),
      changeSummary,
      undefined,
      requestId,
    );
    const row = result.strategy;
    if (result.replayed) return replayedCreate(row.id, result.version_id);
    return toStrategy(row, [
      {
        id: result.version_id,
        version: row.version,
        createdAt: row.created_at,
        changeSummary,
        definition: toStrategyDefinition(row),
        definitionSource: "snapshot",
        lineage: "root",
      },
    ]);
  },

  /**
   * Delete a strategy and everything the database hangs off it.
   *
   * The cascade is worth stating outright, because it reaches further than the row
   * the trader is looking at. `strategy_versions` (migration 0001) and `backtests`
   * both cascade, and `backtest_trades` cascades from backtests in turn — so this
   * destroys the entire measured history of the strategy, every run and every trade
   * in every run, not just the definition. `alerts` and `journal_entries` are
   * `on delete set null` instead: those rows survive with their own data intact and
   * simply stop pointing anywhere.
   *
   * Nothing is soft-deleted and there is no undo. The `archived` status is the
   * reversible version of this operation, which is why the menu offers it first and
   * why the confirmation spells out what the irreversible one takes with it.
   */
  async remove(id: string): Promise<void> {
    const { error } = await getSupabase().from("strategies").delete().eq("id", id);
    if (error) fail("delete the strategy", error);
  },
};
