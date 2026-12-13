import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeft,
  Blocks,
  FileCode2,
  ImageUp,
  Layers,
  MessageSquareText,
  RotateCcw,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { Panel } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { ChartImportPanel } from "@/components/strategy/ChartImportPanel";
import { GuidedBuilder, type GuidedStep } from "@/components/strategy/builder/GuidedBuilder";
import { StrategyConversation } from "@/components/strategy/builder/StrategyConversation";
import { StrategyReview } from "@/components/strategy/builder/StrategyReview";
import { PineImportPanel, type PineResult } from "@/components/strategy/v1/PineImportPanel";
import { SpecReviewPanel } from "@/components/strategy/v1/SpecReviewPanel";
import { StagedWorkflowBuilder } from "@/components/strategy/v1/StagedWorkflowBuilder";
import { strategyDraftService } from "@/lib/services/strategyDraftService";
import { compileSpec } from "@/lib/strategy/spec/compile";
import {
  emptyStaged,
  specFromStaged,
  stagedFromSpec,
  type StagedModel,
} from "@/lib/strategy/spec/stagedModel";
import type { StrategySpec } from "@/lib/strategy/spec/types";
import { strategyService, type ParsedStrategyDraft } from "@/lib/services";
import { invalidateAfterStrategyChange } from "@/lib/queryInvalidation";
import {
  provenanceChangeSummary,
  provenanceLabel,
  type Disposition,
  type DraftOrigin,
} from "@/lib/strategy/confirmation";
import {
  authoringForStorage,
  emptyDraft,
  fromParsed,
  markMode,
  noteConversation,
  reviewFor,
  toStrategyInput,
  type StrategyDraft,
} from "@/lib/strategy/draft";
import { startInterview, type InterviewState } from "@/lib/strategy/interview";
import { currentVersionRow } from "@/lib/strategy/versionLabel";
import { strategyBuilderSearchSchema } from "@/lib/validation/routeSearch";

export const Route = createFileRoute("/strategies/new")({
  head: () => ({
    meta: [
      { title: "Strategy Builder — FortaFlow" },
      {
        name: "description",
        content:
          "Build a strategy step by step with blocks, or describe it in your own words and answer FortaFlow's clarifying questions. Review and confirm the exact definition before it can be backtested.",
      },
      { property: "og:title", content: "Strategy Builder — FortaFlow" },
      {
        property: "og:description",
        content: "Two ways to build one testable, explicitly confirmed strategy definition.",
      },
    ],
  }),
  validateSearch: strategyBuilderSearchSchema,
  component: StrategyBuilder,
});

/**
 * The Strategy Builder entry point (FFB-005, dual-mode specification).
 *
 *   Build with blocks     — GuidedBuilder, six revisitable steps.
 *   Describe your strategy — StrategyConversation, free text + chart images + questions.
 *
 * Both edit ONE InterviewState (a canonical StrategyDraft plus the interview's answers),
 * so switching modes never loses the text, answers, attachments, edits or open items.
 * Both end on the same StrategyReview, where saving and confirming are separate, explicit
 * actions: "Save and confirm" saves the version and then records the confirmation; a
 * failure of the second step leaves an honest unconfirmed draft and says so.
 *
 * Unsaved work is kept in this browser (localStorage) until it is saved or discarded, and
 * leaving the page with unsaved work asks first.
 */
type Stage = "choose" | "guided" | "text" | "text-review" | "staged" | "pine" | "spec";

interface Saved {
  version: 1;
  stage: Stage;
  step: GuidedStep;
  interview: InterviewState;
  /** Strategy Builder V1: the staged top-down model, when that builder is in use. */
  staged?: StagedModel;
}

const STORAGE_KEY = "fortaflow:strategy-builder-draft:v1";

function loadSaved(): Saved | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? (JSON.parse(raw) as Saved) : null;
    return parsed?.version === 1 && parsed.interview?.draft ? parsed : null;
  } catch {
    return null;
  }
}

function StrategyBuilder() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [stage, setStage] = useState<Stage>("choose");
  const [step, setStep] = useState<GuidedStep>("basics");
  const [interview, setInterview] = useState<InterviewState>(() =>
    startInterview(emptyDraft("text")),
  );
  const [recovered, setRecovered] = useState<Saved | null>(null);
  // Strategy Builder V1 state: the staged builder's model, a Pine import, a reopened draft.
  const [staged, setStaged] = useState<StagedModel>(() => emptyStaged());
  const [stagedText, setStagedText] = useState(false);
  const [pine, setPine] = useState<PineResult | null>(null);
  const [openSpec, setOpenSpec] = useState<StrategySpec | null>(null);
  const [draftId, setDraftId] = useState<string | null>(null);
  // Editing a saved staged strategy: the version the edit started from (stale = conflict).
  const [editTarget, setEditTarget] = useState<{
    id: string;
    name: string;
    baseVersionId: string | null;
  } | null>(null);
  const search = Route.useSearch();
  useEffect(() => {
    const id = search.edit;
    if (!id) return;
    let cancelled = false;
    void strategyService.get(id).then((s) => {
      if (cancelled || !s) return;
      const m = s.spec ? stagedFromSpec(s.spec) : null;
      if (!m) {
        setError("This strategy cannot be edited in the staged builder.");
        return;
      }
      const current = currentVersionRow(s);
      setEditTarget({
        id: s.id,
        name: s.name,
        baseVersionId: current.ok ? (current.row.id ?? null) : null,
      });
      setStaged(m);
      setStagedText(false);
      setStage("staged");
    });
    return () => {
      cancelled = true;
    };
  }, [search.edit]);
  const drafts = useQuery({
    queryKey: ["strategy-drafts"],
    queryFn: () => strategyDraftService.list(),
    enabled: stage === "choose",
    retry: false,
  });
  const [fromChart, setFromChart] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const draft = interview.draft;
  const dirty = stage !== "choose" && !saved;
  // One request id per draft content (FFB-006): retrying "Save" after a timeout or a lost
  // response sends the same id, so the server replays the first save instead of creating
  // a second strategy. Any edit to what would be saved gets a fresh id.
  const saveRequest = useRef<{ key: string; id: string } | null>(null);
  function requestIdFor(key: string): string {
    if (saveRequest.current?.key !== key) saveRequest.current = { key, id: crypto.randomUUID() };
    return saveRequest.current.id;
  }

  // Offer to resume unsaved work from this browser. Read after mount (no SSR storage).
  useEffect(() => {
    const previous = loadSaved();
    if (previous && previous.stage !== "choose") setRecovered(previous);
  }, []);

  useEffect(() => {
    if (!dirty) return;
    // A Pine source is never written to this browser's storage: only the staged model and
    // the older interview state are kept here.
    if (stage === "pine" || stage === "spec") return;
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        version: 1,
        stage,
        step,
        interview,
        ...(stage === "staged" ? { staged } : {}),
      } satisfies Saved),
    );
  }, [dirty, stage, step, interview, staged]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const items = useMemo(() => reviewFor(draft), [draft]);

  function start(mode: "guided" | "text") {
    setRecovered(null);
    window.localStorage.removeItem(STORAGE_KEY);
    setInterview(startInterview(emptyDraft(mode)));
    setStep("basics");
    setStage(mode === "guided" ? "guided" : "text");
  }

  function startStaged(withText: boolean) {
    setRecovered(null);
    window.localStorage.removeItem(STORAGE_KEY);
    setStaged(emptyStaged());
    setStagedText(withText);
    setDraftId(null);
    setStage("staged");
  }

  function startPine() {
    setRecovered(null);
    setPine(null);
    setDraftId(null);
    setStage("pine");
  }

  /** The spec the current V1 stage would save. */
  function currentSpec(): StrategySpec | null {
    if (stage === "staged")
      return specFromStaged(staged, stagedText ? "natural-language" : "visual");
    if (stage === "pine") return pine?.spec ?? null;
    if (stage === "spec") return openSpec;
    return null;
  }

  async function saveDraft() {
    const spec = currentSpec();
    if (!spec) return;
    try {
      const d = await strategyDraftService.save({
        ...(draftId ? { id: draftId } : {}),
        method: spec.creation.method,
        spec,
      });
      setDraftId(d.id);
      if (stage === "pine" && pine && !draftId) {
        await strategyDraftService.recordImport({
          report: pine.report,
          sourceBytes: pine.sourceBytes,
          rightsConfirmedAt: pine.rightsConfirmedAt,
          draftId: d.id,
        });
      }
      await queryClient.invalidateQueries({ queryKey: ["strategy-drafts"] });
      toast.success(
        "Draft saved to your account. It is not a strategy version and cannot be backtested.",
      );
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "The draft could not be saved.");
    }
  }

  /**
   * Save a canonical spec as a strategy (create_strategy: strategy + immutable first
   * version), then optionally confirm that exact version. Same contract as the older modes.
   */
  async function saveSpec(spec: StrategySpec, confirm: boolean) {
    setBusy(true);
    setError(null);
    const compiled = compileSpec(spec);
    if (!compiled.ok || !compiled.definition) {
      setError("This definition cannot be saved yet: answer the open questions first.");
      setBusy(false);
      return;
    }
    const def = compiled.definition;
    const origin: DraftOrigin = {
      provenance:
        spec.creation.method === "pine"
          ? "pine-import"
          : spec.creation.method === "natural-language"
            ? "text-parser"
            : "structured-builder",
      edited: false,
    };
    const authoring = { ...origin, method: spec.creation.method, builder: "strategy-builder-v1" };
    const changeSummary = provenanceChangeSummary(origin);
    if (editTarget) {
      try {
        const updated = await strategyService.saveVersion(
          editTarget.id,
          { ...def, spec, ...(def.workflow ? { workflow: def.workflow } : {}) },
          "Edited in the staged builder",
          {
            expectedVersionId: editTarget.baseVersionId,
            requestId: requestIdFor(JSON.stringify(["edit", editTarget.id, spec])),
            authoring,
          },
        );
        setSaved(true);
        window.localStorage.removeItem(STORAGE_KEY);
        const current = currentVersionRow(updated);
        if (confirm && current.ok && current.row.id && current.row.definition) {
          await strategyService.confirmVersion(current.row.id, current.row.definition, []);
          toast.success(`Saved and confirmed version ${updated.version}.`);
        } else toast.success(`Saved version ${updated.version} (unconfirmed).`);
        await invalidateAfterStrategyChange(queryClient);
        navigate({ to: "/strategies/$strategyId", params: { strategyId: updated.id } });
      } catch (e) {
        setError(
          `Not saved: ${e instanceof Error ? e.message : "the version could not be saved"}.`,
        );
      } finally {
        setBusy(false);
      }
      return;
    }
    let created;
    try {
      const input = { ...def, spec, ...(def.workflow ? { workflow: def.workflow } : {}) };
      created = await strategyService.create(input, {
        changeSummary,
        authoring,
        requestId: requestIdFor(JSON.stringify([input, changeSummary, authoring])),
      });
    } catch (e) {
      setError(
        `Not saved: ${e instanceof Error ? e.message : "the strategy could not be saved"}. Your work is kept here.`,
      );
      setBusy(false);
      return;
    }
    setSaved(true);
    window.localStorage.removeItem(STORAGE_KEY);
    if (stage === "pine" && pine) {
      try {
        await strategyDraftService.recordImport({
          report: pine.report,
          sourceBytes: pine.sourceBytes,
          rightsConfirmedAt: pine.rightsConfirmedAt,
          draftId,
        });
      } catch {
        toast.error("The strategy was saved, but the import record could not be stored.");
      }
    }
    if (draftId) await strategyDraftService.remove(draftId).catch(() => undefined);
    const version = created.versions[0];
    if (confirm && version?.id && version.definition) {
      try {
        await strategyService.confirmVersion(version.id, version.definition, []);
        toast.success(`Saved and confirmed version ${created.version}. It can now be backtested.`);
      } catch (e) {
        toast.error(
          `Saved as unconfirmed — confirmation failed (${e instanceof Error ? e.message : "unknown error"}). Confirm it from the strategy page.`,
        );
      }
    } else {
      toast.success(
        "Saved as an unconfirmed strategy. It cannot be backtested until you confirm it.",
      );
    }
    await invalidateAfterStrategyChange(queryClient);
    navigate({ to: "/strategies/$strategyId", params: { strategyId: created.id } });
  }

  function switchToBlocks(target: GuidedStep = "basics") {
    setInterview((s) => ({ ...s, draft: markMode(s.draft, "guided") }));
    setStep(target);
    setStage("guided");
  }

  function switchToText() {
    setInterview((s) => ({ ...s, draft: markMode(s.draft, "text") }));
    setStage("text");
  }

  function acceptChartDraft(parsed: ParsedStrategyDraft) {
    let next = fromParsed(parsed, emptyDraft("text"), "model");
    // An instrument or timeframe read off a picture is the model's reading, not the
    // trader's statement: both must be accepted or changed at review.
    next = {
      ...next,
      assumptions: [
        ...(parsed.instruments[0]
          ? [
              {
                field: "instrument" as const,
                value: parsed.instruments[0],
                reason: `Read from your chart by a model as ${parsed.instruments[0]}. Confirm it or choose another.`,
              },
            ]
          : []),
        {
          field: "timeframe" as const,
          value: parsed.timeframe,
          reason: `Read from your chart by a model as ${parsed.timeframe} (or defaulted if unreadable). Confirm it or choose another.`,
        },
      ],
      authoring: {
        ...next.authoring,
        provenance: "chart-model",
        originalText: parsed.description || "(from a chart image)",
      },
    };
    next = noteConversation(next, {
      role: "fortaflow",
      kind: "note",
      text: "Rules read from your chart image by a model. Check every rule; nothing it could not see was filled in.",
    });
    setInterview(startInterview(next));
    setFromChart(false);
    setStage("text");
  }

  function definitionForReview() {
    return {
      name: draft.name,
      description: draft.description,
      market: draft.market,
      instruments: draft.instruments,
      timeframe: draft.timeframe,
      sessions: draft.sessions,
      entryConditions: draft.entryConditions,
      exitConditions: draft.exitConditions,
      stopLoss: draft.risk.stopLoss,
      takeProfit: draft.risk.takeProfit,
      riskPerTradePct: draft.risk.riskPerTradePct,
      maxDailyLossPct: draft.risk.maxDailyLossPct,
      maxBarsInTrade: draft.risk.maxBarsInTrade,
      flatAtUtcDayEnd: draft.risk.flatAtUtcDayEnd,
    };
  }

  async function save(confirm: Disposition[] | null) {
    setBusy(true);
    setError(null);
    let created;
    try {
      const input = toStrategyInput(draft);
      const changeSummary = provenanceChangeSummary(draft.authoring);
      const authoring = authoringForStorage(draft) as unknown as Record<string, unknown>;
      created = await strategyService.create(input, {
        changeSummary,
        authoring,
        requestId: requestIdFor(JSON.stringify([input, changeSummary, authoring])),
      });
    } catch (e) {
      // Nothing was saved: the work stays on screen and in this browser.
      setError(
        `Not saved: ${e instanceof Error ? e.message : "the strategy could not be saved"}. Your work is kept here.`,
      );
      setBusy(false);
      return;
    }
    setSaved(true);
    window.localStorage.removeItem(STORAGE_KEY);
    const version = created.versions[0];
    if (confirm && version?.id && version.definition) {
      try {
        await strategyService.confirmVersion(version.id, version.definition, confirm);
        toast.success(`Saved and confirmed version ${created.version}. It can now be backtested.`);
      } catch (e) {
        toast.error(
          `Saved as an unconfirmed draft — confirmation failed (${e instanceof Error ? e.message : "unknown error"}). Confirm it from the strategy page.`,
        );
      }
    } else {
      toast.success("Saved as an unconfirmed draft. It cannot be backtested until you confirm it.");
    }
    await invalidateAfterStrategyChange(queryClient);
    navigate({ to: "/strategies/$strategyId", params: { strategyId: created.id } });
  }

  const review = (
    <StrategyReview
      definition={definitionForReview()}
      items={items}
      preset={interview.presetDispositions}
      provenance={provenanceLabel(draft.authoring)}
      busy={busy}
      error={error}
      primaryLabel="Save and confirm this version"
      onConfirm={(dispositions) => void save(dispositions)}
      secondary={{
        label: "Save as unconfirmed draft",
        onClick: () => {
          if (items.some((i) => i.kind === "no-timeframe" || i.kind === "no-name")) {
            setError("A name and a timeframe are needed even to save a draft.");
            return;
          }
          void save(null);
        },
      }}
      onEdit={(section) => switchToBlocks(section)}
    />
  );

  return (
    <AppShell title="Strategy Builder">
      <div className="flex flex-col gap-6">
        <Link
          to="/strategies"
          className="inline-flex items-center gap-2 text-[13px] text-on-surface-variant hover:text-primary"
        >
          <ArrowLeft className="h-4 w-4" /> Back to library
        </Link>

        {recovered ? (
          <div
            role="status"
            className="flex flex-wrap items-center gap-3 rounded-lg border border-outline-variant p-3 text-[13px]"
          >
            <RotateCcw className="h-4 w-4" /> You have an unsaved strategy draft in this browser.
            <Button
              size="sm"
              onClick={() => {
                setInterview(recovered.interview);
                setStep(recovered.step);
                if (recovered.staged) setStaged(recovered.staged);
                setStage(recovered.stage);
                setRecovered(null);
              }}
            >
              Resume it
            </Button>
            <Button
              size="sm"
              variant="outline"
              onClick={() => {
                window.localStorage.removeItem(STORAGE_KEY);
                setRecovered(null);
              }}
            >
              Discard it
            </Button>
          </div>
        ) : null}

        {stage === "choose" ? (
          <div className="grid gap-4 lg:grid-cols-3">
            <Panel>
              <div className="flex h-full flex-col gap-3 p-1">
                <Blocks className="h-6 w-6 text-primary" aria-hidden />
                <h2 className="font-display text-lg font-semibold text-on-surface">
                  Build visually
                </h2>
                <p className="text-[13px] text-on-surface-variant">
                  Pick rules from the engine’s own indicator and pattern catalogue. Use single-stage
                  rules, or a top-down sequence: a higher-timeframe setup, lower-timeframe
                  confluence, then a separate entry trigger.
                </p>
                <div className="mt-auto flex flex-col gap-2">
                  <Button onClick={() => start("guided")}>Build visually</Button>
                  <Button variant="outline" onClick={() => startStaged(false)}>
                    <Layers className="h-4 w-4" /> Top-down: setup → confluence → entry
                  </Button>
                </div>
              </div>
            </Panel>
            <Panel>
              <div className="flex h-full flex-col gap-3 p-1">
                <MessageSquareText className="h-6 w-6 text-primary" aria-hidden />
                <h2 className="font-display text-lg font-semibold text-on-surface">
                  Describe strategy
                </h2>
                <p className="text-[13px] text-on-surface-variant">
                  Explain it in your own words and answer FortaFlow’s questions about anything
                  unclear or missing. Nothing you did not say is filled in.
                </p>
                <div className="mt-auto flex flex-col gap-2">
                  <Button onClick={() => start("text")}>Describe strategy</Button>
                  <Button variant="outline" onClick={() => startStaged(true)}>
                    <Layers className="h-4 w-4" /> Describe a top-down setup
                  </Button>
                </div>
              </div>
            </Panel>
            <Panel>
              <div className="flex h-full flex-col gap-3 p-1">
                <FileCode2 className="h-6 w-6 text-primary" aria-hidden />
                <h2 className="font-display text-lg font-semibold text-on-surface">
                  Import Pine Script
                </h2>
                <p className="text-[13px] text-on-surface-variant">
                  Paste or upload a Pine v5/v6 strategy. It is analysed statically, never run, and
                  you get a line-by-line report of what was converted and what was not.
                </p>
                <Button className="mt-auto" onClick={startPine}>
                  Import Pine Script
                </Button>
              </div>
            </Panel>
            {drafts.data?.length ? (
              <Panel className="lg:col-span-3">
                <div className="flex flex-col gap-2 p-1">
                  <h2 className="font-display text-[15px] font-semibold">Your saved drafts</h2>
                  <ul className="flex flex-col gap-2">
                    {drafts.data.map((d) => (
                      <li key={d.id} className="flex flex-wrap items-center gap-3 text-[13px]">
                        <span className="font-medium">{d.title || "Untitled draft"}</span>
                        <span className="text-on-surface-variant">
                          {d.method} · {d.validationStatus} ·{" "}
                          {new Date(d.updatedAt).toLocaleString()}
                        </span>
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => {
                            setDraftId(d.id);
                            const m = stagedFromSpec(d.spec);
                            if (m) {
                              setStaged(m);
                              setStagedText(d.method === "natural-language");
                              setStage("staged");
                            } else {
                              setOpenSpec(d.spec);
                              setStage("spec");
                            }
                          }}
                        >
                          Resume
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={`Delete draft ${d.title}`}
                          onClick={async () => {
                            await strategyDraftService.remove(d.id);
                            await queryClient.invalidateQueries({ queryKey: ["strategy-drafts"] });
                          }}
                        >
                          <Trash2 className="h-4 w-4" />
                        </Button>
                      </li>
                    ))}
                  </ul>
                </div>
              </Panel>
            ) : null}
          </div>
        ) : null}

        {stage === "staged" ? (
          <div className="flex flex-col gap-4">
            {editTarget ? (
              <p className="text-[13px] text-on-surface-variant" role="status">
                Editing {editTarget.name}. Saving records a new version; backtests already run keep
                the rules they ran on.
              </p>
            ) : null}
            <Panel>
              <StagedWorkflowBuilder
                model={staged}
                onChange={setStaged}
                startWithText={stagedText}
              />
            </Panel>
            <Panel>
              <SpecReviewPanel
                spec={specFromStaged(staged, stagedText ? "natural-language" : "visual")}
                busy={busy}
                error={error}
                onSave={(confirm) =>
                  void saveSpec(
                    specFromStaged(staged, stagedText ? "natural-language" : "visual"),
                    confirm,
                  )
                }
                onSaveDraft={() => void saveDraft()}
              />
            </Panel>
          </div>
        ) : null}

        {stage === "pine" ? (
          <div className="flex flex-col gap-4">
            <Panel>
              <PineImportPanel result={pine} onResult={setPine} />
            </Panel>
            {pine?.spec ? (
              <Panel>
                <SpecReviewPanel
                  spec={pine.spec}
                  busy={busy}
                  error={error}
                  onSave={(confirm) => pine.spec && void saveSpec(pine.spec, confirm)}
                  onSaveDraft={() => void saveDraft()}
                />
              </Panel>
            ) : null}
          </div>
        ) : null}

        {stage === "spec" && openSpec ? (
          <Panel>
            <SpecReviewPanel
              spec={openSpec}
              busy={busy}
              error={error}
              onSave={(confirm) => void saveSpec(openSpec, confirm)}
              onSaveDraft={() => void saveDraft()}
            />
          </Panel>
        ) : null}

        {stage === "guided" ? (
          <Panel>
            <GuidedBuilder
              draft={draft}
              onChange={(next) => setInterview((s) => ({ ...s, draft: next }))}
              step={step}
              onStep={setStep}
              onSwitchToText={switchToText}
              review={review}
            />
          </Panel>
        ) : null}

        {stage === "text" ? (
          <div className="flex flex-col gap-4">
            <Panel>
              <StrategyConversation
                state={interview}
                onState={setInterview}
                onReview={() => setStage("text-review")}
                onSwitchToBlocks={(target) => switchToBlocks(target ?? "basics")}
              />
            </Panel>
            {!draft.authoring.originalText ? (
              fromChart ? (
                <ChartImportPanel onDraft={acceptChartDraft} />
              ) : (
                <Button variant="ghost" className="self-start" onClick={() => setFromChart(true)}>
                  <ImageUp className="h-4 w-4" /> Start from a chart image instead
                </Button>
              )
            ) : null}
          </div>
        ) : null}

        {stage === "text-review" ? (
          <Panel>
            <div className="flex flex-col gap-4">
              <Button variant="ghost" className="self-start" onClick={() => setStage("text")}>
                <ArrowLeft className="h-4 w-4" /> Back to the conversation
              </Button>
              {review}
            </div>
          </Panel>
        ) : null}
      </div>
    </AppShell>
  );
}
