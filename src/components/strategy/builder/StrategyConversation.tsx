import { useId, useRef, useState } from "react";
import {
  Blocks,
  FileWarning,
  ImageUp,
  Loader2,
  MessageSquareText,
  Paperclip,
  Send,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { aiService } from "@/lib/services";
import { chartVisionService } from "@/lib/services/chartVisionService";
import {
  ATTACHMENT_RULES,
  checkAttachment,
  strategyInterpretService,
} from "@/lib/services/strategyInterpretService";
import { provenanceLabel } from "@/lib/strategy/confirmation";
import {
  fromParsed,
  noteConversation,
  type AttachmentRecord,
  type StrategyDraft,
} from "@/lib/strategy/draft";
import {
  answerInWords,
  applyAnswer,
  modelQuestionsFrom,
  openQuestions,
  sourceConflicts,
  startInterview,
  type Answer,
  type InterviewState,
  type Question,
} from "@/lib/strategy/interview";

/**
 * "Describe your strategy" — the text-first mode (AC-SB-09..18).
 *
 * The trader writes the whole strategy in their own words, optionally with chart images.
 * FortaFlow reads it — with the model interpreter when one is connected, otherwise with
 * the keyword parser, and the screen says which — then asks only about what is actually
 * unresolved for THIS draft. Every answer updates the same draft; nothing is invented to
 * fill a gap; an attachment is never described as read unless it was.
 */
const TOPICS: Question["topic"][] = ["Market", "Entry", "Exit", "Risk"];

/**
 * AC-SB-13: answer any question in your own words. Read deterministically into the same
 * structured answer as the controls above; a refusal says why and keeps the question open.
 */
function FreeTextAnswer({
  question,
  onSend,
}: {
  question: Question;
  onSend: (text: string) => string | null;
}) {
  const id = useId();
  const [text, setText] = useState("");
  const [refused, setRefused] = useState<string | null>(null);
  return (
    <div className="flex flex-col gap-1.5" data-testid="free-text-answer">
      <Label htmlFor={`${id}-words`} className="text-[12px] text-on-surface-variant">
        Or answer in your own words
      </Label>
      <div className="flex flex-col gap-2 sm:flex-row">
        <Textarea
          id={`${id}-words`}
          rows={1}
          maxLength={1000}
          value={text}
          onChange={(e) => setText(e.target.value)}
          aria-describedby={refused ? `${id}-refused` : undefined}
        />
        <Button
          size="sm"
          variant="outline"
          className="self-start"
          disabled={!text.trim()}
          onClick={() => {
            const reason = onSend(text);
            setRefused(reason);
            if (!reason) setText("");
          }}
        >
          <Send className="h-3.5 w-3.5" /> Send
        </Button>
      </div>
      {refused ? (
        <p id={`${id}-refused`} role="alert" className="text-[12.5px] text-destructive">
          {refused}
        </p>
      ) : null}
    </div>
  );
}

function AnswerControls({
  question,
  onAnswer,
  onBuildAsBlock,
}: {
  question: Question;
  onAnswer: (answer: Answer) => void;
  onBuildAsBlock: () => void;
}) {
  const id = useId();
  const [choice, setChoice] = useState("");
  const [choices, setChoices] = useState<string[]>([]);
  const [unit, setUnit] = useState<"atr" | "pips" | "percent" | "r" | "swing">(
    question.kind === "target" ? "r" : "atr",
  );
  const [amount, setAmount] = useState("");
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  const submit = (answer: Answer) => {
    try {
      setError(null);
      onAnswer(answer);
    } catch (e) {
      setError(e instanceof Error ? e.message : "That answer could not be used.");
    }
  };
  const unknown = (
    <Button variant="ghost" size="sm" onClick={() => submit({ type: "unknown" })}>
      I don’t know
    </Button>
  );

  if (
    question.choices &&
    (question.kind === "instrument" ||
      question.kind === "timeframe" ||
      question.kind === "conflict" ||
      question.kind === "source-conflict")
  ) {
    return (
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label={question.prompt}>
          {question.choices.map((c) => (
            <Button
              key={c.value}
              type="button"
              size="sm"
              variant={choice === c.value ? "default" : "outline"}
              role="radio"
              aria-checked={choice === c.value}
              onClick={() => setChoice(c.value)}
            >
              {c.label}
            </Button>
          ))}
        </div>
        <div className="flex gap-2">
          <Button
            size="sm"
            disabled={!choice}
            onClick={() => submit({ type: "choice", value: choice })}
          >
            <Send className="h-3.5 w-3.5" /> Answer
          </Button>
          {unknown}
        </div>
        {error ? (
          <p role="alert" className="text-[12.5px] text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  if (question.kind === "sessions" && question.choices) {
    return (
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap gap-4">
          {question.choices.map((c) => (
            <label key={c.value} className="flex items-center gap-2 text-[13px]">
              <Checkbox
                checked={choices.includes(c.value)}
                onCheckedChange={(on) =>
                  setChoices((cur) => (on ? [...cur, c.value] : cur.filter((v) => v !== c.value)))
                }
              />
              {c.label}
            </label>
          ))}
        </div>
        <div className="flex gap-2">
          <Button
            size="sm"
            disabled={!choices.length}
            onClick={() => submit({ type: "choices", values: choices })}
          >
            <Send className="h-3.5 w-3.5" /> Answer
          </Button>
          {unknown}
        </div>
      </div>
    );
  }

  if (question.kind === "stop" || question.kind === "target") {
    const units =
      question.kind === "stop"
        ? ([
            ["atr", "× ATR(14)"],
            ["pips", "pips"],
            ["percent", "% of price"],
            ["swing", "beyond the swing point"],
          ] as const)
        : ([
            ["r", "× risk (R)"],
            ["pips", "pips"],
            ["percent", "% of price"],
          ] as const);
    return (
      <div className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
          {unit !== "swing" ? (
            <Input
              id={`${id}-amount`}
              aria-label="Distance"
              inputMode="decimal"
              className="w-24"
              value={amount}
              onChange={(e) => setAmount(e.target.value.replace(/[^0-9.]/g, ""))}
            />
          ) : null}
          <select
            aria-label="Unit"
            className="h-9 rounded-md border border-outline-variant bg-transparent px-2 text-[13px]"
            value={unit}
            onChange={(e) => setUnit(e.target.value as typeof unit)}
          >
            {units.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="flex gap-2">
          <Button
            size="sm"
            disabled={unit !== "swing" && !(Number(amount) > 0)}
            onClick={() =>
              submit(
                unit === "swing"
                  ? { type: "swing" }
                  : { type: "number", value: Number(amount), unit },
              )
            }
          >
            <Send className="h-3.5 w-3.5" /> Answer
          </Button>
          {unknown}
        </div>
        {error ? (
          <p role="alert" className="text-[12.5px] text-destructive">
            {error}
          </p>
        ) : null}
      </div>
    );
  }

  if (question.kind === "open") {
    return (
      <div className="flex flex-col gap-2">
        <Label htmlFor={`${id}-text`} className="sr-only">
          Your answer
        </Label>
        <Textarea
          id={`${id}-text`}
          rows={2}
          value={text}
          onChange={(e) => setText(e.target.value)}
          maxLength={1000}
        />
        <div className="flex gap-2">
          <Button
            size="sm"
            disabled={!text.trim()}
            onClick={() => submit({ type: "text", value: text.trim() })}
          >
            <Send className="h-3.5 w-3.5" /> Answer
          </Button>
          {unknown}
        </div>
      </div>
    );
  }

  // define-term and threshold: choose how to treat it. Never auto-converted into a rule.
  return (
    <div className="flex flex-col gap-2">
      {question.readings?.length ? (
        <p className="text-[12.5px] text-on-surface-variant">
          Common definitions: {question.readings.join(" · ")}. Build the one you mean as a block to
          make it testable.
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        {question.buildable === false ? null : (
          <Button size="sm" onClick={onBuildAsBlock}>
            <Blocks className="h-3.5 w-3.5" /> Build it as a rule
          </Button>
        )}
        <Button size="sm" variant="outline" onClick={() => submit({ type: "exclude" })}>
          Not part of what I test
        </Button>
        <Button size="sm" variant="outline" onClick={() => submit({ type: "keep-untested" })}>
          Keep it, untested
        </Button>
        {unknown}
      </div>
    </div>
  );
}

export function StrategyConversation({
  state,
  onState,
  onReview,
  onSwitchToBlocks,
}: {
  state: InterviewState;
  onState: (next: InterviewState) => void;
  onReview: () => void;
  onSwitchToBlocks: (step?: "basics" | "entry") => void;
}) {
  const baseId = useId();
  const fileRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState(state.draft.authoring.originalText);
  const [files, setFiles] = useState<File[]>([]);
  const [rejected, setRejected] = useState<string[]>([]);
  const [reading, setReading] = useState(false);
  const draft = state.draft;
  const started = draft.authoring.originalText !== "";
  const open = openQuestions(state);

  async function addFiles(list: FileList | null) {
    if (!list) return;
    const next: File[] = [];
    const refusals: string[] = [];
    for (const file of Array.from(list)) {
      if (files.length + next.length >= ATTACHMENT_RULES.maxFiles) {
        refusals.push(`${file.name}: at most ${ATTACHMENT_RULES.maxFiles} attachments.`);
        continue;
      }
      const check = await checkAttachment(file);
      if (check.ok) next.push(file);
      else refusals.push(check.reason);
    }
    setFiles((cur) => [...cur, ...next]);
    setRejected((cur) => [...cur, ...refusals]);
    if (fileRef.current) fileRef.current.value = "";
  }

  /** Reads every attachment through chart-vision and records exactly what happened. */
  async function readAttachments(list: File[]): Promise<{
    records: AttachmentRecord[];
    observations: string[];
    charts: { instruments: string[]; timeframe: string | null }[];
  }> {
    const records: AttachmentRecord[] = rejected.map((reason) => ({
      name: reason.split(" ")[0] ?? "file",
      type: "unknown",
      bytes: 0,
      status: "rejected" as const,
      detail: reason,
      observations: [],
      undetermined: [],
    }));
    const observations: string[] = [];
    const charts: { instruments: string[]; timeframe: string | null }[] = [];
    for (const file of list) {
      const base = { name: file.name, type: file.type, bytes: file.size };
      const result = await chartVisionService.readChart({ file });
      if (result.status === "draft") {
        records.push({
          ...base,
          status: "interpreted",
          detail: `Read by the chart model (${result.dropped.length} item(s) it could not map).`,
          observations: result.reading.observed,
          undetermined: result.reading.undetermined,
        });
        observations.push(...result.reading.observed);
        // chart-vision defaults an unreadable timeframe and says so in `undetermined`; a
        // default is not evidence, so it cannot create a conflict with the text.
        const timeframeRead = !result.reading.undetermined.some((u) =>
          /timeframe could not be read/i.test(u),
        );
        charts.push({
          instruments: result.draft.instruments,
          timeframe: timeframeRead ? result.draft.timeframe : null,
        });
      } else if (result.status === "unconfigured") {
        records.push({
          ...base,
          status: "unconfigured",
          detail: `Not read: ${result.reason}.`,
          observations: [],
          undetermined: [],
        });
      } else {
        records.push({
          ...base,
          status: "error",
          detail: `Not read: ${result.message}`,
          observations: [],
          undetermined: [],
        });
      }
    }
    return { records, observations, charts };
  }

  async function read() {
    const description = text.trim();
    if (description.length < 12) return;
    setReading(true);
    try {
      const { records, observations, charts } = await readAttachments(files);
      const interpreted = await strategyInterpretService.interpret({
        description,
        answers: [],
        observations,
      });
      const parsed =
        interpreted.status === "reading"
          ? {
              ...interpreted.draft,
              description,
              // The narrowing fills a missing timeframe with a placeholder; it is an
              // assumption to accept or change, not something the trader said.
              assumptions: interpreted.timeframeStated
                ? []
                : [
                    {
                      field: "timeframe" as const,
                      value: interpreted.draft.timeframe,
                      reason: `Your description does not state a timeframe, so ${interpreted.draft.timeframe} is only a placeholder.`,
                    },
                  ],
            }
          : await aiService.parseStrategy(description);
      const interpreter = interpreted.status === "reading" ? "model" : "keyword-parser";
      const base: StrategyDraft = {
        ...draft,
        authoring: { ...draft.authoring, originalText: description, attachments: records },
      };
      let next = fromParsed(
        parsed,
        base,
        interpreter,
        interpreted.status === "reading" ? interpreted.model : undefined,
      );
      next = {
        ...next,
        authoring: {
          ...next.authoring,
          provenance: interpreter === "model" ? "text-model" : "text-parser",
        },
        notes: [...next.notes, ...charts.flatMap((chart) => sourceConflicts(next, chart))],
      };
      next = noteConversation(next, { role: "trader", kind: "description", text: description });
      for (const record of records) {
        next = noteConversation(next, {
          role: "trader",
          kind: "attachment",
          text: `${record.name} — ${record.detail}`,
        });
      }
      const notice =
        interpreted.status === "reading"
          ? `Read by a model (${interpreted.model}). Every rule below was checked by FortaFlow's validator.`
          : interpreted.status === "unconfigured"
            ? `No model is connected (${interpreted.reason}). FortaFlow's keyword parser read your text instead — it only recognises a fixed set of patterns, so check every rule.`
            : `The model interpreter failed (${interpreted.message}). FortaFlow's keyword parser read your text instead.`;
      next = noteConversation(next, { role: "fortaflow", kind: "note", text: notice });
      onState(
        startInterview(
          next,
          interpreted.status === "reading" ? modelQuestionsFrom(interpreted.questions) : [],
        ),
      );
      setFiles([]);
      setRejected([]);
    } finally {
      setReading(false);
    }
  }

  if (!started) {
    return (
      <section aria-labelledby={`${baseId}-title`} className="flex flex-col gap-4">
        <header>
          <h2 id={`${baseId}-title`} className="font-display text-xl font-semibold text-on-surface">
            Describe your strategy
          </h2>
          <p className="text-[13px] text-on-surface-variant">
            In your own words, in any order. FortaFlow reads it, then asks only about what is
            unclear or missing.
          </p>
        </header>
        <Label htmlFor={`${baseId}-text`} className="sr-only">
          Your strategy
        </Label>
        <Textarea
          id={`${baseId}-text`}
          rows={10}
          maxLength={8000}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="e.g. I trade EUR/USD on the 1-hour chart during London. I go long when RSI(14) crosses above 30 and price is above the previous day high. My stop is 1.5x ATR and I take profit at 2R."
          aria-describedby={`${baseId}-count`}
        />
        <p id={`${baseId}-count`} className="text-right text-[12px] text-on-surface-variant">
          {text.length} / 8000
        </p>
        <div className="flex flex-col gap-2 rounded-lg border border-dashed border-outline-variant p-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="sm" onClick={() => fileRef.current?.click()}>
              <Paperclip className="h-3.5 w-3.5" /> Attach chart images
            </Button>
            <span className="text-[12px] text-on-surface-variant">
              {ATTACHMENT_RULES.accepted.join(", ")} · up to 5 MB each · up to{" "}
              {ATTACHMENT_RULES.maxFiles}. Other file types are not supported yet.
            </span>
            <input
              ref={fileRef}
              type="file"
              multiple
              className="sr-only"
              aria-label="Attach chart images"
              onChange={(e) => void addFiles(e.target.files)}
            />
          </div>
          {files.length ? (
            <ul className="flex flex-col gap-1 text-[12.5px]">
              {files.map((f) => (
                <li key={f.name} className="flex items-center gap-1.5">
                  <ImageUp className="h-3.5 w-3.5" /> {f.name}
                </li>
              ))}
            </ul>
          ) : null}
          {rejected.length ? (
            <ul aria-live="polite" className="flex flex-col gap-1 text-[12.5px] text-destructive">
              {rejected.map((r) => (
                <li key={r} className="flex items-start gap-1.5">
                  <FileWarning className="mt-0.5 h-3.5 w-3.5 shrink-0" /> {r}
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void read()} disabled={reading || text.trim().length < 12}>
            {reading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <MessageSquareText className="h-4 w-4" />
            )}
            {reading ? "Reading your strategy…" : "Read my strategy"}
          </Button>
          <Button variant="ghost" onClick={() => onSwitchToBlocks("basics")}>
            <Blocks className="h-4 w-4" /> Build with blocks instead
          </Button>
        </div>
      </section>
    );
  }

  return (
    <section aria-labelledby={`${baseId}-thread`} className="flex flex-col gap-5">
      <header className="flex flex-col gap-1">
        <h2 id={`${baseId}-thread`} className="font-display text-xl font-semibold text-on-surface">
          Clarifying your strategy
        </h2>
        <p className="text-[12.5px] text-on-surface-variant">{provenanceLabel(draft.authoring)}</p>
      </header>

      <ol className="flex flex-col gap-2" aria-label="Conversation">
        {draft.authoring.conversation.map((entry, i) => (
          <li
            key={`${entry.at}-${i}`}
            className={`max-w-[90%] whitespace-pre-wrap rounded-lg px-3 py-2 text-[13px] ${
              entry.role === "trader"
                ? "self-end bg-surface-container-high text-on-surface"
                : "self-start border border-outline-variant text-on-surface-variant"
            }`}
          >
            <span className="label-caps mb-0.5 block text-on-surface-variant">
              {entry.role === "trader"
                ? "You"
                : entry.source === "model"
                  ? "FortaFlow (model-proposed)"
                  : "FortaFlow"}
            </span>
            {entry.text}
          </li>
        ))}
      </ol>

      <div className="flex flex-col gap-2">
        <Label htmlFor={`${baseId}-name`}>Strategy name</Label>
        <Input
          id={`${baseId}-name`}
          maxLength={120}
          value={draft.name}
          onChange={(e) => onState({ ...state, draft: { ...draft, name: e.target.value } })}
        />
      </div>

      {open.length ? (
        <div className="flex flex-col gap-4" aria-live="polite">
          <p className="text-[13px] text-on-surface">
            {open.length} thing{open.length === 1 ? "" : "s"} to settle before the full review:
          </p>
          {TOPICS.filter((topic) => open.some((q) => q.topic === topic)).map((topic) => (
            <fieldset
              key={topic}
              className="flex flex-col gap-3 rounded-lg border border-outline-variant p-3"
            >
              <legend className="label-caps px-1 text-on-surface-variant">{topic}</legend>
              {open
                .filter((q) => q.topic === topic)
                .map((q) => (
                  <div key={q.key} className="flex flex-col gap-1.5">
                    <p className="text-[13.5px] font-medium text-on-surface">
                      {q.prompt}
                      {q.source === "model" ? (
                        <span className="ml-1.5 text-[11px] font-normal text-on-surface-variant">
                          (model-proposed)
                        </span>
                      ) : null}
                    </p>
                    <p className="text-[12px] text-on-surface-variant">Why: {q.why}</p>
                    <AnswerControls
                      question={q}
                      onAnswer={(answer) => onState(applyAnswer(state, q, answer))}
                      onBuildAsBlock={() => onSwitchToBlocks("entry")}
                    />
                    {q.kind === "open" ? null : (
                      <FreeTextAnswer
                        question={q}
                        onSend={(text) => {
                          const result = answerInWords(state, q, text);
                          onState(result.state);
                          return result.refused;
                        }}
                      />
                    )}
                  </div>
                ))}
            </fieldset>
          ))}
        </div>
      ) : (
        <p
          className="rounded-lg border border-outline-variant p-3 text-[13px] text-on-surface"
          aria-live="polite"
        >
          Nothing more to ask. Review the complete strategy — finishing the questions does not
          confirm anything.
        </p>
      )}

      <div className="flex flex-wrap gap-2">
        <Button onClick={onReview}>Review the full strategy</Button>
        <Button variant="outline" onClick={() => onSwitchToBlocks("entry")}>
          <Blocks className="h-4 w-4" /> Edit the rules as blocks
        </Button>
      </div>
    </section>
  );
}
