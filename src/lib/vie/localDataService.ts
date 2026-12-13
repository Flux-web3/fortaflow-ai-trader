/**
 * Authenticated client-side facade for the personal research workspace.
 *
 * Call these functions only from browser interactions. User identity is derived from the
 * current Supabase session; callers cannot supply or override it. Raw files, bars and run
 * results remain in this browser's IndexedDB and are never sent to Supabase.
 *
 * Owner partitioning here is an application rule, not a security boundary: anyone with
 * access to this browser profile can read the database with developer tools, and nothing is
 * encrypted. See docs/vie/research-store.md.
 */
import { requireUserId } from "../supabase/client";
import {
  lastMigrationReport,
  migrateLegacyStore,
  removeVerifiedLegacyCopies,
  type MigrationReport,
} from "./legacyMigration";
import { decisionFor } from "./localStore";
import {
  listResearchRuns,
  recordResearchRun,
  runResearchDatasetBacktest,
  summarise,
  verifyResearchRun,
  type ReplayStrategy,
  type RunVerification,
  type PersonalRunSummary,
  type ResearchBacktestRequest,
} from "./personalBacktest";
import { ResearchStore, type DatasetRecord } from "./researchStore";
import {
  blobByteSource,
  stageStreamingImport,
  type ImportProgress,
  type StagedImport,
  type StreamImportInput,
} from "./streamingImport";

let store: ResearchStore | null = null;
let migration: Promise<MigrationReport | null> | null = null;

export function researchStore(): ResearchStore {
  store ??= new ResearchStore();
  return store;
}

function newId(): string {
  if (!globalThis.crypto?.randomUUID) throw new Error("Secure random ID generation is unavailable");
  return globalThis.crypto.randomUUID();
}

export interface WorkspaceStatus {
  usage: number | null;
  quota: number | null;
  persisted: boolean | null;
  migration: MigrationReport | null;
  recoveredImports: number;
}

/**
 * Once per page: clean up imports a closed page left behind, then migrate the v1 store
 * (idempotent; legacy copies are kept). Safe to call repeatedly.
 */
export async function initialiseWorkspace(): Promise<WorkspaceStatus> {
  await requireUserId();
  const s = researchStore();
  const recovered = await s.recoverInterrupted();
  migration ??= migrateLegacyStore({
    store: s,
    legacyFactory: globalThis.indexedDB,
    runStorage: typeof window === "undefined" ? null : window.localStorage,
  }).catch(async () => lastMigrationReport(s));
  const [report, estimate, persisted] = await Promise.all([migration, s.estimate(), s.persisted()]);
  return {
    usage: estimate?.usage ?? null,
    quota: estimate?.quota ?? null,
    persisted,
    migration: report,
    recoveredImports: recovered.interrupted,
  };
}

export type BrowserStageOptions = Omit<
  StreamImportInput,
  "source" | "store" | "datasetId" | "sessionId" | "userId" | "fileName" | "onProgress" | "signal"
>;

/** Streams a selected File into an invisible staging dataset and returns its report. */
export async function stageUserFile(
  file: File,
  options: BrowserStageOptions,
  control: { signal?: AbortSignal; onProgress?: (p: ImportProgress) => void } = {},
): Promise<StagedImport> {
  const userId = await requireUserId();
  return stageStreamingImport({
    ...options,
    source: blobByteSource(file),
    fileName: file.name,
    store: researchStore(),
    datasetId: newId(),
    sessionId: newId(),
    userId,
    ...(control.signal ? { signal: control.signal } : {}),
    ...(control.onProgress ? { onProgress: control.onProgress } : {}),
  });
}

export async function listSavedDatasets(): Promise<DatasetRecord[]> {
  const userId = await requireUserId();
  const at = new Date();
  return (await researchStore().listDatasets(userId)).filter(
    (d) => decisionFor(d, "display_personal", at).allowed,
  );
}

export async function deleteSavedDataset(id: string): Promise<boolean> {
  const userId = await requireUserId();
  return researchStore().deleteDataset(id, userId);
}

export async function clearAllSavedDatasets(): Promise<number> {
  const userId = await requireUserId();
  return researchStore().clearOwner(userId);
}

export async function runSavedDatasetBacktest(
  req: Omit<ResearchBacktestRequest, "ownerUserId" | "store">,
): Promise<PersonalRunSummary> {
  const ownerUserId = await requireUserId();
  const outcome = await runResearchDatasetBacktest({ ...req, ownerUserId, store: researchStore() });
  const summary = summarise(outcome);
  await recordResearchRun(researchStore(), summary);
  return summary;
}

/** FFB-007: replay a stored run from its retained dataset and compare (owner-scoped). */
export async function verifySavedRun(
  summary: PersonalRunSummary,
  strategy: ReplayStrategy,
): Promise<RunVerification> {
  const ownerUserId = await requireUserId();
  if (summary.provenance.ownerUserId !== ownerUserId) {
    return { state: "unverifiable", detail: "This run belongs to another user." };
  }
  return verifyResearchRun(researchStore(), summary, strategy);
}

export async function listSavedRuns(limit = 20): Promise<PersonalRunSummary[]> {
  const userId = await requireUserId();
  return listResearchRuns(researchStore(), userId, limit);
}

/** Explicit user action: remove v1 copies of this user's datasets that re-verify now. */
export async function removeOldCopies() {
  const ownerUserId = await requireUserId();
  return removeVerifiedLegacyCopies({
    store: researchStore(),
    legacyFactory: globalThis.indexedDB,
    ownerUserId,
  });
}
