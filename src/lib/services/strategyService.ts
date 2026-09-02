import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase, requireUserId } from "@/lib/supabase/client";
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
const draftDefaults = {
  description: "",
  market: "Forex",
  instruments: ["EUR/USD"],
  timeframe: "H1",
  sessions: ["London"],
  entryConditions: [] as StrategyCondition[],
  exitConditions: [] as StrategyCondition[],
  actions: [] as StrategyAction[],
  risk: {
    riskPerTradePct: 1,
    maxConcurrentPositions: 1,
    maxDailyLossPct: 3,
    stopLoss: "Structure-based stop below the entry candle",
    takeProfit: "3R fixed target",
    positionSizing: "Fixed fractional — 1% of equity per trade",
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
  return patch;
}

async function insertVersionRow(
  strategyId: string,
  userId: string,
  // `definition` is required rather than optional, because the column is `not null`
  // (migration 0009) and a version row without one is the exact defect that
  // migration exists to stop. Enforcing it here means a new caller cannot
  // reintroduce it by forgetting a field.
  version: StrategyVersion & { definition: StrategyDefinition },
): Promise<void> {
  const { error } = await getSupabase()
    .from("strategy_versions")
    .insert({
      strategy_id: strategyId,
      user_id: userId,
      version: version.version,
      change_summary: version.changeSummary,
      created_at: version.createdAt,
      win_rate_snapshot: version.winRateSnapshot ?? null,
      net_return_snapshot: version.netReturnSnapshot ?? null,
      definition: version.definition,
      // A first version written at the same moment as the strategy itself, so this
      // is the real thing and not a later reconstruction.
      definition_source: "snapshot",
    });
  if (error) fail("record the version history", error);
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
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

    return toStrategy(row, versions);
  },

  async create(input: Partial<Strategy> & { name: string }): Promise<Strategy> {
    const userId = await requireUserId();
    const createdAt = nowIso();

    const { data, error } = await getSupabase()
      .from("strategies")
      .insert(
        toStrategyInsert(
          {
            ...draftDefaults,
            ...input,
            name: input.name,
            // A new strategy is always a draft at v1.0, whatever the caller passed.
            status: "draft",
            tags: input.tags ?? ["ai-generated"],
            version: FIRST_VERSION,
            createdAt,
            updatedAt: createdAt,
          },
          userId,
        ),
      )
      .select(STRATEGY_COLUMNS)
      .single();

    if (error) fail("save the strategy", error);

    const row = data as unknown as StrategyRow;
    // Snapshotted from the row the database returned, not from `input`. Column
    // defaults and the draft defaults above have both already been applied by this
    // point, so this records the strategy that exists rather than the one that was
    // asked for.
    const version: StrategyVersion & { definition: StrategyDefinition } = {
      version: FIRST_VERSION,
      createdAt,
      // Not "Forta AI Strategy Builder": aiService.parseStrategy is keyword matching,
      // and this line is shown to the trader in version history. Rows written before
      // this change keep the old wording, deliberately — version history records what
      // it recorded, and rewriting a past entry to read better is the opposite of the
      // point of having one.
      changeSummary: "Created with the Strategy Builder",
      definition: toStrategyDefinition(row),
      definitionSource: "snapshot",
    };
    await insertVersionRow(row.id, userId, version);
    return toStrategy(row, [version]);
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
  ): Promise<Strategy> {
    const existing = await strategyService.get(id);
    if (!existing) throw new Error("Strategy not found");

    // updated_at is not sent: the strategies_touch trigger sets it, inside the same
    // transaction, and a value passed here would only be overwritten.
    const { data, error } = await getSupabase()
      .rpc("save_strategy_version", {
        p_strategy_id: id,
        p_patch: toStrategyPatch(changes),
        p_change_summary: changeSummary,
      })
      .single();

    if (error) fail("save the new version", error);

    const row = data as unknown as StrategyRow;
    const entry: StrategyVersion = {
      version: row.version,
      // The trigger's `now()` and the version row's `created_at` default are the
      // same transaction timestamp, so the strategy's updated_at *is* the moment
      // this version came into being — and it comes from the database rather than
      // from a client clock that may be minutes out.
      createdAt: row.updated_at,
      changeSummary,
      definition: toStrategyDefinition(row),
      definitionSource: "snapshot",
    };
    return toStrategy(row, [...existing.versions, entry]);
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

  async duplicate(id: string): Promise<Strategy> {
    const userId = await requireUserId();
    const source = await strategyService.get(id);
    if (!source) throw new Error("Strategy not found");

    const createdAt = nowIso();
    const { data, error } = await getSupabase()
      .from("strategies")
      .insert(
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
      )
      .select(STRATEGY_COLUMNS)
      .single();

    if (error) fail("duplicate the strategy", error);

    const row = data as unknown as StrategyRow;
    const version: StrategyVersion & { definition: StrategyDefinition } = {
      version: FIRST_VERSION,
      createdAt,
      changeSummary: `Duplicated from ${source.name} v${source.version}`,
      // A genuine snapshot even though the rules came from elsewhere: this row is
      // the copy's v1.0 and these are the rules it was created with. What the
      // source has done since is the source's own history.
      definition: toStrategyDefinition(row),
      definitionSource: "snapshot",
    };
    await insertVersionRow(row.id, userId, version);
    return toStrategy(row, [version]);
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
