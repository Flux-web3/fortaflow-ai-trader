import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { CheckCircle2, CircleDashed, FileText, FileUp, Upload } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { Callout, Frame, PageHeader, StatStrip } from "@/components/ui/report";
import { Field, FormSection } from "@/components/ui/form-section";
import {
  importStepStatus,
  missingImportFields,
  type ImportStep,
} from "@/components/journal/importProgress";
import { count } from "@/lib/format";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Checkbox } from "@/components/ui/checkbox";
import {
  DELIMITER_LABELS,
  IMPORT_FIELDS,
  buildImportPreview,
  detectMapping,
  importedReview,
  mappingIsComplete,
  readCsv,
  type ColumnMapping,
  type CsvTable,
  type DateOrderChoice,
  type ImportPreview,
} from "@/lib/import";
import { journalService, strategyService } from "@/lib/services";
import { invalidateAfterJournalChange } from "@/lib/queryInvalidation";
import { toast } from "sonner";

export const Route = createFileRoute("/journal/import")({
  head: () => ({
    meta: [
      { title: "Import trades — FortaFlow" },
      {
        name: "description",
        content:
          "Upload a MetaTrader, cTrader or broker CSV export to bring your trade history into the journal, with every unreadable row reported rather than silently zeroed.",
      },
      { property: "og:title", content: "Import trades — FortaFlow" },
      {
        property: "og:description",
        content: "Bring an existing trade history into your journal from a broker CSV export.",
      },
    ],
  }),
  component: ImportTrades,
});

/** The sentinel for "no column chosen". Radix Select cannot hold an empty value. */
const UNMAPPED = "none";

const num = (value: number, digits = 2) =>
  value.toLocaleString(undefined, { minimumFractionDigits: digits, maximumFractionDigits: digits });

/**
 * Reads the upload as text, honouring UTF-16.
 *
 * `file.text()` alone would be enough if brokers wrote UTF-8, and most do. MetaTrader
 * on a non-Latin Windows locale does not: it writes UTF-16LE, where every ASCII
 * character is followed by a NUL byte. Decoded as UTF-8 the header "Ticket" arrives
 * as "T\0i\0c\0k\0e\0t\0", which matches no broker profile and no generic header, so
 * a perfectly valid export fails at column detection with nothing on screen to
 * explain it.
 */
async function readUploadedText(file: File): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const first = bytes[0];
  const second = bytes[1];

  if (first === 0xff && second === 0xfe) return new TextDecoder("utf-16le").decode(bytes);
  if (first === 0xfe && second === 0xff) return new TextDecoder("utf-16be").decode(bytes);

  // No BOM, so fall back to the shape of the bytes: interleaved NULs in the first
  // stretch of the file mean two-byte characters whichever way round they are.
  const head = bytes.subarray(0, 128);
  const nuls = head.reduce((count, byte) => (byte === 0 ? count + 1 : count), 0);
  if (nuls > head.length / 4) {
    const oddNuls = head.reduce(
      (count, byte, index) => (byte === 0 && index % 2 === 1 ? count + 1 : count),
      0,
    );
    return new TextDecoder(oddNuls > nuls / 2 ? "utf-16le" : "utf-16be").decode(bytes);
  }

  return new TextDecoder("utf-8").decode(bytes);
}

function ImportTrades() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const { data: strategies } = useQuery({
    queryKey: ["strategies"],
    queryFn: () => strategyService.list(),
  });

  /**
   * The existing journal, read for duplicate detection.
   *
   * Loaded up front rather than at confirm time because the answer changes what the
   * trader is looking at: an export re-downloaded a week later overlaps the last one
   * almost entirely, and the preview has to say so before they press the button, not
   * after.
   */
  const { data: existing } = useQuery({
    queryKey: ["journal"],
    queryFn: () => journalService.list(),
  });

  const fileInput = useRef<HTMLInputElement>(null);

  const [fileName, setFileName] = useState("");
  const [table, setTable] = useState<CsvTable | undefined>();
  const [readError, setReadError] = useState("");
  const [mapping, setMapping] = useState<ColumnMapping>({});
  const [brokerName, setBrokerName] = useState("");
  const [dateOrder, setDateOrder] = useState<DateOrderChoice>("auto");
  const [strategyId, setStrategyId] = useState(UNMAPPED);
  const [includeDuplicates, setIncludeDuplicates] = useState(false);
  const [importing, setImporting] = useState(false);

  const strategy = strategies?.find((s) => s.id === strategyId);

  async function onFile(file: File | undefined) {
    if (!file) return;
    setFileName(file.name);
    setTable(undefined);
    setReadError("");
    setIncludeDuplicates(false);

    const result = readCsv(await readUploadedText(file));
    if (!result.ok) {
      setReadError(result.error);
      return;
    }

    const detected = detectMapping(result.table.columns);
    setTable(result.table);
    setMapping(detected.mapping);
    setBrokerName(detected.profile?.name ?? "");
  }

  const preview: ImportPreview | undefined = useMemo(() => {
    if (!table || !mappingIsComplete(mapping)) return undefined;
    return buildImportPreview({
      table,
      mapping,
      fileName,
      ...(brokerName === "" ? {} : { brokerName }),
      ...(strategy ? { strategyId: strategy.id, strategyName: strategy.name } : {}),
      dateOrder,
      ...(existing ? { existing } : {}),
    });
  }, [table, mapping, fileName, brokerName, strategy, dateOrder, existing]);

  const duplicates = preview?.drafts.filter((draft) => draft.duplicateOf !== undefined) ?? [];
  const toImport = (preview?.drafts ?? []).filter(
    (draft) => includeDuplicates || draft.duplicateOf === undefined,
  );
  const problems = preview?.skipped.filter((row) => !row.benign) ?? [];
  const benign = (preview?.skipped.length ?? 0) - problems.length;

  async function confirm() {
    if (!toImport.length) return;
    setImporting(true);
    try {
      await journalService.createMany(
        toImport.map((draft) => ({ ...draft.entry, aiReview: importedReview(draft) })),
      );
      toast.success(
        `Imported ${toImport.length} ${toImport.length === 1 ? "trade" : "trades"} from ${fileName}`,
      );
      // An import is the largest journal write there is - hundreds of rows at once -
      // so it is the one place where a stale dashboard is most visible.
      await invalidateAfterJournalChange(queryClient);
      navigate({ to: "/journal" });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not import those trades");
    } finally {
      setImporting(false);
    }
  }

  const mappingComplete = mappingIsComplete(mapping);
  const missing = missingImportFields(mapping);
  const stepState = { hasTable: table !== undefined, mappingComplete };
  const requiredSpecs = IMPORT_FIELDS.filter((spec) => spec.need !== "optional");
  const optionalSpecs = IMPORT_FIELDS.filter((spec) => spec.need === "optional");
  const importLabel = importing
    ? "Importing…"
    : `Import ${toImport.length} ${toImport.length === 1 ? "trade" : "trades"}`;

  const mappingSelect = (spec: (typeof IMPORT_FIELDS)[number]) => {
    const mapped = mapping[spec.field] !== undefined;
    return (
      <Field
        key={spec.field}
        htmlFor={spec.field}
        label={
          <span className="flex items-center gap-1.5">
            {spec.need === "optional" ? null : mapped ? (
              <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-success" aria-hidden="true" />
            ) : (
              <CircleDashed
                className="h-3.5 w-3.5 shrink-0 text-on-surface-variant"
                aria-hidden="true"
              />
            )}
            {spec.label}
            {spec.need === "required" ? (
              <span className="text-destructive" aria-label="required">
                *
              </span>
            ) : spec.need === "either-time" ? (
              <span className="font-normal text-on-surface-variant">(one of two)</span>
            ) : null}
          </span>
        }
        hint={spec.hint}
      >
        <Select
          value={mapped ? String(mapping[spec.field]) : UNMAPPED}
          onValueChange={(value) =>
            setMapping((prev) => {
              const next: ColumnMapping = { ...prev };
              if (value === UNMAPPED) delete next[spec.field];
              else next[spec.field] = Number(value);
              return next;
            })
          }
        >
          <SelectTrigger id={spec.field}>
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={UNMAPPED}>Not mapped</SelectItem>
            {(table?.columns ?? []).map((column) => (
              <SelectItem key={column.index} value={String(column.index)}>
                {column.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
    );
  };

  return (
    <AppShell title="Import Trades">
      <div className="flex flex-col gap-8">
        <PageHeader
          back={{ to: "/journal", label: "Back to journal" }}
          eyebrow="Journal"
          title="Import trades"
          meta="Upload a broker export, check the preview, then confirm. Nothing is saved until you do."
        />

        <ImportStepper state={stepState} />

        <input
          ref={fileInput}
          type="file"
          accept=".csv,.tsv,.txt,text/csv,text/plain"
          className="hidden"
          onChange={(event) => {
            void onFile(event.target.files?.[0]);
            // Cleared so choosing the same file twice fires change again, which is
            // what a trader does after fixing the export and re-saving it.
            event.target.value = "";
          }}
        />

        {/* ------------------------------ step 1 ------------------------------ */}
        <FormSection
          id="upload"
          step={1}
          title="Upload your export"
          description="MetaTrader 4 or 5, cTrader, or any broker CSV with one row per closed trade."
          {...(table
            ? {
                aside: (
                  <Button variant="outline" size="sm" onClick={() => fileInput.current?.click()}>
                    Choose another file
                  </Button>
                ),
              }
            : {})}
        >
          <div className="flex flex-col gap-4">
            {!table ? (
              <button
                type="button"
                onClick={() => fileInput.current?.click()}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => {
                  event.preventDefault();
                  void onFile(event.dataTransfer.files[0]);
                }}
                className="flex w-full cursor-pointer flex-col items-center gap-3 rounded-lg border border-dashed border-outline-variant bg-surface px-6 py-12 text-center transition-colors hover:border-primary hover:bg-surface-container focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
              >
                <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-outline-variant bg-surface-container">
                  <FileUp className="h-5 w-5 text-on-surface-variant" aria-hidden="true" />
                </span>
                <span className="type-value font-medium text-on-surface">
                  Drop a CSV here, or click to choose one
                </span>
                <span className="max-w-md type-meta text-on-surface-variant">
                  In MetaTrader, right-click the History tab and save a report with comma-separated
                  values. Nothing is uploaded until you confirm the preview.
                </span>
              </button>
            ) : (
              <div className="flex flex-col gap-4 sm:flex-row sm:items-start">
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-outline-variant bg-surface-container">
                  <FileText className="h-5 w-5 text-on-surface-variant" aria-hidden="true" />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="truncate type-value font-medium text-on-surface">{fileName}</p>
                  <dl className="mt-2 flex flex-wrap gap-x-6 gap-y-1 type-meta text-on-surface-variant">
                    <div className="flex gap-1.5">
                      <dt>Rows</dt>
                      <dd className="data-mono text-on-surface">{table.rows.length}</dd>
                    </div>
                    <div className="flex gap-1.5">
                      <dt>Columns</dt>
                      <dd className="data-mono text-on-surface">{table.columns.length}</dd>
                    </div>
                    <div className="flex gap-1.5">
                      <dt>Header</dt>
                      <dd className="data-mono text-on-surface">line {table.headerLine}</dd>
                    </div>
                    <div className="flex gap-1.5">
                      <dt>Separator</dt>
                      <dd className="text-on-surface">{DELIMITER_LABELS[table.delimiter]}</dd>
                    </div>
                  </dl>
                  <p className="mt-2 type-meta text-on-surface-variant">
                    {brokerName === ""
                      ? "No broker profile matched, so the columns were matched by name. Check them below."
                      : `Recognised as ${brokerName}.`}
                  </p>
                </div>
              </div>
            )}

            {readError === "" ? null : (
              <Callout tone="danger" role="alert" title="This file could not be read">
                {readError}
              </Callout>
            )}

            {table && table.preamble.length > 0 ? (
              <details className="type-meta text-on-surface-variant">
                <summary className="cursor-pointer hover:text-primary">
                  {table.preamble.length} {table.preamble.length === 1 ? "line" : "lines"} above the
                  header were skipped
                </summary>
                <ul className="mt-2 flex flex-col gap-1 pl-4">
                  {table.preamble.map((line, index) => (
                    <li key={index} className="data-mono truncate text-xs">
                      {line}
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
          </div>
        </FormSection>

        {/* ------------------------------ step 2 ------------------------------ */}
        {table ? (
          <FormSection
            id="match"
            step={2}
            title="Match the columns"
            description="Anything left unmapped is simply not recorded."
            aside={
              mappingComplete ? (
                <span className="flex items-center gap-1.5 type-meta text-success">
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" /> Ready to preview
                </span>
              ) : (
                <span className="type-meta text-on-surface-variant">
                  {missing.length} still needed
                </span>
              )
            }
          >
            <div className="flex flex-col gap-6">
              <div>
                <h3 className="mb-3 label-caps text-on-surface-variant">Required</h3>
                <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
                  {requiredSpecs.map(mappingSelect)}
                </div>
                {mappingComplete ? null : (
                  <p className="mt-4 type-meta text-destructive" role="status">
                    Still needed: {missing.join(", ")}.
                  </p>
                )}
              </div>

              <div className="border-t border-outline-variant pt-5">
                <h3 className="mb-3 label-caps text-on-surface-variant">Optional</h3>
                <div className="grid gap-5 md:grid-cols-2 xl:grid-cols-3">
                  {optionalSpecs.map(mappingSelect)}
                </div>
              </div>

              <div className="border-t border-outline-variant pt-5">
                <h3 className="mb-3 label-caps text-on-surface-variant">Import options</h3>
                <div className="grid gap-5 md:grid-cols-2">
                  <Field
                    label="Date order"
                    htmlFor="dateOrder"
                    hint="Only matters where a column has no day above 12 to give it away."
                  >
                    <Select
                      value={dateOrder}
                      onValueChange={(value) => setDateOrder(value as DateOrderChoice)}
                    >
                      <SelectTrigger id="dateOrder">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="auto">Work it out from the file</SelectItem>
                        <SelectItem value="dmy">Day first — 03/04 is 3 April</SelectItem>
                        <SelectItem value="mdy">Month first — 03/04 is 4 March</SelectItem>
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field
                    label="Attach to a strategy"
                    htmlFor="strategy"
                    hint="Applied to every trade in the file. An import carries no rule checklist either way, so it is never given an adherence score."
                  >
                    <Select value={strategyId} onValueChange={setStrategyId}>
                      <SelectTrigger id="strategy">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value={UNMAPPED}>Discretionary — no strategy</SelectItem>
                        {(strategies ?? []).map((option) => (
                          <SelectItem key={option.id} value={option.id}>
                            {option.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                </div>
              </div>
            </div>
          </FormSection>
        ) : null}

        {/* ------------------------------ step 3 ------------------------------ */}
        {preview ? (
          <FormSection
            id="review"
            step={3}
            title="Check the preview"
            description="Read from your file with the mapping above. Nothing is saved until you import."
            aside={
              <Button onClick={() => void confirm()} disabled={importing || !toImport.length}>
                <Upload className="h-4 w-4" />
                {importLabel}
              </Button>
            }
            bodyClassName="p-0 md:p-0"
          >
            <StatStrip
              className="rounded-none border-0 border-b"
              items={[
                { label: "Readable trades", value: count(preview.drafts.length) },
                { label: "To import", value: count(toImport.length) },
                {
                  label: "Already in journal",
                  value: count(duplicates.length),
                  ...(duplicates.length ? { tone: "warning" as const } : {}),
                },
                {
                  label: "Unreadable rows",
                  value: count(problems.length),
                  ...(problems.length ? { tone: "negative" as const } : {}),
                  ...(benign
                    ? { hint: `${benign} non-trade ${benign === 1 ? "line" : "lines"} ignored` }
                    : {}),
                },
              ]}
            />

            <div className="flex flex-col gap-4 p-4 md:p-5">
              {preview.notes.length > 0 ? (
                <ul className="flex flex-col gap-2">
                  {preview.notes.map((note) => (
                    <li key={note} className="flex items-start gap-2 type-meta">
                      <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-on-surface-variant" />
                      <span className="text-on-surface-variant">{note}</span>
                    </li>
                  ))}
                </ul>
              ) : null}

              {duplicates.length > 0 ? (
                <label
                  htmlFor="includeDuplicates"
                  className="flex cursor-pointer items-start gap-3 rounded-md bg-surface-container px-4 py-3"
                >
                  <Checkbox
                    id="includeDuplicates"
                    checked={includeDuplicates}
                    onCheckedChange={(checked) => setIncludeDuplicates(checked === true)}
                    className="mt-0.5 shrink-0"
                  />
                  <span className="type-value text-on-surface-variant">
                    {duplicates.length} of these {duplicates.length === 1 ? "trade" : "trades"}{" "}
                    already
                    {duplicates.length === 1 ? " looks" : " look"} to be in your journal — same
                    instrument, direction and time.{" "}
                    {includeDuplicates
                      ? "They will be imported again."
                      : "They are being left out. Tick to import them anyway."}
                  </span>
                </label>
              ) : null}
            </div>

            <div className="overflow-x-auto border-t border-outline-variant">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Line</TableHead>
                    <TableHead>Date</TableHead>
                    <TableHead>Instrument</TableHead>
                    <TableHead>Side</TableHead>
                    <TableHead className="text-right">Size</TableHead>
                    <TableHead className="text-right">Entry</TableHead>
                    <TableHead className="text-right">Exit</TableHead>
                    <TableHead className="text-right">P&amp;L</TableHead>
                    <TableHead className="text-right">R</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.drafts.slice(0, 50).map((draft) => {
                    const skipped = !includeDuplicates && draft.duplicateOf !== undefined;
                    return (
                      <TableRow key={draft.line} className={skipped ? "opacity-40" : undefined}>
                        <TableCell className="data-mono text-xs text-on-surface-variant">
                          {draft.line}
                          {skipped ? (
                            <span className="sr-only"> (left out: already in journal)</span>
                          ) : null}
                        </TableCell>
                        <TableCell className="whitespace-nowrap text-[13px]">
                          {new Date(draft.entry.date).toLocaleString()}
                        </TableCell>
                        <TableCell className="text-[13px]">{draft.entry.instrument}</TableCell>
                        <TableCell className="text-[13px] capitalize">
                          {draft.entry.direction}
                        </TableCell>
                        <TableCell className="data-mono text-right text-[13px]">
                          {num(draft.entry.positionSize)}
                        </TableCell>
                        <TableCell className="data-mono text-right text-[13px]">
                          {num(draft.entry.entry, 5)}
                        </TableCell>
                        <TableCell className="data-mono text-right text-[13px]">
                          {num(draft.entry.exit, 5)}
                        </TableCell>
                        <TableCell
                          className={`data-mono text-right text-[13px] ${
                            draft.entry.pnl > 0
                              ? "text-success"
                              : draft.entry.pnl < 0
                                ? "text-destructive"
                                : "text-on-surface-variant"
                          }`}
                        >
                          {num(draft.entry.pnl)}
                        </TableCell>
                        <TableCell className="data-mono text-right text-[13px] text-on-surface-variant">
                          {draft.entry.rMultiple === 0 ? "—" : num(draft.entry.rMultiple)}
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>

            <div className="flex flex-col gap-3 border-t border-outline-variant p-4 sm:flex-row sm:items-center sm:justify-between md:px-5">
              <p className="type-meta text-on-surface-variant">
                {preview.drafts.length > 50
                  ? `Showing the first 50 of ${preview.drafts.length}. All of them are imported.`
                  : `Showing all ${preview.drafts.length}.`}
              </p>
              <Button
                onClick={() => void confirm()}
                disabled={importing || !toImport.length}
                className="w-full sm:w-auto"
              >
                <Upload className="h-4 w-4" />
                {importLabel}
              </Button>
            </div>
          </FormSection>
        ) : null}

        {problems.length > 0 ? (
          <Frame
            title="Rows that could not be read"
            meta="Left out rather than imported as zeroes. Fix them in the file and upload again, or log them by hand."
            bodyClassName="p-0"
          >
            <ul className="divide-y divide-outline-variant">
              {problems.slice(0, 30).map((row) => (
                <li
                  key={row.line}
                  className="grid grid-cols-[5rem_minmax(0,1fr)] gap-3 px-4 py-2.5 type-meta"
                >
                  <span className="data-mono text-on-surface">Line {row.line}</span>
                  <span className="text-on-surface-variant">{row.reason}</span>
                </li>
              ))}
            </ul>
            {problems.length > 30 ? (
              <p className="border-t border-outline-variant px-4 py-2.5 type-meta text-on-surface-variant">
                And {problems.length - 30} more.
              </p>
            ) : null}
          </Frame>
        ) : null}
      </div>
    </AppShell>
  );
}

const STEPS: { step: ImportStep; label: string }[] = [
  { step: "upload", label: "Upload" },
  { step: "match", label: "Match columns" },
  { step: "review", label: "Review and import" },
];

/** Where the trader is in the three steps. Text carries the state, not only the colour. */
function ImportStepper({ state }: { state: { hasTable: boolean; mappingComplete: boolean } }) {
  return (
    <ol aria-label="Import progress" className="grid grid-cols-3 gap-2">
      {STEPS.map(({ step, label }, index) => {
        const status = importStepStatus(step, state);
        return (
          <li
            key={step}
            aria-current={status === "current" ? "step" : undefined}
            className="flex min-w-0 flex-col gap-2"
          >
            <span
              className={cn(
                "h-1 rounded-full",
                status === "upcoming" ? "bg-surface-container-high" : "bg-primary",
              )}
              aria-hidden="true"
            />
            <span className="flex min-w-0 items-center gap-1.5">
              {status === "done" ? (
                <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-primary" aria-hidden="true" />
              ) : (
                <span className="data-mono type-meta text-on-surface-variant" aria-hidden="true">
                  {index + 1}
                </span>
              )}
              <span
                className={cn(
                  "truncate type-meta",
                  status === "upcoming" ? "text-on-surface-variant" : "font-medium text-on-surface",
                )}
              >
                {label}
              </span>
              <span className="sr-only">
                {status === "done" ? " (done)" : status === "current" ? " (current)" : ""}
              </span>
            </span>
          </li>
        );
      })}
    </ol>
  );
}
