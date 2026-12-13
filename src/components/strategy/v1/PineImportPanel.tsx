import { useId, useState } from "react";
import { FileCode2, ScanSearch } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { convertPine, type ConversionReport, type FindingKind } from "@/lib/strategy/pine/convert";
import { PINE_LIMITS } from "@/lib/strategy/pine/parser";
import type { StrategySpec } from "@/lib/strategy/spec/types";
import type { Timeframe } from "@/lib/types";
import { Field, NativeSelect, TextInput, TIMEFRAME_OPTIONS } from "./fields";

export interface PineResult {
  spec: StrategySpec | null;
  report: ConversionReport;
  sourceBytes: number;
  rightsConfirmedAt: string;
}

const KIND_LABEL: Record<FindingKind, string> = {
  mapped: "Mapped",
  warning: "Warning",
  clarification: "Question",
  manual: "Needs editing",
  unsupported: "Unsupported",
  lookahead: "Lookahead",
  repaint: "Repainting",
  info: "Note",
};

/**
 * Pine Script import. The script is analysed statically in this browser tab: it is parsed,
 * never executed, and not sent to any AI provider. Only its SHA-256 fingerprint and the
 * conversion report are stored when the result is saved. Nothing is analysed until the
 * trader confirms they have the right to upload and process the script.
 */
export function PineImportPanel({
  onResult,
  result,
}: {
  onResult: (r: PineResult | null) => void;
  result: PineResult | null;
}) {
  const id = useId();
  const [source, setSource] = useState("");
  const [rights, setRights] = useState(false);
  const [tf, setTf] = useState<Timeframe | "">("");
  const [instrument, setInstrument] = useState("");
  const [fileError, setFileError] = useState<string | null>(null);
  const bytes = new TextEncoder().encode(source).length;

  async function readFile(file: File) {
    setFileError(null);
    if (!/\.(pine|txt)$/i.test(file.name)) return setFileError("Choose a .pine or .txt file.");
    if (file.size > PINE_LIMITS.maxBytes)
      return setFileError(`The file is larger than ${PINE_LIMITS.maxBytes / 1024} KiB.`);
    // Read as text only. The content is data for the parser; nothing evaluates it.
    setSource(await file.text());
    onResult(null);
  }

  function analyse() {
    if (!tf) return;
    const out = convertPine(source, {
      rightsConfirmed: rights,
      executionTimeframe: tf,
      ...(instrument.trim() ? { instrument: instrument.trim() } : {}),
    });
    onResult({
      spec: out.spec,
      report: out.report,
      sourceBytes: bytes,
      rightsConfirmedAt: new Date().toISOString(),
    });
  }

  const report = result?.report;
  const reviewed = result?.spec?.origins["pine.review"]?.origin === "user";

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 rounded-lg border border-outline-variant p-4">
        <p className="text-[12px] text-on-surface-variant">
          Pine v5 and v6 strategies are analysed statically against a supported subset. The script
          is never run, and it stays in this tab: FortaFlow keeps only its fingerprint and the
          conversion report. Do not paste scripts you do not have the right to use; protected
          TradingView scripts cannot be imported.
        </p>
        <Field label="Paste the script, or choose a file below">
          {(fid) => (
            <Textarea
              id={fid}
              rows={10}
              className="font-mono text-[12px]"
              value={source}
              spellCheck={false}
              onChange={(e) => {
                setSource(e.target.value);
                onResult(null);
              }}
              placeholder={'//@version=5\nstrategy("My strategy")\n…'}
            />
          )}
        </Field>
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex cursor-pointer items-center gap-2 text-[13px] text-primary">
            <FileCode2 className="h-4 w-4" aria-hidden /> Choose .pine or .txt file
            <input
              type="file"
              accept=".pine,.txt,text/plain"
              className="sr-only"
              onChange={(e) => {
                const f = e.target.files?.[0];
                if (f) void readFile(f);
              }}
            />
          </label>
          <span className="text-[12px] text-on-surface-variant">
            {bytes.toLocaleString()} bytes
          </span>
          {fileError ? (
            <span role="alert" className="text-[12px] text-destructive">
              {fileError}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Execution timeframe (the chart the script runs on)">
            {(fid) => (
              <NativeSelect<Timeframe>
                id={fid}
                value={tf}
                placeholder="Choose…"
                options={TIMEFRAME_OPTIONS}
                onChange={setTf}
              />
            )}
          </Field>
          <Field label="Instrument">
            {(fid) => (
              <TextInput
                id={fid}
                value={instrument}
                onChange={setInstrument}
                placeholder="e.g. EURUSD"
              />
            )}
          </Field>
        </div>
        <div className="flex items-start gap-2">
          <Checkbox
            id={`${id}-rights`}
            checked={rights}
            onCheckedChange={(v) => setRights(v === true)}
          />
          <Label htmlFor={`${id}-rights`} className="text-[13px] leading-snug">
            I have the right to upload and process this script.
          </Label>
        </div>
        <Button
          className="self-start"
          disabled={!rights || !source.trim() || !tf}
          onClick={analyse}
        >
          <ScanSearch className="h-4 w-4" /> Analyse script
        </Button>
      </div>

      {report ? (
        <section
          aria-label="Conversion report"
          className="flex flex-col gap-3 rounded-lg border border-outline-variant p-4"
        >
          <div className="flex flex-wrap items-center gap-3">
            <h3 className="font-display text-[15px] font-semibold">Conversion report</h3>
            <span
              data-testid="conversion-status"
              className="rounded-full border border-outline-variant px-2 py-0.5 text-[12px]"
            >
              {report.statusLabel}
            </span>
            <span className="text-[12px] text-on-surface-variant">
              Pine v{report.version ?? "?"} {report.scriptType} · SHA-256{" "}
              {report.fingerprint.slice(0, 12)}…
            </span>
          </div>
          {report.timeframeRequests.length ? (
            <div>
              <h4 className="text-[13px] font-semibold">Timeframe requests</h4>
              <ul className="text-[12px]">
                {report.timeframeRequests.map((r, i) => (
                  <li key={i}>
                    Line {r.lines[0]}: {r.raw} → {r.timeframe ?? "not supported"}, lookahead{" "}
                    {r.lookahead}
                    {r.historyOffset ? `, [${r.historyOffset}]` : ""} —{" "}
                    {r.mapped
                      ? `mapped (${r.mapped.offset} completed bar${r.mapped.offset === 1 ? "" : "s"} back)`
                      : "not mapped"}
                    . {r.note}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {report.orderSemantics.length ? (
            <div>
              <h4 className="text-[13px] font-semibold">Order semantics</h4>
              <ul className="list-disc pl-5 text-[12px]">
                {report.orderSemantics.map((s) => (
                  <li key={s}>{s}</li>
                ))}
              </ul>
            </div>
          ) : null}
          <table className="w-full text-left text-[12px]">
            <thead>
              <tr className="text-on-surface-variant">
                <th className="py-1 pr-2">Lines</th>
                <th className="py-1 pr-2">Kind</th>
                <th className="py-1">Finding</th>
              </tr>
            </thead>
            <tbody>
              {report.findings.map((f, i) => (
                <tr key={i} className="border-t border-outline-variant align-top">
                  <td className="py-1 pr-2 tabular-nums">
                    {f.lines[0]
                      ? f.lines[0] === f.lines[1]
                        ? f.lines[0]
                        : `${f.lines[0]}–${f.lines[1]}`
                      : "—"}
                  </td>
                  <td className="py-1 pr-2">{KIND_LABEL[f.kind]}</td>
                  <td className="py-1">{f.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {result?.spec ? (
            <div className="flex items-start gap-2">
              <Checkbox
                id={`${id}-reviewed`}
                checked={reviewed}
                onCheckedChange={(v) => {
                  if (!result.spec) return;
                  const origins = { ...result.spec.origins };
                  if (v === true)
                    origins["pine.review"] = {
                      origin: "user",
                      detail: "Conversion report reviewed",
                    };
                  else delete origins["pine.review"];
                  onResult({ ...result, spec: { ...result.spec, origins } });
                }}
              />
              <Label htmlFor={`${id}-reviewed`} className="text-[13px] leading-snug">
                I have reviewed this conversion report: the rules below are what FortaFlow will
                test, and anything listed as not converted is not part of it.
              </Label>
            </div>
          ) : null}
        </section>
      ) : null}
    </div>
  );
}
