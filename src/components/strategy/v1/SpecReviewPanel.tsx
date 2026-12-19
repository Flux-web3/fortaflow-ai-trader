import { useId, useMemo, useState } from "react";
import { AlertTriangle, CheckCircle2, HelpCircle, Info, Loader2, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { compileSpec } from "@/lib/strategy/spec/compile";
import { describeSpec } from "@/lib/strategy/spec/describe";
import {
  validateSpec,
  VALIDATION_STATUS_LABEL,
  type Diagnostic,
} from "@/lib/strategy/spec/validate";
import type { StrategySpec } from "@/lib/strategy/spec/types";

const QUESTION_CODES = new Set(["UNRESOLVED", "ASSUMPTION"]);
const isQuestion = (d: Diagnostic) => QUESTION_CODES.has(d.code) || d.code.startsWith("WORKFLOW_");

/**
 * Review of a canonical spec before it is saved as a version. The description is generated
 * from the spec (never from what the trader typed), so it states exactly what will run.
 * Questions, errors and warnings are listed with their stage; confirming requires a
 * validated spec AND the explicit attestation. "Save as unconfirmed" needs only a spec the
 * engine can compile; it cannot be backtested until confirmed.
 */
export function SpecReviewPanel({
  spec,
  busy,
  error,
  onSave,
  onSaveDraft,
  confirmLabel = "Save and confirm this version",
  allowUnconfirmed = true,
}: {
  spec: StrategySpec;
  busy: boolean;
  error: string | null;
  onSave: (confirm: boolean) => void;
  onSaveDraft?: () => void;
  confirmLabel?: string;
  /** False when confirming a version that is already saved. */
  allowUnconfirmed?: boolean;
}) {
  const id = useId();
  const [attested, setAttested] = useState(false);
  const validation = useMemo(() => validateSpec(spec), [spec]);
  const compiled = useMemo(() => compileSpec(spec), [spec]);
  const lines = useMemo(() => describeSpec(spec), [spec]);
  const errors = validation.diagnostics.filter((d) => d.severity === "error");
  const questions = errors.filter(isQuestion);
  const blocking = errors.filter((d) => !isQuestion(d));
  const warnings = validation.diagnostics.filter((d) => d.severity === "warning");
  const infos = validation.diagnostics.filter((d) => d.severity === "info");
  const canConfirm = validation.valid && errors.length === 0 && compiled.ok;

  return (
    <section aria-labelledby={`${id}-h`} className="flex flex-col gap-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id={`${id}-h`} className="type-section-title text-on-surface">
          Review the exact definition
        </h2>
        <span
          data-testid="validation-status"
          className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 type-meta font-medium ${canConfirm ? "border-success/50 text-success" : "border-warning/50 text-warning"}`}
        >
          <span
            aria-hidden="true"
            className={`h-1.5 w-1.5 rounded-full ${canConfirm ? "bg-success" : "bg-warning"}`}
          />
          {VALIDATION_STATUS_LABEL[validation.status]}
        </span>
      </div>
      {/* Generated from the spec, never from what was typed: this is what will run. */}
      <ol
        className="flex flex-col divide-y divide-outline-variant/70 rounded-lg border border-outline-variant bg-surface-container-lowest"
        aria-label="Definition in words"
      >
        {lines.map((l, i) => (
          <li key={i} className="flex gap-3 px-3 py-2.5 type-value text-on-surface">
            <span
              className="data-mono shrink-0 type-meta text-on-surface-variant"
              aria-hidden="true"
            >
              {String(i + 1).padStart(2, "0")}
            </span>
            <span className="min-w-0">{l}</span>
          </li>
        ))}
      </ol>

      {questions.length ? (
        <div className="flex flex-col gap-2" role="region" aria-label="Questions to answer">
          <h3 className="flex items-center gap-2 text-[13px] font-semibold text-on-surface">
            <HelpCircle className="h-4 w-4 text-warning" aria-hidden /> {questions.length} question
            {questions.length === 1 ? "" : "s"} to answer before this can be confirmed
          </h3>
          <ul className="flex flex-col gap-1 text-[13px]">
            {questions.map((d, i) => (
              <li
                key={`${d.path}-${i}`}
                className="border-l-2 border-warning bg-surface-container py-2 pl-3 pr-2"
              >
                {d.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {blocking.length ? (
        <div className="flex flex-col gap-2" role="region" aria-label="Problems">
          <h3 className="flex items-center gap-2 text-[13px] font-semibold text-on-surface">
            <AlertTriangle className="h-4 w-4 text-destructive" aria-hidden /> Not runnable as
            defined
          </h3>
          <ul className="flex flex-col gap-1 text-[13px]">
            {blocking.map((d, i) => (
              <li
                key={`${d.code}-${i}`}
                className="border-l-2 border-destructive bg-surface-container py-2 pl-3 pr-2"
              >
                <span className="label-caps mr-2 text-on-surface-variant">{d.stage}</span>
                {d.message}
                {d.lines ? (
                  <span className="ml-2 text-on-surface-variant">
                    (lines {d.lines[0]}–{d.lines[1]})
                  </span>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {warnings.length || infos.length ? (
        <ul className="flex flex-col gap-1 text-[12px] text-on-surface-variant" aria-label="Notes">
          {[...warnings, ...infos].map((d, i) => (
            <li key={`${d.code}-${i}`} className="flex gap-2">
              <Info className="mt-0.5 h-3 w-3 shrink-0" aria-hidden /> {d.message}
            </li>
          ))}
        </ul>
      ) : null}

      <div className="flex items-start gap-2.5 border-t border-outline-variant pt-4">
        <Checkbox
          id={`${id}-attest`}
          checked={attested}
          disabled={!canConfirm}
          onCheckedChange={(v) => setAttested(v === true)}
        />
        <Label htmlFor={`${id}-attest`} className="text-[13px] leading-snug">
          I have reviewed this exact definition. It is the strategy I want to test, and nothing in
          it was assumed for me.
        </Label>
      </div>
      {error ? (
        <p role="alert" className="text-[13px] text-destructive">
          {error}
        </p>
      ) : null}
      <div className="flex flex-col gap-2">
        <Button
          className="w-full"
          disabled={!canConfirm || !attested || busy}
          onClick={() => onSave(true)}
        >
          {busy ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <ShieldCheck className="h-4 w-4" />
          )}{" "}
          {confirmLabel}
        </Button>
        {allowUnconfirmed ? (
          <Button
            variant="outline"
            className="w-full"
            disabled={!compiled.ok || !spec.name.trim() || busy}
            onClick={() => onSave(false)}
          >
            <CheckCircle2 className="h-4 w-4" /> Save as unconfirmed strategy
          </Button>
        ) : null}
        {onSaveDraft ? (
          <Button variant="ghost" className="w-full" disabled={busy} onClick={onSaveDraft}>
            Save draft
          </Button>
        ) : null}
      </div>
      {!compiled.ok ? (
        <p className="text-[12px] text-on-surface-variant">
          It can be kept as a draft now and saved as a strategy once every question is answered and
          nothing blocks it.
        </p>
      ) : null}
    </section>
  );
}
