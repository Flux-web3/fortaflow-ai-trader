/**
 * Import a chart image and read a strategy draft out of it.
 *
 * WHY THIS IS A LEAF
 * The panel takes an image, sends it, shows what came back, and hands the draft up
 * through `onDraft`. It writes to no strategy state and navigates nowhere, so the route
 * that hosts it decides what "use this draft" means — prefill the builder, replace an
 * existing parse, or something else later. Props in, callback out.
 *
 * WHY THE UNCERTAINTY IS AS PROMINENT AS THE ANSWER
 * A model reading a screenshot will produce a rule for something it half-saw, and a
 * chart is exactly the input where that is hardest to catch: the draft reads plausibly
 * because the model wrote it to read plausibly. So `reading.observed`, `reading
 * .undetermined` and `dropped` are rendered at the same level as the draft, above the
 * button that accepts it, rather than folded into a disclosure. Everything the trader
 * needs in order to disbelieve this is on screen before they can act on it. Hiding it
 * one click away would make the panel look more confident and make the product worse.
 */

import { useEffect, useRef, useState } from "react";
import { CircleAlert, ImageUp, Loader2, ScanSearch, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { StatusPill } from "@/components/ui/status-pill";
import {
  chartImageAccept,
  chartVisionService,
  MAX_NOTE_LENGTH,
  type ChartVisionResult,
} from "@/lib/services/chartVisionService";
import type { ParsedStrategyDraft } from "@/lib/services";

export interface ChartImportPanelProps {
  /**
   * Handed the draft when the trader accepts it. The panel keeps the result on screen
   * afterwards rather than clearing itself, because the reading beside the draft is
   * still the only record of how much of it was actually seen.
   */
  onDraft: (draft: ParsedStrategyDraft) => void;
  className?: string;
}

export function ChartImportPanel({ onDraft, className }: ChartImportPanelProps) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState("");
  const [note, setNote] = useState("");
  const [reading, setReading] = useState(false);
  const [result, setResult] = useState<ChartVisionResult | null>(null);

  /*
    The object URL is created and revoked in an effect keyed on the file, so replacing
    the image and unmounting the panel are the same cleanup path. A leaked blob URL pins
    the entire decoded image for the lifetime of the document, and these are up to 5 MB
    each — a trader trying three screenshots would hold all three.
  */
  useEffect(() => {
    if (!file) {
      setPreviewUrl("");
      return;
    }
    const url = URL.createObjectURL(file);
    setPreviewUrl(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  function choose(next: File | undefined) {
    if (!next) return;
    setFile(next);
    // The previous reading described the previous image. Keeping it on screen beside a
    // new chart is the one way this panel could actively mislead someone.
    setResult(null);
  }

  async function send() {
    if (!file || reading) return;
    setReading(true);
    try {
      const outcome = await chartVisionService.readChart({ file, ...(note ? { note } : {}) });
      setResult(outcome);
      // Transient failures get a toast as well as the inline state, because the panel
      // may well be scrolled out of view on a long strategy page by the time the model
      // answers — the wait is measured in seconds, not milliseconds.
      if (outcome.status === "error" && outcome.retryable) toast.error(outcome.message);
    } catch (error) {
      // readChart returns its expected failures rather than throwing, so anything here
      // is genuinely unexpected and is worth saying so plainly instead of dressing up.
      const message =
        error instanceof Error && error.message ? error.message : "The chart could not be read.";
      setResult({ status: "error", message, retryable: true });
      toast.error(message);
    } finally {
      setReading(false);
    }
  }

  return (
    // Spread rather than passed directly: `exactOptionalPropertyTypes` means an absent
    // optional prop and one explicitly set to `undefined` are different types, and Panel
    // declares `className?: string` without `| undefined`.
    <Panel {...(className ? { className } : {})}>
      <PanelHeader
        title="Import a chart"
        subtitle="Read a strategy out of a screenshot — marked levels, drawn structure, an annotated setup"
        {...(file
          ? {
              action: (
                <Button variant="outline" size="sm" onClick={() => fileInput.current?.click()}>
                  Choose another image
                </Button>
              ),
            }
          : {})}
      />

      <input
        ref={fileInput}
        type="file"
        accept={chartImageAccept}
        className="hidden"
        onChange={(event) => {
          choose(event.target.files?.[0]);
          // Cleared so choosing the same file twice fires change again, which is what a
          // trader does after re-cropping the screenshot and saving over it.
          event.target.value = "";
        }}
      />

      {!file ? (
        <button
          type="button"
          onClick={() => fileInput.current?.click()}
          onDragOver={(event) => event.preventDefault()}
          onDrop={(event) => {
            event.preventDefault();
            choose(event.dataTransfer.files[0]);
          }}
          className="mt-5 flex w-full cursor-pointer flex-col items-center gap-3 rounded-lg border border-dashed border-outline-variant px-6 py-10 text-center transition-colors hover:border-primary hover:bg-surface-container-high"
        >
          <ImageUp className="h-6 w-6 text-on-surface-variant" />
          <span className="text-sm font-medium text-on-surface">
            Drop a chart image here, or click to choose one
          </span>
          <span className="max-w-md text-[13px] text-on-surface-variant">
            PNG, JPEG, WebP or GIF, up to 5 MB. Nothing is saved to your strategies until you accept
            the draft it produces.
          </span>
        </button>
      ) : (
        <figure className="mt-5">
          {/*
            The preview is not decoration. It is the only chance to notice that the wrong
            screenshot was picked, or that the crop cut off the axis the rules depend on,
            before spending a model call and one of six requests in the five-minute window.
          */}
          <img
            src={previewUrl}
            alt={`Chart to be read: ${file.name}`}
            className="max-h-80 w-full rounded-lg border border-outline-variant bg-surface-container-low object-contain"
          />
          <figcaption className="mt-2 type-meta text-on-surface-variant">
            <span className="text-on-surface">{file.name}</span> — {(file.size / 1024).toFixed(0)}{" "}
            KB
          </figcaption>
        </figure>
      )}

      <div className="mt-5">
        <div className="flex items-baseline justify-between gap-3">
          <Label htmlFor="chart-note">What the image cannot say</Label>
          <span className="data-mono type-meta text-on-surface-variant">
            {note.length}/{MAX_NOTE_LENGTH}
          </span>
        </div>
        <Textarea
          id="chart-note"
          value={note}
          // Capped here as well as server-side so the counter can never show a number
          // the request would be truncated at anyway.
          onChange={(event) => setNote(event.target.value.slice(0, MAX_NOTE_LENGTH))}
          maxLength={MAX_NOTE_LENGTH}
          rows={3}
          placeholder="Which timeframe and instrument this is, and anything the drawing does not spell out — e.g. 4H EURUSD, the box is the London range."
          className="mt-2"
        />
        <p className="mt-2 type-meta text-on-surface-variant">
          A screenshot rarely carries its own timeframe or instrument legibly, and the model is told
          not to guess one. Saying it here is the difference between a rule and a blank.
        </p>
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-3">
        <Button onClick={() => void send()} disabled={!file || reading}>
          {reading ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <ScanSearch className="h-4 w-4" />
          )}
          {reading ? "Reading the chart…" : "Read this chart"}
        </Button>
        {reading ? (
          <span className="type-meta text-on-surface-variant">
            This takes a few seconds — the image is being looked at, not pattern-matched.
          </span>
        ) : null}
      </div>

      {result ? (
        <ChartVisionOutcome result={result} onDraft={onDraft} onRetry={() => void send()} />
      ) : null}
    </Panel>
  );
}

/* ------------------------------------------------------------------ */

function ChartVisionOutcome({
  result,
  onDraft,
  onRetry,
}: {
  result: ChartVisionResult;
  onDraft: (draft: ParsedStrategyDraft) => void;
  onRetry: () => void;
}) {
  if (result.status === "unconfigured") {
    /*
      Deliberately calm and deliberately not an error. No key is configured on this
      deployment, which is an operator's business and nothing the trader did or can fix
      — so it is stated as a fact and the text path is pointed at, not apologised for.
    */
    return (
      <div className="mt-5 rounded-lg border border-outline-variant bg-surface-container-low px-4 py-3">
        <p className="text-[13px] text-on-surface">
          Chart reading is not switched on for this deployment — {result.reason}.
        </p>
        <p className="mt-1 type-meta text-on-surface-variant">
          You can still describe the strategy in words and build it from there. Nothing about the
          image was wrong.
        </p>
      </div>
    );
  }

  if (result.status === "error") {
    return (
      <div className="mt-5 flex items-start gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3">
        <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
        <div className="min-w-0">
          <p className="text-[13px] text-on-surface">{result.message}</p>
          {/*
            Only offered when the server says the same request is worth repeating. A retry
            button on a permanent failure spends one of six requests per five minutes to
            arrive at the identical sentence.
          */}
          {result.retryable ? (
            <Button variant="outline" size="sm" className="mt-3" onClick={onRetry}>
              Try reading it again
            </Button>
          ) : null}
        </div>
      </div>
    );
  }

  const { draft, reading, dropped, usable } = result;

  return (
    <div className="mt-5 flex flex-col gap-4">
      {/* ------------------------- what was read ------------------------- */}
      <section className="rounded-lg border border-outline-variant bg-surface-container-low p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="type-section-title text-on-surface">What the model says it read</h4>
          <StatusPill
            // Confidence is the model's own claim about itself, so it is toned by how
            // much scrutiny it deserves rather than presented as a measurement.
            status={
              reading.confidence >= 0.66
                ? "complete"
                : reading.confidence >= 0.33
                  ? "warning"
                  : "failed"
            }
            label={`${Math.round(reading.confidence * 100)}% confidence`}
            dot={false}
          />
        </div>

        <div className="mt-3 grid gap-4 md:grid-cols-2">
          <div className="min-w-0">
            <span className="label-caps text-on-surface-variant">Observed</span>
            {reading.observed.length ? (
              <ul className="mt-2 flex flex-col gap-1.5">
                {reading.observed.map((item) => (
                  <li key={item} className="text-[13px] text-on-surface">
                    {item}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-[13px] text-on-surface-variant">
                Nothing was reported as clearly visible.
              </p>
            )}
          </div>

          <div className="min-w-0">
            {/*
              Undetermined is the load-bearing column. These are the things a strategy
              needs that the picture did not settle, and every one of them is a place the
              draft below is either silent or guessing.
            */}
            <span className="label-caps text-warning">Could not be determined</span>
            {reading.undetermined.length ? (
              <ul className="mt-2 flex flex-col gap-1.5">
                {reading.undetermined.map((item) => (
                  <li key={item} className="text-[13px] text-on-surface">
                    {item}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mt-2 text-[13px] text-on-surface-variant">
                Nothing was flagged as unclear — which is a claim, not a guarantee. Check the rules
                below against the chart anyway.
              </p>
            )}
          </div>
        </div>
      </section>

      {/* --------------------------- discarded --------------------------- */}
      {dropped.length ? (
        <section className="rounded-lg border border-outline-variant bg-surface-container-low p-4">
          <h4 className="type-section-title text-on-surface">Left out of the draft</h4>
          <p className="mt-1 type-meta text-on-surface-variant">
            Read from the chart but discarded on the way to a testable rule. Each of these is
            something you may need to add by hand.
          </p>
          <ul className="mt-3 flex flex-col gap-1.5">
            {dropped.map((item) => (
              <li key={item} className="text-[13px] text-on-surface-variant">
                {item}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* ----------------------------- draft ----------------------------- */}
      <section className="rounded-lg border border-outline-variant bg-surface-container-high p-4">
        <h4 className="type-section-title text-on-surface">{draft.name || "Untitled strategy"}</h4>
        {draft.description ? (
          <p className="mt-1 text-[13px] text-on-surface-variant">{draft.description}</p>
        ) : null}

        <dl className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
          <Fact label="Market" value={draft.market || "—"} />
          <Fact label="Timeframe" value={draft.timeframe} />
          <Fact label="Instruments" value={draft.instruments.join(", ") || "—"} />
        </dl>

        <ConditionList title="Entry" conditions={draft.entryConditions} />
        <ConditionList title="Exit" conditions={draft.exitConditions} />

        {draft.riskNotes.length ? (
          <div className="mt-4">
            <span className="label-caps text-on-surface-variant">Risk notes</span>
            <ul className="mt-2 flex flex-col gap-1.5">
              {draft.riskNotes.map((item) => (
                <li key={item} className="text-[13px] text-on-surface">
                  {item}
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {/*
          `usable` is false when no entry rule survived narrowing. The draft is still
          offered, and the button says what it is handing over: the trader's typing time
          is worth more than our tidiness, and the market, instruments and exits they can
          keep are the bulk of the retyping. This mirrors how the text builder treats a
          parse that is not backtestable — the save stays available and stops pretending.
        */}
        {!usable ? (
          <div className="mt-4 flex items-start gap-3 rounded-md border border-warning/40 bg-warning/10 px-4 py-3">
            <CircleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
            <p className="text-[13px] text-on-surface">
              No entry rule survived from this chart, so the draft cannot be backtested as it
              stands. You can still take it and add the entry yourself — everything else above is
              filled in.
            </p>
          </div>
        ) : null}

        <Button
          className="mt-4"
          variant={usable ? "default" : "outline"}
          onClick={() => onDraft(draft)}
        >
          {usable ? "Use this draft" : "Use this draft — you will need to add the entry rule"}
        </Button>
      </section>
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="label-caps text-on-surface-variant">{label}</dt>
      <dd className="truncate type-value text-on-surface">{value}</dd>
    </div>
  );
}

function ConditionList({
  title,
  conditions,
}: {
  title: string;
  conditions: ParsedStrategyDraft["entryConditions"];
}) {
  return (
    <div className="mt-4">
      <span className="label-caps text-on-surface-variant">{title}</span>
      {conditions.length ? (
        <ul className="mt-2 flex flex-col gap-1.5">
          {conditions.map((condition, index) => (
            <li key={condition.id} className="data-mono text-[13px] text-on-surface">
              {/* Row 0 opens the group by definition, so its join is shown rather than
                  whatever the server happened to assign it. */}
              <span className="text-on-surface-variant">{index === 0 ? "IF" : condition.join}</span>{" "}
              {condition.subject} {condition.operator} {condition.value}
              {condition.note ? (
                <span className="text-on-surface-variant"> — {condition.note}</span>
              ) : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-2 text-[13px] text-on-surface-variant">None read from this chart.</p>
      )}
    </div>
  );
}
