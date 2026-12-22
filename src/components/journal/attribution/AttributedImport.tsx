import { useMemo, useRef, useState } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FileUp } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { Callout, Frame, PageHeader, StatStrip } from "@/components/ui/report";
import { Field, FormSection } from "@/components/ui/form-section";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  IMPORT_FIELDS,
  detectMapping,
  mappingIsComplete,
  readCsv,
  type ColumnMapping,
  type CsvTable,
} from "@/lib/import";
import { decodeUploadedBytes } from "@/lib/import/readUpload";
import { strategyService } from "@/lib/services";
import { journalAttributionService } from "@/lib/services/journalAttributionService";
import type { ImportResult, ImportRowResult } from "@/lib/services/journalAttributionService";
import {
  DISPOSITION_TEXT,
  explainRowReason,
  explainWriteError,
} from "@/lib/journalAttribution/attribution";
import {
  MAX_IMPORT_ROWS,
  buildBatchRows,
  timeColumnsDateOrder,
} from "@/lib/journalAttribution/csvBatch";
import { fileSha256 } from "@/lib/journalAttribution/fingerprint";
import type { CsvDateOrder } from "@/lib/journalAttribution/localTime";
import { invalidateAfterJournalChange } from "@/lib/queryInvalidation";
import { ZoneFields } from "./TradeTimeFields";
import { browserZone, type ZoneDeclaration } from "./timeInput";

const UNMAPPED = "none";
const NONE = "__none__";
const MAX_BYTES = 10 * 1024 * 1024;

type RowDecision = "import" | "skip" | "import-as-new";

const utc = (instant: string | null) => (instant ? instant.slice(0, 19).replace("T", " ") : "—");

/**
 * SPR-08 (FFB-015) CSV import, flag on only. Differs from the legacy importer in what
 * matters for a record of what happened:
 *   - identity, not values, decides what was already imported (re-imports, renamed copies,
 *     overlapping and reordered exports add nothing twice; identical trades stay distinct);
 *   - the trader declares the date order (unless the file proves it) and the zone the
 *     times are in; nothing is read as UTC by default;
 *   - the database checks the whole file and commits it in one transaction, or writes
 *     nothing;
 *   - anything it cannot decide (a possible duplicate, the same file under another
 *     account, rows inside a period already imported) waits for the trader.
 */
export function AttributedImport() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const fileInput = useRef<HTMLInputElement>(null);
  const { data: strategies } = useQuery({
    queryKey: ["strategies"],
    queryFn: () => strategyService.list(),
  });

  const [file, setFile] = useState<{ name: string; sha256: string; size: number } | undefined>();
  const [table, setTable] = useState<CsvTable | undefined>();
  const [readError, setReadError] = useState("");
  const [mapping, setMapping] = useState<ColumnMapping>({});
  const [brokerName, setBrokerName] = useState("");
  const [accountLabel, setAccountLabel] = useState("");
  const [chosenOrder, setChosenOrder] = useState<CsvDateOrder | "">("");
  const [zone, setZone] = useState<ZoneDeclaration>(() => ({ kind: "iana", zone: browserZone() }));
  const [strategyId, setStrategyId] = useState("");
  const [versionId, setVersionId] = useState("");
  const [result, setResult] = useState<ImportResult | undefined>();
  const [decisions, setDecisions] = useState<Record<number, RowDecision>>({});
  const [ackSameFile, setAckSameFile] = useState(false);
  const [ackCovered, setAckCovered] = useState(false);
  const [busy, setBusy] = useState(false);
  const [committed, setCommitted] = useState<ImportResult | undefined>();

  const { data: strategyDetail } = useQuery({
    queryKey: ["strategy", strategyId],
    queryFn: () => strategyService.get(strategyId),
    enabled: strategyId !== "",
  });
  const confirmedVersions = (strategyDetail?.versions ?? []).filter((v) => v.id && v.confirmation);

  const detectedOrder = useMemo(
    () => (table && mappingIsComplete(mapping) ? timeColumnsDateOrder(table, mapping) : undefined),
    [table, mapping],
  );
  const dateOrder: CsvDateOrder | "" =
    detectedOrder?.kind === "year-first"
      ? "year-first"
      : detectedOrder?.kind === "proved"
        ? detectedOrder.order
        : chosenOrder;

  function resetCheck() {
    setResult(undefined);
    setDecisions({});
    setAckSameFile(false);
    setAckCovered(false);
  }

  async function onFile(picked: File | undefined) {
    if (!picked) return;
    resetCheck();
    setCommitted(undefined);
    setTable(undefined);
    setReadError("");
    setChosenOrder("");
    if (picked.size > MAX_BYTES) {
      setReadError(
        "This file is larger than 10 MB. Export a shorter period and import it in parts.",
      );
      return;
    }
    const bytes = new Uint8Array(await picked.arrayBuffer());
    const read = readCsv(decodeUploadedBytes(bytes));
    if (!read.ok) {
      setReadError(read.error);
      return;
    }
    if (read.table.rows.length > MAX_IMPORT_ROWS) {
      setReadError(
        `This file has ${read.table.rows.length} rows; one import takes at most ${MAX_IMPORT_ROWS}. Export a shorter period and import it in parts.`,
      );
      return;
    }
    setFile({ name: picked.name, sha256: await fileSha256(bytes), size: bytes.byteLength });
    const detected = detectMapping(read.table.columns);
    setTable(read.table);
    setMapping(detected.mapping);
    setBrokerName(detected.profile?.name ?? "");
  }

  const zoneReady = zone.kind === "utc" || zone.zone !== "";
  const ready =
    file &&
    table &&
    mappingIsComplete(mapping) &&
    accountLabel.trim() !== "" &&
    dateOrder !== "" &&
    zoneReady &&
    detectedOrder?.kind !== "contradictory";

  function payload() {
    const built = buildBatchRows({
      table: table!,
      mapping,
      dateOrder: dateOrder as CsvDateOrder,
      timeZoneKind: zone.kind,
      timeZone: zone.kind === "utc" ? "UTC" : zone.zone,
      fileName: file!.name,
      ...(brokerName ? { brokerName } : {}),
    });
    const rows = built.rows.map((row) =>
      decisions[row.row_number] ? { ...row, decision: decisions[row.row_number]! } : row,
    );
    const meta = {
      fileSha256: file!.sha256,
      fileName: file!.name,
      byteSize: file!.size,
      accountLabel: accountLabel.trim(),
      ...(brokerName ? { brokerProfile: brokerName } : {}),
      mapping,
      dateOrder: dateOrder as CsvDateOrder,
      timeZoneKind: zone.kind,
      timeZone: zone.kind === "utc" ? "UTC" : zone.zone,
      ...(strategyId ? { strategyId } : {}),
      ...(strategyId && versionId ? { strategyVersionId: versionId } : {}),
      acknowledgeSameFile: ackSameFile,
      acknowledgeCoveredPeriod: ackCovered,
    };
    return { meta, rows, notes: built.notes };
  }

  async function check() {
    setBusy(true);
    try {
      const { meta, rows } = payload();
      setResult(await journalAttributionService.previewImport(meta, rows));
    } catch (error) {
      toast.error(explainWriteError(error as { message?: string; hint?: string; code?: string }));
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    setBusy(true);
    try {
      const { meta, rows } = payload();
      const outcome = await journalAttributionService.commitImport(meta, rows);
      if (outcome.status === "committed") {
        setCommitted(outcome);
        setResult(undefined);
        await invalidateAfterJournalChange(queryClient);
        await queryClient.invalidateQueries({ queryKey: ["journal-attribution-index"] });
        toast.success("Import saved.");
      } else {
        setResult(outcome);
        toast.error("Some rows still need a decision. Nothing was imported.");
      }
    } catch (error) {
      toast.error(explainWriteError(error as { message?: string; hint?: string; code?: string }));
    } finally {
      setBusy(false);
    }
  }

  const counts = (rows: ImportRowResult[]) => {
    const by = (d: string) => rows.filter((r) => r.disposition === d).length;
    return {
      fresh: by("imported") + by("override-imported") + by("possible-duplicate-imported"),
      already: by("already-imported"),
      decide: by("possible-duplicate"),
      skipped: by("possible-duplicate-skipped") + by("not-a-trade"),
      rejected: by("rejected"),
      attributed: rows.filter((r) => r.attribution === "attributed").length,
      attributionRefused: rows.filter((r) => r.attribution && r.attribution !== "attributed")
        .length,
    };
  };

  const notes = table && ready ? payload().notes : [];
  const undecided =
    result?.rows.filter(
      (r) => r.disposition === "possible-duplicate" && !decisions[r.row_number],
    ) ?? [];
  const sameFileOther = (result?.same_file_batches ?? []).filter(
    (b) => b.account_label.trim().toLowerCase() !== accountLabel.trim().toLowerCase(),
  );
  const canCommit =
    result &&
    undecided.length === 0 &&
    (sameFileOther.length === 0 || ackSameFile) &&
    (!result.covered_period || ackCovered);

  const mappingSelect = (spec: (typeof IMPORT_FIELDS)[number]) => (
    <Field
      key={spec.field}
      htmlFor={`map-${spec.field}`}
      label={spec.label}
      hint={spec.need === "optional" ? spec.hint : undefined}
    >
      <Select
        value={mapping[spec.field] !== undefined ? String(mapping[spec.field]) : UNMAPPED}
        onValueChange={(value) => {
          resetCheck();
          setMapping((prev) => {
            const next: ColumnMapping = { ...prev };
            if (value === UNMAPPED) delete next[spec.field];
            else next[spec.field] = Number(value);
            return next;
          });
        }}
      >
        <SelectTrigger id={`map-${spec.field}`}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value={UNMAPPED}>Not in this file</SelectItem>
          {(table?.columns ?? []).map((column) => (
            <SelectItem key={column.index} value={String(column.index)}>
              {column.label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  );

  if (committed) {
    const c = counts(committed.rows);
    return (
      <AppShell title="Import trades">
        <div className="flex flex-col gap-8" data-testid="import-report">
          <PageHeader
            back={{ to: "/journal", label: "Back to journal" }}
            eyebrow="Journal"
            title="Import saved"
          />
          <StatStrip
            items={[
              { label: "New trades", value: String(c.fresh) },
              { label: "Already imported", value: String(c.already) },
              { label: "Skipped", value: String(c.skipped) },
              { label: "Not imported", value: String(c.rejected) },
            ]}
          />
          {c.attributed || c.attributionRefused ? (
            <Callout title="Attribution">
              {c.attributed} trade(s) attributed to the chosen version. {c.attributionRefused}{" "}
              imported without attribution, because the version was not confirmed before their entry
              time.
            </Callout>
          ) : null}
          <RowTable rows={committed.rows} />
          <div className="flex gap-2">
            <Button onClick={() => void navigate({ to: "/journal" })}>Go to the journal</Button>
            <Button
              variant="outline"
              onClick={() => {
                setCommitted(undefined);
                setFile(undefined);
                setTable(undefined);
              }}
            >
              Import another file
            </Button>
          </div>
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell title="Import trades">
      <div className="flex flex-col gap-8">
        <PageHeader
          back={{ to: "/journal", label: "Back to journal" }}
          eyebrow="Journal"
          title="Import trades"
          meta="Rows already imported are recognised by identity and never added twice. Nothing is saved until the whole file checks out."
        />

        <FormSection
          id="file"
          step={1}
          title="File"
          description={`A broker CSV export, up to ${MAX_IMPORT_ROWS} rows and 10 MB.`}
        >
          <div className="flex flex-col gap-3">
            <input
              ref={fileInput}
              type="file"
              accept=".csv,.txt,text/csv"
              className="sr-only"
              data-testid="import-file"
              onChange={(e) => void onFile(e.target.files?.[0])}
            />
            <div>
              <Button type="button" variant="outline" onClick={() => fileInput.current?.click()}>
                <FileUp className="h-4 w-4" /> {file ? "Choose another file" : "Choose a file"}
              </Button>
            </div>
            {file ? (
              <p className="type-meta text-on-surface-variant">
                {file.name} · {table?.rows.length ?? 0} rows
                {brokerName ? ` · looks like ${brokerName}` : ""}
              </p>
            ) : null}
            {readError ? (
              <p role="alert" className="type-value text-destructive">
                {readError}
              </p>
            ) : null}
          </div>
        </FormSection>

        {table ? (
          <>
            <FormSection
              id="columns"
              step={2}
              title="Columns"
              description="Which column holds what. A ticket column lets re-exports be recognised whatever else changes."
            >
              <div className="grid gap-5 md:grid-cols-3">{IMPORT_FIELDS.map(mappingSelect)}</div>
            </FormSection>

            <FormSection
              id="declare"
              step={3}
              title="Account, dates and time zone"
              description="Stated by you, never guessed."
            >
              <div className="grid gap-5">
                <Field
                  label="Account"
                  htmlFor="account-label"
                  required
                  hint="A name for the account this export is from, e.g. 'MT5 demo 1234'. Re-imports are recognised within the same account."
                >
                  <Input
                    id="account-label"
                    value={accountLabel}
                    onChange={(e) => {
                      resetCheck();
                      setAccountLabel(e.target.value);
                    }}
                  />
                </Field>
                {detectedOrder?.kind === "contradictory" ? (
                  <p role="alert" className="type-value text-destructive">
                    The time columns contain both day-first ({detectedOrder.dayFirst}) and
                    month-first ({detectedOrder.monthFirst}) dates. This file cannot be imported as
                    it is.
                  </p>
                ) : detectedOrder?.kind === "year-first" ? (
                  <p
                    className="type-meta text-on-surface-variant"
                    data-testid="date-order-detected"
                  >
                    Dates are written year first (e.g. 2024.03.01), which has one reading.
                  </p>
                ) : detectedOrder?.kind === "proved" ? (
                  <p
                    className="type-meta text-on-surface-variant"
                    data-testid="date-order-detected"
                  >
                    Dates are {detectedOrder.order === "dmy" ? "day first" : "month first"}: "
                    {detectedOrder.evidence}" has only that reading.
                  </p>
                ) : (
                  <Field
                    label="Date order"
                    labelId="date-order"
                    required
                    hint="No date in this file shows which comes first. Check one against your platform."
                  >
                    {/* No option is selected until the trader picks one: there is no default. */}
                    <Segmented<string>
                      labelledBy="date-order"
                      value={chosenOrder}
                      onChange={(value) => {
                        resetCheck();
                        setChosenOrder(value as CsvDateOrder);
                      }}
                      options={[
                        { value: "dmy", label: "Day first (31/01)" },
                        { value: "mdy", label: "Month first (01/31)" },
                      ]}
                    />
                  </Field>
                )}
                <ZoneFields
                  idPrefix="import"
                  value={zone}
                  onChange={(next) => {
                    resetCheck();
                    setZone(next);
                  }}
                />
                <p className="type-meta text-on-surface-variant">
                  A time written with its own UTC offset in the file (e.g. +02:00) keeps that
                  offset.
                </p>
              </div>
            </FormSection>

            <FormSection
              id="strategy"
              step={4}
              title="Strategy (optional)"
              description="Attribute every imported trade to one confirmed version. Trades entered before that version was confirmed are imported without attribution."
            >
              <div className="grid gap-5 md:grid-cols-2">
                <Field label="Strategy" htmlFor="import-strategy">
                  <Select
                    value={strategyId === "" ? NONE : strategyId}
                    onValueChange={(value) => {
                      resetCheck();
                      setStrategyId(value === NONE ? "" : value);
                      setVersionId("");
                    }}
                  >
                    <SelectTrigger id="import-strategy">
                      <SelectValue placeholder="Discretionary" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>Discretionary</SelectItem>
                      {(strategies ?? []).map((s) => (
                        <SelectItem key={s.id} value={s.id}>
                          {s.name}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
                <Field
                  label="Version"
                  htmlFor="import-version"
                  hint={
                    strategyId && confirmedVersions.length === 0
                      ? "This strategy has no confirmed version."
                      : undefined
                  }
                >
                  <Select
                    value={versionId === "" ? NONE : versionId}
                    disabled={strategyId === "" || confirmedVersions.length === 0}
                    onValueChange={(value) => {
                      resetCheck();
                      setVersionId(value === NONE ? "" : value);
                    }}
                  >
                    <SelectTrigger id="import-version" data-testid="import-version">
                      <SelectValue placeholder="Not attributed" />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value={NONE}>Not attributed</SelectItem>
                      {confirmedVersions.map((v) => (
                        <SelectItem key={v.id} value={v.id!}>
                          v{v.version} · confirmed{" "}
                          {v.confirmation!.confirmedAt.slice(0, 16).replace("T", " ")} UTC
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                </Field>
              </div>
            </FormSection>

            {notes.length ? (
              <Callout tone="warning" title="Stops not recorded">
                {notes.length} row(s) have a stop on the profit side of the entry; it is not stored
                as the initial stop.
              </Callout>
            ) : null}

            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                disabled={!ready || busy}
                onClick={() => void check()}
                data-testid="import-check"
              >
                {busy && !result ? "Checking…" : "Check file"}
              </Button>
            </div>

            {result ? (
              <Frame
                title="Check"
                meta="Computed by the database; nothing has been saved yet."
                bodyClassName="flex flex-col gap-5 p-4"
              >
                <ResultSummary result={result} counts={counts(result.rows)} />
                {sameFileOther.length ? (
                  <label className="flex items-start gap-3 type-value">
                    <Checkbox
                      checked={ackSameFile}
                      onCheckedChange={(v) => setAckSameFile(v === true)}
                      data-testid="ack-same-file"
                    />
                    <span>
                      This exact file was imported before under the account{" "}
                      {sameFileOther.map((b) => `"${b.account_label}"`).join(", ")}. Import it again
                      under "{accountLabel.trim()}" as a different account.
                    </span>
                  </label>
                ) : null}
                {result.covered_period ? (
                  <label className="flex items-start gap-3 type-value">
                    <Checkbox
                      checked={ackCovered}
                      onCheckedChange={(v) => setAckCovered(v === true)}
                      data-testid="ack-covered"
                    />
                    <span>
                      {result.covered_period.rows} new row(s) fall between{" "}
                      {utc(result.covered_period.from)} and {utc(result.covered_period.to)} UTC, a
                      period already imported for this account, and the file has no ticket column to
                      tell them apart. If this export has different columns from the last one, these
                      may be trades you already have. Import them anyway.
                    </span>
                  </label>
                ) : null}
                <RowTable
                  rows={result.rows}
                  decisions={decisions}
                  onDecide={(row, d) =>
                    setDecisions((prev) => {
                      const next = { ...prev };
                      if (d === null) delete next[row];
                      else next[row] = d;
                      return next;
                    })
                  }
                />
                <div>
                  <Button
                    type="button"
                    disabled={!canCommit || busy}
                    onClick={() => void commit()}
                    data-testid="import-commit"
                  >
                    {busy ? "Importing…" : "Import"}
                  </Button>
                  {!canCommit ? (
                    <p className="mt-2 type-meta text-on-surface-variant">
                      Decide every highlighted row and confirm the notes above to import.
                    </p>
                  ) : null}
                </div>
              </Frame>
            ) : null}
          </>
        ) : (
          <p className="type-meta text-on-surface-variant">
            <Link to="/journal" className="underline">
              Back to the journal
            </Link>
          </p>
        )}
      </div>
    </AppShell>
  );
}

function ResultSummary({
  result,
  counts,
}: {
  result: ImportResult;
  counts: Record<string, number>;
}) {
  return (
    <div data-testid="import-summary" data-status={result.status}>
      <StatStrip
        items={[
          { label: "New", value: String(counts["fresh"]) },
          { label: "Already imported", value: String(counts["already"]) },
          {
            label: "To decide",
            value: String(counts["decide"]),
            tone: counts["decide"] ? "warning" : "neutral",
          },
          { label: "Not imported", value: String(counts["rejected"]) },
        ]}
      />
    </div>
  );
}

function RowTable({
  rows,
  decisions,
  onDecide,
}: {
  rows: ImportRowResult[];
  decisions?: Record<number, RowDecision>;
  onDecide?: (row: number, decision: RowDecision | null) => void;
}) {
  return (
    <div className="max-h-[480px] overflow-auto rounded-md border border-outline-variant">
      <table className="w-full min-w-[720px] text-left type-meta" data-testid="import-rows">
        <thead className="sticky top-0 bg-surface-container-lowest label-caps text-on-surface-variant">
          <tr>
            <th className="px-3 py-2 font-medium">Line</th>
            <th className="px-3 py-2 font-medium">Result</th>
            <th className="px-3 py-2 font-medium">Entry (UTC)</th>
            <th className="px-3 py-2 font-medium">Exit (UTC)</th>
            <th className="px-3 py-2 font-medium">Notes</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-outline-variant/70">
          {rows.map((row) => {
            const decision = decisions?.[row.row_number];
            const reason = explainRowReason(row.reason);
            const attribution =
              row.attribution && row.attribution !== "attributed"
                ? explainRowReason(row.attribution)
                : "";
            return (
              <tr key={row.row_number} data-row={row.row_number} data-disposition={row.disposition}>
                <td className="px-3 py-2 data-mono">{row.row_number}</td>
                <td className="px-3 py-2">
                  {DISPOSITION_TEXT[row.disposition] ?? row.disposition}
                  {row.disposition === "possible-duplicate" && onDecide ? (
                    <div className="mt-1 flex gap-1">
                      <Button
                        size="sm"
                        variant={decision === "import" ? "default" : "outline"}
                        onClick={() => onDecide(row.row_number, "import")}
                      >
                        Import
                      </Button>
                      <Button
                        size="sm"
                        variant={decision === "skip" ? "default" : "outline"}
                        onClick={() => onDecide(row.row_number, "skip")}
                      >
                        Skip
                      </Button>
                    </div>
                  ) : null}
                  {row.disposition === "already-imported" && onDecide ? (
                    <label className="mt-1 flex items-center gap-2">
                      <Checkbox
                        checked={decision === "import-as-new"}
                        onCheckedChange={(v) =>
                          onDecide(row.row_number, v === true ? "import-as-new" : null)
                        }
                      />
                      <span>It is a different trade: import it</span>
                    </label>
                  ) : null}
                </td>
                <td className="px-3 py-2 data-mono">{utc(row.entered_at)}</td>
                <td className="px-3 py-2 data-mono">{utc(row.exited_at)}</td>
                <td className="px-3 py-2 text-on-surface-variant">
                  {row.disposition === "possible-duplicate" && row.duplicate_of
                    ? "Same instrument, direction, prices, P&L and time as a trade in your journal. "
                    : ""}
                  {reason}
                  {attribution ? ` Not attributed: ${attribution}` : ""}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
