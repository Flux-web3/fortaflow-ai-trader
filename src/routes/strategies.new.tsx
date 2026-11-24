import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Blocks, ImageUp, MessageSquareText, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { Panel } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { ChartImportPanel } from "@/components/strategy/ChartImportPanel";
import { GuidedBuilder, type GuidedStep } from "@/components/strategy/builder/GuidedBuilder";
import { StrategyConversation } from "@/components/strategy/builder/StrategyConversation";
import { StrategyReview } from "@/components/strategy/builder/StrategyReview";
import { strategyService, type ParsedStrategyDraft } from "@/lib/services";
import { invalidateAfterStrategyChange } from "@/lib/queryInvalidation";
import {
  provenanceChangeSummary,
  provenanceLabel,
  type Disposition,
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
type Stage = "choose" | "guided" | "text" | "text-review";

interface Saved {
  version: 1;
  stage: Stage;
  step: GuidedStep;
  interview: InterviewState;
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
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ version: 1, stage, step, interview } satisfies Saved),
    );
  }, [dirty, stage, step, interview]);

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
          <div className="grid gap-4 md:grid-cols-2">
            <Panel>
              <div className="flex h-full flex-col gap-3 p-1">
                <Blocks className="h-6 w-6 text-primary" aria-hidden />
                <h2 className="font-display text-lg font-semibold text-on-surface">
                  Build with blocks
                </h2>
                <p className="text-[13px] text-on-surface-variant">
                  Step by step: instrument and timeframe, sessions, entry and exit rules from the
                  engine’s own indicator catalogue, stop, target and risk. No writing needed.
                </p>
                <Button className="mt-auto" onClick={() => start("guided")}>
                  Build with blocks
                </Button>
              </div>
            </Panel>
            <Panel>
              <div className="flex h-full flex-col gap-3 p-1">
                <MessageSquareText className="h-6 w-6 text-primary" aria-hidden />
                <h2 className="font-display text-lg font-semibold text-on-surface">
                  Describe your strategy
                </h2>
                <p className="text-[13px] text-on-surface-variant">
                  Explain it in your own words, add chart images if they help, and answer the
                  questions FortaFlow asks about anything unclear or missing.
                </p>
                <Button className="mt-auto" onClick={() => start("text")}>
                  Describe your strategy
                </Button>
              </div>
            </Panel>
          </div>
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
