/**
 * Strategy Builder V1 drafts and Pine import records (migration 0024).
 *
 * A draft is unsaved work from any creation method — visual, natural language or Pine —
 * held as the canonical spec. It is NOT a version: nothing here can be backtested, and
 * saving a draft as a strategy goes through strategyService (create_strategy /
 * save_strategy_version), which snapshots an immutable version.
 *
 * An import record keeps what the Pine analysis concluded: the source's SHA-256
 * fingerprint and byte count, the conversion report and when the trader confirmed their
 * right to process the script. The source text itself is never sent to the database.
 *
 * Reads do not filter by user_id: RLS (owner-only, FORCE) is the boundary.
 */
import type { PostgrestError } from "@supabase/supabase-js";
import { getSupabase } from "@/lib/supabase/client";
import type { ConversionReport } from "@/lib/strategy/pine/convert";
import { validateSpec, type ValidationStatus } from "@/lib/strategy/spec/validate";
import type { CreationMethod, StrategySpec } from "@/lib/strategy/spec/types";

export interface StrategyDraft {
  id: string;
  method: CreationMethod;
  title: string;
  spec: StrategySpec;
  validationStatus: ValidationStatus;
  strategyId: string | null;
  baseVersionId: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

interface DraftRow {
  id: string;
  method: CreationMethod;
  title: string;
  spec: StrategySpec;
  validation_status: ValidationStatus;
  strategy_id: string | null;
  base_version_id: string | null;
  archived_at: string | null;
  created_at: string;
  updated_at: string;
}

const DRAFT_COLUMNS =
  "id, method, title, spec, validation_status, strategy_id, base_version_id, archived_at, created_at, updated_at";

export interface ImportRecord {
  id: string;
  draftId: string | null;
  fingerprint: string;
  sourceBytes: number;
  pineVersion: number | null;
  scriptType: ConversionReport["scriptType"];
  status: ConversionReport["status"];
  report: ConversionReport;
  rightsConfirmedAt: string;
  createdAt: string;
}

interface ImportRow {
  id: string;
  draft_id: string | null;
  source_fingerprint: string;
  source_bytes: number;
  pine_version: number | null;
  script_type: ConversionReport["scriptType"];
  status: ConversionReport["status"];
  report: ConversionReport;
  rights_confirmed_at: string;
  created_at: string;
}

const IMPORT_COLUMNS =
  "id, draft_id, source_fingerprint, source_bytes, pine_version, script_type, status, report, rights_confirmed_at, created_at";

function fail(action: string, error: PostgrestError): never {
  throw new Error(`Could not ${action}: ${error.message}`);
}

const toDraft = (r: DraftRow): StrategyDraft => ({
  id: r.id,
  method: r.method,
  title: r.title,
  spec: r.spec,
  validationStatus: r.validation_status,
  strategyId: r.strategy_id,
  baseVersionId: r.base_version_id,
  archivedAt: r.archived_at,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toImport = (r: ImportRow): ImportRecord => ({
  id: r.id,
  draftId: r.draft_id,
  fingerprint: r.source_fingerprint,
  sourceBytes: r.source_bytes,
  pineVersion: r.pine_version,
  scriptType: r.script_type,
  status: r.status,
  report: r.report,
  rightsConfirmedAt: r.rights_confirmed_at,
  createdAt: r.created_at,
});

export const strategyDraftService = {
  async list(options: { includeArchived?: boolean } = {}): Promise<StrategyDraft[]> {
    let q = getSupabase()
      .from("strategy_drafts")
      .select(DRAFT_COLUMNS)
      .order("updated_at", { ascending: false });
    if (!options.includeArchived) q = q.is("archived_at", null);
    const { data, error } = await q;
    if (error) fail("load your drafts", error);
    return (data as unknown as DraftRow[]).map(toDraft);
  },

  async get(id: string): Promise<StrategyDraft | undefined> {
    const { data, error } = await getSupabase()
      .from("strategy_drafts")
      .select(DRAFT_COLUMNS)
      .eq("id", id)
      .maybeSingle();
    if (error) fail("load the draft", error);
    return data ? toDraft(data as unknown as DraftRow) : undefined;
  },

  /**
   * Create or update a draft. The validation status is recomputed from the spec here, so
   * the stored status always describes the stored spec; it is a label for the library,
   * not a gate (every save and backtest validates again).
   */
  async save(input: {
    id?: string;
    method: CreationMethod;
    spec: StrategySpec;
    strategyId?: string | null;
    baseVersionId?: string | null;
  }): Promise<StrategyDraft> {
    const row = {
      method: input.method,
      title: (input.spec.name || "Untitled draft").slice(0, 200),
      spec: input.spec,
      validation_status: validateSpec(input.spec).status,
      strategy_id: input.strategyId ?? null,
      base_version_id: input.baseVersionId ?? null,
    };
    const q = input.id
      ? getSupabase().from("strategy_drafts").update(row).eq("id", input.id)
      : getSupabase().from("strategy_drafts").insert(row);
    const { data, error } = await q.select(DRAFT_COLUMNS).single();
    if (error) fail("save the draft", error);
    return toDraft(data as unknown as DraftRow);
  },

  async archive(id: string, archived = true): Promise<StrategyDraft> {
    const { data, error } = await getSupabase()
      .from("strategy_drafts")
      .update({ archived_at: archived ? new Date().toISOString() : null })
      .eq("id", id)
      .select(DRAFT_COLUMNS)
      .single();
    if (error) fail(archived ? "archive the draft" : "restore the draft", error);
    return toDraft(data as unknown as DraftRow);
  },

  async remove(id: string): Promise<void> {
    const { error } = await getSupabase().from("strategy_drafts").delete().eq("id", id);
    if (error) fail("delete the draft", error);
  },

  /**
   * Record one Pine analysis. `sourceBytes` and the report's fingerprint describe the
   * source; the source itself is not a parameter, so it cannot be sent by mistake.
   */
  async recordImport(input: {
    report: ConversionReport;
    sourceBytes: number;
    rightsConfirmedAt: string;
    draftId?: string | null;
  }): Promise<ImportRecord> {
    const { data, error } = await getSupabase()
      .from("strategy_imports")
      .insert({
        draft_id: input.draftId ?? null,
        source_fingerprint: input.report.fingerprint,
        source_bytes: input.sourceBytes,
        pine_version: input.report.version,
        script_type: input.report.scriptType,
        status: input.report.status,
        report: input.report,
        rights_confirmed_at: input.rightsConfirmedAt,
      })
      .select(IMPORT_COLUMNS)
      .single();
    if (error) fail("record the import", error);
    return toImport(data as unknown as ImportRow);
  },

  async listImports(): Promise<ImportRecord[]> {
    const { data, error } = await getSupabase()
      .from("strategy_imports")
      .select(IMPORT_COLUMNS)
      .order("created_at", { ascending: false });
    if (error) fail("load your imports", error);
    return (data as unknown as ImportRow[]).map(toImport);
  },
};
