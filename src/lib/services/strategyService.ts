import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase, requireUserId } from "@/lib/supabase/client";
import {
  STRATEGY_COLUMNS,
  STRATEGY_VERSION_COLUMNS,
  toStrategy,
  toStrategyInsert,
  toStrategyVersion,
  type StrategyRow,
  type StrategyVersionRow,
} from "@/lib/supabase/rows";
import { mockStrategyDNA } from "@/lib/mock/data";
import type {
  RiskRules,
  Strategy,
  StrategyAction,
  StrategyCondition,
  StrategyDNA,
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

function bumpVersion(version: string) {
  const [major, minor] = version.split(".");
  return `${major}.${Number(minor ?? 0) + 1}`;
}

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
  version: StrategyVersion,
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
    const version: StrategyVersion = {
      version: FIRST_VERSION,
      createdAt,
      changeSummary: "Created with Forta AI Strategy Builder",
    };
    await insertVersionRow(row.id, userId, version);
    return toStrategy(row, [version]);
  },

  /**
   * Updates append a new version rather than overwriting — the detail page
   * promises "definitions are versioned, never overwritten".
   *
   * Two statements, not one transaction. The strategy row is bumped first and the
   * history row written second, which is the safer order of the two: if the second
   * write fails, the strategy sits at v1.1 with its history row missing, and
   * retrying bumps to v1.2 and succeeds. Writing history first would leave a row
   * that a retry then collides with, because strategy_versions is UNIQUE on
   * (strategy_id, version) — the save would stay broken until someone deleted it
   * by hand. Make this atomic by moving both writes into a Postgres function and
   * calling it through rpc().
   */
  async saveVersion(
    id: string,
    changes: Partial<Strategy>,
    changeSummary: string,
  ): Promise<Strategy> {
    const userId = await requireUserId();
    const existing = await strategyService.get(id);
    if (!existing) throw new Error("Strategy not found");

    const version = bumpVersion(existing.version);
    // updated_at is left out: the strategies_touch trigger sets it, and sending a
    // value here would just be overwritten.
    const { data, error } = await getSupabase()
      .from("strategies")
      .update({ ...toStrategyPatch(changes), version })
      .eq("id", id)
      .select(STRATEGY_COLUMNS)
      .single();

    if (error) fail("save the new version", error);

    const entry: StrategyVersion = { version, createdAt: nowIso(), changeSummary };
    await insertVersionRow(id, userId, entry);
    return toStrategy(data as unknown as StrategyRow, [...existing.versions, entry]);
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
    const version: StrategyVersion = {
      version: FIRST_VERSION,
      createdAt,
      changeSummary: `Duplicated from ${source.name} v${source.version}`,
    };
    await insertVersionRow(row.id, userId, version);
    return toStrategy(row, [version]);
  },

  /**
   * Still the hand-written profile from the mock catalogue.
   *
   * StrategyDNA is a derived read, not a table — migration 0001 leaves it out of
   * the schema deliberately. The catalogue only ever contained one entry, so every
   * strategy has always fallen through to the same profile; that is unchanged
   * here, not introduced by the move to Supabase. The real version is
   * dnaService.profile(), which computes a StrategyDNAProfile from actual trades.
   */
  async dna(id: string): Promise<StrategyDNA> {
    const profile = mockStrategyDNA[id] ?? mockStrategyDNA["str-london-liquidity-sweep"]!;
    return Promise.resolve(profile);
  },
};
