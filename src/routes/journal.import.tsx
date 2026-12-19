import { createFileRoute, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, FileUp, Upload } from "lucide-react";
import { AppShell } from "@/components/layout/AppShell";
import { PageHeader } from "@/components/ui/report";
import { Panel, PanelHeader, SectionLabel } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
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

  return (
    <AppShell title="Import Trades">
      <div className="flex flex-col gap-6">
        <PageHeader
          back={{ to: "/journal", label: "Back to journal" }}
          eyebrow="Journal"
          title="Import trades"
          meta="Upload a broker export, check the preview, then confirm. Nothing is saved until you do."
        />

        {/* ------------------------------ step 1 ------------------------------ */}
        <Panel>
          <PanelHeader
            title="Upload your export"
            subtitle="MetaTrader 4 or 5, cTrader, or any broker CSV with one row per closed trade"
            {...(table
              ? {
                  action: (
                    <Button variant="outline" size="sm" onClick={() => fileInput.current?.click()}>
                      Choose another file
                    </Button>
                  ),
                }
              : {})}
          />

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

          {!table ? (
            <button
              type="button"
              onClick={() => fileInput.current?.click()}
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => {
                event.preventDefault();
                void onFile(event.dataTransfer.files[0]);
              }}
              className="mt-5 flex w-full cursor-pointer flex-col items-center gap-3 rounded-lg border border-dashed border-outline-variant px-6 py-10 text-center transition-colors hover:border-primary hover:bg-surface-container-high"
            >
              <FileUp className="h-6 w-6 text-on-surface-variant" />
              <span className="text-sm font-medium text-on-surface">
                Drop a CSV here, or click to choose one
              </span>
              <span className="max-w-md text-[13px] text-on-surface-variant">
                In MetaTrader, right-click the History tab and save a report with comma-separated
                values. Nothing is uploaded until you confirm the preview.
              </span>
            </button>
          ) : (
            <p className="pt-5 text-[13px] text-on-surface-variant">
              <span className="text-on-surface">{fileName}</span> — {table.rows.length}{" "}
              {table.rows.length === 1 ? "row" : "rows"} under a {table.columns.length}-column
              header on line {table.headerLine}, {DELIMITER_LABELS[table.delimiter]}-separated.
              {brokerName === ""
                ? " No broker profile matched, so the columns below were matched by name — check them."
                : ` Recognised as ${brokerName}.`}
            </p>
          )}

          {readError === "" ? null : (
            <div className="mt-5 flex items-start gap-3 rounded-md border border-destructive/40 bg-destructive/10 px-4 py-3">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
              <p className="text-[13px] text-on-surface">{readError}</p>
            </div>
          )}

          {table && table.preamble.length > 0 ? (
            <details className="mt-4 text-[13px] text-on-surface-variant">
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
        </Panel>

        {/* ------------------------------ step 2 ------------------------------ */}
        {table ? (
          <Panel>
            <PanelHeader
              title="Match the columns"
              subtitle="Required fields are marked. Anything left unmapped is simply not recorded."
            />
            <div className="grid gap-5 pt-5 md:grid-cols-2 xl:grid-cols-3">
              {IMPORT_FIELDS.map((spec) => (
                <div key={spec.field} className="flex flex-col gap-2">
                  <Label htmlFor={spec.field}>
                    {spec.label}
                    {spec.need === "required" ? (
                      <span className="ml-1 text-destructive">*</span>
                    ) : spec.need === "either-time" ? (
                      <span className="ml-1 text-on-surface-variant">(one of two)</span>
                    ) : null}
                  </Label>
                  <Select
                    value={
                      mapping[spec.field] === undefined ? UNMAPPED : String(mapping[spec.field])
                    }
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
                      {table.columns.map((column) => (
                        <SelectItem key={column.index} value={String(column.index)}>
                          {column.label}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  <p className="text-xs text-on-surface-variant">{spec.hint}</p>
                </div>
              ))}
            </div>

            <div className="mt-6 grid gap-5 border-t border-outline-variant pt-5 md:grid-cols-2">
              <div className="flex flex-col gap-2">
                <Label htmlFor="dateOrder">Date order</Label>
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
                <p className="text-xs text-on-surface-variant">
                  Only matters where a column has no day above 12 to give it away.
                </p>
              </div>
              <div className="flex flex-col gap-2">
                <Label htmlFor="strategy">Attach to a strategy</Label>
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
                <p className="text-xs text-on-surface-variant">
                  Applied to every trade in the file. An import carries no rule checklist either
                  way, so it is never given an adherence score.
                </p>
              </div>
            </div>

            {mappingIsComplete(mapping) ? null : (
              <p className="mt-5 text-[13px] text-destructive">
                Still needed: a symbol, a size, an entry and exit price, and either a close time or
                an open time.
              </p>
            )}
          </Panel>
        ) : null}

        {/* ------------------------------ step 3 ------------------------------ */}
        {preview ? (
          <Panel>
            <PanelHeader
              title="Check the preview"
              subtitle={`${preview.drafts.length} readable ${
                preview.drafts.length === 1 ? "trade" : "trades"
              }${problems.length ? `, ${problems.length} unreadable` : ""}${
                benign ? `, ${benign} non-trade ${benign === 1 ? "line" : "lines"} ignored` : ""
              }`}
              action={
                <Button onClick={() => void confirm()} disabled={importing || !toImport.length}>
                  <Upload className="h-4 w-4" />
                  {importing
                    ? "Importing…"
                    : `Import ${toImport.length} ${toImport.length === 1 ? "trade" : "trades"}`}
                </Button>
              }
            />

            {preview.notes.length > 0 ? (
              <ul className="flex flex-col gap-2 pt-5">
                {preview.notes.map((note) => (
                  <li key={note} className="flex items-start gap-2 text-[13px]">
                    <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-on-surface-variant" />
                    <span className="text-on-surface-variant">{note}</span>
                  </li>
                ))}
              </ul>
            ) : null}

            {duplicates.length > 0 ? (
              <div className="mt-5 flex items-start gap-3 rounded-md border border-outline-variant bg-surface-container-high px-4 py-3">
                <Checkbox
                  id="includeDuplicates"
                  checked={includeDuplicates}
                  onCheckedChange={(checked) => setIncludeDuplicates(checked === true)}
                  className="mt-0.5 shrink-0"
                />
                <Label
                  htmlFor="includeDuplicates"
                  className="text-[13px] font-normal text-on-surface-variant"
                >
                  {duplicates.length} of these {duplicates.length === 1 ? "trade" : "trades"}{" "}
                  already
                  {duplicates.length === 1 ? " looks" : " look"} to be in your journal — same
                  instrument, direction and time.{" "}
                  {includeDuplicates
                    ? "They will be imported again."
                    : "They are being left out. Tick to import them anyway."}
                </Label>
              </div>
            ) : null}

            <div className="mt-5 overflow-x-auto">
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

            {preview.drafts.length > 50 ? (
              <p className="mt-3 text-[13px] text-on-surface-variant">
                Showing the first 50 of {preview.drafts.length}. All of them are imported.
              </p>
            ) : null}
          </Panel>
        ) : null}

        {problems.length > 0 ? (
          <Panel>
            <PanelHeader
              title="Rows that could not be read"
              subtitle="Left out rather than imported as zeroes. Fix them in the file and upload again, or log them by hand."
            />
            <ul className="flex flex-col gap-2 pt-5">
              {problems.slice(0, 30).map((row) => (
                <li key={row.line} className="flex items-start gap-3 text-[13px]">
                  <SectionLabel className="mt-0.5 shrink-0">Line {row.line}</SectionLabel>
                  <span className="text-on-surface-variant">{row.reason}</span>
                </li>
              ))}
            </ul>
            {problems.length > 30 ? (
              <p className="mt-3 text-[13px] text-on-surface-variant">
                And {problems.length - 30} more.
              </p>
            ) : null}
          </Panel>
        ) : null}
      </div>
    </AppShell>
  );
}
