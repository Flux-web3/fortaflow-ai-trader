import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase } from "@/lib/supabase/client";
import { journalService } from "@/lib/services/journalService";
import { assertJournalAttributionUiEnabled } from "@/lib/journalAttribution/flag";
import { readAllRows } from "@/lib/journalAttribution/readAll";
import type { BatchRowPayload } from "@/lib/journalAttribution/csvBatch";
import type {
  CsvDateOrder,
  DeclaredZoneKind,
  TimeZoneKind,
} from "@/lib/journalAttribution/localTime";
import type { ColumnMapping } from "@/lib/import/brokers";
import type { Direction, JournalEntry, JournalEntryDraft, TradeOutcome } from "@/lib/types";

/**
 * SPR-08 (FFB-014..017): everything that reads or writes a migration-0027 table or column.
 *
 * Nothing else in the app names those, so with VITE_JOURNAL_ATTRIBUTION_UI_ENABLED off the
 * journal runs exactly as before against a database without 0027. Every method here
 * refuses first, before touching Supabase, while the flag is off. Neither the flag nor this
 * file is an access control: RLS, the 0027 triggers and import_journal_batch are.
 */

function fail(action: string, error: PostgrestError): never {
  throw Object.assign(new Error(`Could not ${action}: ${error.message}`), {
    code: error.code,
    hint: error.hint,
  });
}

const num = (value: number | string | null): number | null =>
  value === null ? null : Number(value);
/** PostgREST writes `timestamp` as 2024-06-03T09:30:00; the app shows and sends a space. */
const localText = (value: string | null): string | null =>
  value === null ? null : value.replace("T", " ");

export const ATTRIBUTION_COLUMNS =
  "id, strategy_id, strategy_version_id, entered_local, exited_local, time_zone_kind, time_zone, " +
  "entered_at, exited_at, entered_offset_seconds, exited_offset_seconds, actual_risk_pct, stop_price, " +
  "import_batch_id";

interface AttributionRow {
  id: string;
  strategy_id: string | null;
  strategy_version_id: string | null;
  entered_local: string | null;
  exited_local: string | null;
  time_zone_kind: TimeZoneKind | null;
  time_zone: string | null;
  entered_at: string | null;
  exited_at: string | null;
  entered_offset_seconds: number | null;
  exited_offset_seconds: number | null;
  actual_risk_pct: number | string | null;
  stop_price: number | string | null;
  import_batch_id: string | null;
}

export interface EntryAttribution {
  entryId: string;
  strategyId: string | null;
  strategyVersionId: string | null;
  enteredLocal: string | null;
  exitedLocal: string | null;
  timeZoneKind: TimeZoneKind | null;
  timeZone: string | null;
  /** Derived by the database from the wall-clock time and the zone. */
  enteredAt: string | null;
  exitedAt: string | null;
  enteredOffsetSeconds: number | null;
  exitedOffsetSeconds: number | null;
  actualRiskPct: number | null;
  stopPrice: number | null;
  importBatchId: string | null;
}

function toAttribution(row: AttributionRow): EntryAttribution {
  return {
    entryId: row.id,
    strategyId: row.strategy_id,
    strategyVersionId: row.strategy_version_id,
    enteredLocal: localText(row.entered_local),
    exitedLocal: localText(row.exited_local),
    timeZoneKind: row.time_zone_kind,
    timeZone: row.time_zone,
    enteredAt: row.entered_at,
    exitedAt: row.exited_at,
    enteredOffsetSeconds: row.entered_offset_seconds,
    exitedOffsetSeconds: row.exited_offset_seconds,
    actualRiskPct: num(row.actual_risk_pct),
    stopPrice: num(row.stop_price),
    importBatchId: row.import_batch_id,
  };
}

/** Trade timing and plan fields the trader enters with the flag on. */
export interface TradeTiming {
  enteredLocal: string;
  exitedLocal: string | null;
  timeZoneKind: DeclaredZoneKind;
  timeZone: string;
  actualRiskPct: number | null;
  stopPrice: number | null;
  strategyVersionId: string | null;
}

function timingColumns(timing: TradeCorrection): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (timing.enteredLocal !== undefined) out["entered_local"] = timing.enteredLocal;
  if (timing.exitedLocal !== undefined) out["exited_local"] = timing.exitedLocal;
  if (timing.timeZoneKind !== undefined) out["time_zone_kind"] = timing.timeZoneKind;
  if (timing.timeZone !== undefined) out["time_zone"] = timing.timeZone;
  if (timing.actualRiskPct !== undefined) out["actual_risk_pct"] = timing.actualRiskPct;
  if (timing.stopPrice !== undefined) out["stop_price"] = timing.stopPrice;
  if (timing.strategyVersionId !== undefined) out["strategy_version_id"] = timing.strategyVersionId;
  return out;
}

/** A correction from the trade page. Only the keys present are written. */
export interface TradeCorrection extends Partial<Omit<TradeTiming, "enteredLocal">> {
  /** Null only for an import that never had an open time. */
  enteredLocal?: string | null;
  instrument?: string;
  direction?: Direction;
  entry?: number;
  exit?: number;
  positionSize?: number;
  pnl?: number;
  notes?: string;
  marketConditions?: string;
}

export interface JournalEvent {
  id: string;
  seq: number;
  eventType: "created" | "corrected" | "attributed" | "unattributed" | "reattributed" | "deleted";
  actorRole: string;
  reason: string | null;
  batchId: string | null;
  snapshot: Record<string, unknown> | null;
  changes: Record<string, { old: unknown; new: unknown }> | null;
  occurredAt: string;
}

/** The fields planned-versus-actual and the per-version summary read. */
export interface AttributedTrade {
  id: string;
  instrument: string;
  direction: Direction;
  entryPrice: number;
  stopPrice: number | null;
  actualRiskPct: number | null;
  enteredAt: string | null;
  exitedAt: string | null;
  strategyVersionId: string | null;
  source: JournalEntry["source"];
  tradedAt: string;
}

export interface ImportBatchMeta {
  fileSha256: string;
  fileName: string;
  byteSize: number;
  accountLabel: string;
  brokerProfile?: string;
  mapping: ColumnMapping;
  dateOrder: CsvDateOrder;
  timeZoneKind: DeclaredZoneKind;
  timeZone: string;
  strategyId?: string;
  strategyVersionId?: string;
  acknowledgeSameFile?: boolean;
  acknowledgeCoveredPeriod?: boolean;
}

export interface ImportRowResult {
  row_number: number;
  key_scheme: "ticket" | "row";
  occurrence: number;
  fingerprint: string;
  disposition: string;
  reason: string | null;
  entry_id: string | null;
  duplicate_of: string | null;
  attribution: string | null;
  traded_at: string | null;
  entered_at: string | null;
  exited_at: string | null;
}

export interface ImportResult {
  status: "preview" | "needs-decision" | "committed";
  batch_id?: string;
  same_file_batches: Array<{
    batch_id: string;
    created_at: string;
    account_label: string;
    file_name: string;
  }>;
  covered_period: { rows: number; from: string; to: string } | null;
  rows: ImportRowResult[];
}

export interface ImportBatchSummary {
  id: string;
  fileName: string;
  accountLabel: string;
  createdAt: string;
  rowCount: number;
  importedCount: number | null;
  alreadyCount: number | null;
  skippedCount: number | null;
  rejectedCount: number | null;
  attributedCount: number | null;
}

function batchPayload(meta: ImportBatchMeta): Record<string, unknown> {
  return {
    file_sha256: meta.fileSha256,
    file_name: meta.fileName,
    byte_size: meta.byteSize,
    account_label: meta.accountLabel,
    broker_profile: meta.brokerProfile ?? null,
    mapping: meta.mapping,
    date_order: meta.dateOrder,
    time_zone_kind: meta.timeZoneKind,
    time_zone: meta.timeZone,
    strategy_id: meta.strategyId ?? null,
    strategy_version_id: meta.strategyVersionId ?? null,
    acknowledge_same_file: meta.acknowledgeSameFile ?? false,
    acknowledge_covered_period: meta.acknowledgeCoveredPeriod ?? false,
  };
}

const service = {
  /** The 0027 fields of one trade, or undefined when it is not visible. */
  async attributionOf(entryId: string): Promise<EntryAttribution | undefined> {
    const { data, error } = await getSupabase()
      .from("journal_entries")
      .select(ATTRIBUTION_COLUMNS)
      .eq("id", entryId)
      .maybeSingle();
    if (error) fail("load the trade's attribution", error);
    return data ? toAttribution(data as unknown as AttributionRow) : undefined;
  },

  /** Attribution state of every trade, for the journal list filter. */
  async attributionIndex(): Promise<
    Map<string, { versionId: string | null; enteredAt: string | null }>
  > {
    const rows = await readAllRows(async (afterId) => {
      let request = getSupabase()
        .from("journal_entries")
        .select("id, strategy_version_id, entered_at")
        .order("id", { ascending: true });
      if (afterId) request = request.gt("id", afterId);
      const { data, error } = await request;
      if (error) fail("load attribution", error);
      return (data ?? []) as Array<{
        id: string;
        strategy_version_id: string | null;
        entered_at: string | null;
      }>;
    });
    const out = new Map<string, { versionId: string | null; enteredAt: string | null }>();
    for (const row of rows) {
      out.set(row.id, { versionId: row.strategy_version_id, enteredAt: row.entered_at });
    }
    return out;
  },

  /** Every trade attributed to one of this strategy's versions. */
  async attributedTrades(strategyId: string): Promise<AttributedTrade[]> {
    const rows = await readAllRows(async (afterId) => {
      let request = getSupabase()
        .from("journal_entries")
        .select(
          "id, instrument, direction, entry_price, stop_price, actual_risk_pct, entered_at, exited_at, " +
            "strategy_version_id, source, traded_at",
        )
        .eq("strategy_id", strategyId)
        .not("strategy_version_id", "is", null)
        .order("id", { ascending: true });
      if (afterId) request = request.gt("id", afterId);
      const { data, error } = await request;
      if (error) fail("load the attributed trades", error);
      return (data ?? []) as unknown as Array<{
        id: string;
        instrument: string;
        direction: Direction;
        entry_price: number | string;
        stop_price: number | string | null;
        actual_risk_pct: number | string | null;
        entered_at: string | null;
        exited_at: string | null;
        strategy_version_id: string | null;
        source: JournalEntry["source"];
        traded_at: string;
      }>;
    });
    return rows.map((row) => ({
      id: row.id,
      instrument: row.instrument,
      direction: row.direction,
      entryPrice: Number(row.entry_price),
      stopPrice: num(row.stop_price),
      actualRiskPct: num(row.actual_risk_pct),
      enteredAt: row.entered_at,
      exitedAt: row.exited_at,
      strategyVersionId: row.strategy_version_id,
      source: row.source,
      tradedAt: row.traded_at,
    }));
  },

  /** The append-only history of one trade, oldest first (kept after the trade is deleted). */
  async events(entryId: string): Promise<JournalEvent[]> {
    const { data, error } = await getSupabase()
      .from("journal_entry_events")
      .select("id, seq, event_type, actor_role, reason, batch_id, snapshot, changes, occurred_at")
      .eq("entry_id", entryId)
      .order("seq", { ascending: true });
    if (error) fail("load the trade's history", error);
    return (
      (data ?? []) as Array<{
        id: string;
        seq: number;
        event_type: JournalEvent["eventType"];
        actor_role: string;
        reason: string | null;
        batch_id: string | null;
        snapshot: Record<string, unknown> | null;
        changes: JournalEvent["changes"];
        occurred_at: string;
      }>
    ).map((row) => ({
      id: row.id,
      seq: row.seq,
      eventType: row.event_type,
      actorRole: row.actor_role,
      reason: row.reason,
      batchId: row.batch_id,
      snapshot: row.snapshot,
      changes: row.changes,
      occurredAt: row.occurred_at,
    }));
  },

  /** Logs a manual trade with its times, zone, plan fields and (optionally) its version. */
  async createManual(draft: JournalEntryDraft, timing: TradeTiming): Promise<JournalEntry> {
    return journalService.create(draft, timingColumns(timing));
  },

  /**
   * Writes a correction. The database keeps the previous values in the event log, derives
   * the instants again from any new wall-clock time, and refuses a change that would leave
   * an attribution invalid.
   */
  async correct(entryId: string, patch: TradeCorrection): Promise<EntryAttribution> {
    const columns: Record<string, unknown> = timingColumns(patch);
    if (patch.instrument !== undefined)
      columns["instrument"] = patch.instrument.trim().toUpperCase();
    if (patch.direction !== undefined) columns["direction"] = patch.direction;
    if (patch.entry !== undefined) columns["entry_price"] = patch.entry;
    if (patch.exit !== undefined) columns["exit_price"] = patch.exit;
    if (patch.positionSize !== undefined) columns["position_size"] = patch.positionSize;
    if (patch.notes !== undefined) columns["notes"] = patch.notes;
    if (patch.marketConditions !== undefined) columns["market_conditions"] = patch.marketConditions;
    if (patch.pnl !== undefined) {
      columns["pnl"] = patch.pnl;
      const outcome: TradeOutcome = patch.pnl > 0 ? "win" : patch.pnl < 0 ? "loss" : "breakeven";
      columns["outcome"] = outcome;
    }
    const { data, error } = await getSupabase()
      .from("journal_entries")
      .update(columns)
      .eq("id", entryId)
      .select(ATTRIBUTION_COLUMNS)
      .single();
    if (error) fail("save the correction", error);
    return toAttribution(data as unknown as AttributionRow);
  },

  /** Attributes a trade to one exact version (with its strategy), or clears it (null). */
  async setAttribution(
    entryId: string,
    strategyId: string | null,
    versionId: string | null,
  ): Promise<EntryAttribution> {
    const { data, error } = await getSupabase()
      .from("journal_entries")
      .update({ strategy_id: strategyId, strategy_version_id: versionId })
      .eq("id", entryId)
      .select(ATTRIBUTION_COLUMNS)
      .single();
    if (error) fail(versionId ? "attribute the trade" : "clear the attribution", error);
    return toAttribution(data as unknown as AttributionRow);
  },

  /** What committing this file would do, computed by the database. Writes nothing. */
  async previewImport(meta: ImportBatchMeta, rows: BatchRowPayload[]): Promise<ImportResult> {
    const { data, error } = await getSupabase().rpc("import_journal_batch", {
      p_batch: batchPayload(meta),
      p_rows: rows,
      p_commit: false,
    });
    if (error) fail("check the import", error);
    return data as ImportResult;
  },

  /**
   * Commits the import in ONE database transaction. Returns status 'needs-decision' and
   * writes nothing while any possible duplicate, same-file or covered-period decision is
   * missing.
   */
  async commitImport(meta: ImportBatchMeta, rows: BatchRowPayload[]): Promise<ImportResult> {
    const { data, error } = await getSupabase().rpc("import_journal_batch", {
      p_batch: batchPayload(meta),
      p_rows: rows,
      p_commit: true,
    });
    if (error) fail("import your trades", error);
    return data as ImportResult;
  },

  async recentBatches(limit = 10): Promise<ImportBatchSummary[]> {
    const { data, error } = await getSupabase()
      .from("journal_import_batches")
      .select(
        "id, file_name, account_label, created_at, row_count, imported_count, already_count, skipped_count, rejected_count, attributed_count",
      )
      .order("created_at", { ascending: false })
      .limit(limit);
    if (error) fail("load your imports", error);
    return (
      (data ?? []) as Array<{
        id: string;
        file_name: string;
        account_label: string;
        created_at: string;
        row_count: number;
        imported_count: number | null;
        already_count: number | null;
        skipped_count: number | null;
        rejected_count: number | null;
        attributed_count: number | null;
      }>
    ).map((row) => ({
      id: row.id,
      fileName: row.file_name,
      accountLabel: row.account_label,
      createdAt: row.created_at,
      rowCount: row.row_count,
      importedCount: row.imported_count,
      alreadyCount: row.already_count,
      skippedCount: row.skipped_count,
      rejectedCount: row.rejected_count,
      attributedCount: row.attributed_count,
    }));
  },
};

/** Every method refuses before validating input or touching Supabase while the flag is off. */
function gated<S extends Record<string, (...args: never[]) => Promise<unknown>>>(svc: S): S {
  const out: Record<string, unknown> = {};
  for (const [name, fn] of Object.entries(svc)) {
    out[name] = async (...args: never[]) => {
      assertJournalAttributionUiEnabled();
      return fn(...args);
    };
  }
  return out as S;
}

export const journalAttributionService = gated(service);
