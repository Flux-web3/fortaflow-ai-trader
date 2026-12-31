import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Field } from "@/components/ui/form-section";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { FactList, Frame, ReportSection } from "@/components/ui/report";
import { Skeleton } from "@/components/ui/skeleton";
import { strategyService } from "@/lib/services";
import { journalAttributionService } from "@/lib/services/journalAttributionService";
import type {
  EntryAttribution,
  JournalEvent,
  TradeCorrection,
} from "@/lib/services/journalAttributionService";
import { explainWriteError } from "@/lib/journalAttribution/attribution";
import {
  TIME_PROBLEM_TEXT,
  describeZone,
  formatOffset,
  type DeclaredZoneKind,
} from "@/lib/journalAttribution/localTime";
import { timeCorrection } from "@/lib/journalAttribution/timeCorrection";
import { plannedVsActual } from "@/lib/journalAttribution/plannedVsActual";
import { invalidateAfterJournalChange } from "@/lib/queryInvalidation";
import type { JournalEntry } from "@/lib/types";
import { PlannedVsActualPanel } from "./PlannedVsActualPanel";
import { TradeTimeFields } from "./TradeTimeFields";
import type { ZoneDeclaration } from "./timeInput";
import { VersionPicker } from "./VersionPicker";

const utcText = (instant: string | null) =>
  instant ? `${instant.slice(0, 19).replace("T", " ")} UTC` : "—";

function localWithOffset(local: string | null, offset: number | null) {
  if (!local) return "—";
  return offset === null ? local : `${local} (UTC${formatOffset(offset)})`;
}

const EVENT_TEXT: Record<JournalEvent["eventType"], string> = {
  created: "Logged",
  corrected: "Corrected",
  attributed: "Attributed",
  unattributed: "Attribution removed",
  reattributed: "Attributed to another version",
  deleted: "Deleted",
};

const REASON_TEXT: Record<string, string> = {
  "strategy-deleted": "the strategy was deleted",
  "version-deleted": "the version was deleted",
  "strategy-cleared": "the trade's strategy was cleared",
  cleared: "cleared by you",
};

function formatValue(value: unknown): string {
  if (value === null || value === undefined) return "empty";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** The append-only history: every change with the values before and after. */
export function EventHistory({ events }: { events: JournalEvent[] }) {
  if (events.length === 0) {
    return (
      <p className="type-value text-on-surface-variant">No history recorded for this trade.</p>
    );
  }
  return (
    <ol className="flex flex-col divide-y divide-outline-variant/70" data-testid="event-history">
      {events.map((event) => (
        <li key={event.id} className="py-3" data-event={event.eventType}>
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <span className="type-value font-semibold text-on-surface">
              {EVENT_TEXT[event.eventType]}
              {event.reason && REASON_TEXT[event.reason] ? ` (${REASON_TEXT[event.reason]})` : ""}
            </span>
            <span className="data-mono type-meta text-on-surface-variant">
              #{event.seq} · {utcText(event.occurredAt)} · {event.actorRole}
              {event.batchId ? " · from an import" : ""}
            </span>
          </div>
          {event.changes ? (
            <ul className="mt-1 type-meta text-on-surface-variant">
              {Object.entries(event.changes).map(([field, change]) => (
                <li key={field} className="data-mono">
                  {field}: {formatValue(change.old)} → {formatValue(change.new)}
                </li>
              ))}
            </ul>
          ) : null}
        </li>
      ))}
    </ol>
  );
}

function CorrectionForm({
  entry,
  attribution,
  onSaved,
}: {
  entry: JournalEntry;
  attribution: EntryAttribution;
  onSaved: () => Promise<void>;
}) {
  const [entered, setEntered] = useState(attribution.enteredLocal ?? "");
  const [exited, setExited] = useState(attribution.exitedLocal ?? "");
  const [zone, setZone] = useState<ZoneDeclaration>(() => ({
    kind: (attribution.timeZoneKind === "source-offset" || !attribution.timeZoneKind
      ? "iana"
      : attribution.timeZoneKind) as DeclaredZoneKind,
    zone: attribution.timeZoneKind === "source-offset" ? "" : (attribution.timeZone ?? ""),
  }));
  const [risk, setRisk] = useState(
    attribution.actualRiskPct === null ? "" : String(attribution.actualRiskPct),
  );
  const [stop, setStop] = useState(
    attribution.stopPrice === null ? "" : String(attribution.stopPrice),
  );
  const [entryPrice, setEntryPrice] = useState(String(entry.entry));
  const [exitPrice, setExitPrice] = useState(String(entry.exit));
  const [pnl, setPnl] = useState(String(entry.pnl));
  const [notes, setNotes] = useState(entry.notes);
  const [saving, setSaving] = useState(false);
  const sourceOffset = attribution.timeZoneKind === "source-offset";

  async function save() {
    const times = timeCorrection(attribution, { entered, exited, zone });
    if (!times.ok) {
      const which = times.field === "entry" ? "The entry time" : "The exit time";
      toast.error(
        `${which} ${times.problem === "missing" ? "is missing." : TIME_PROBLEM_TEXT[times.problem]}`,
      );
      return;
    }
    if ([entryPrice, exitPrice, pnl].some((v) => v.trim() === "" || !Number.isFinite(Number(v)))) {
      toast.error("Entry price, exit price and P&L cannot be blank.");
      return;
    }
    const patch: TradeCorrection = { ...times.patch };
    const riskValue = risk.trim() === "" ? null : Number(risk);
    if (riskValue !== attribution.actualRiskPct) patch.actualRiskPct = riskValue;
    const stopValue = stop.trim() === "" ? null : Number(stop);
    if (stopValue !== attribution.stopPrice) patch.stopPrice = stopValue;
    if (Number(entryPrice) !== entry.entry) patch.entry = Number(entryPrice);
    if (Number(exitPrice) !== entry.exit) patch.exit = Number(exitPrice);
    if (Number(pnl) !== entry.pnl) patch.pnl = Number(pnl);
    if (notes !== entry.notes) patch.notes = notes;
    if (Object.keys(patch).length === 0) {
      toast.message("Nothing changed.");
      return;
    }
    setSaving(true);
    try {
      await journalAttributionService.correct(entry.id, patch);
      toast.success("Correction saved. The previous values are kept in the history.");
      await onSaved();
    } catch (error) {
      toast.error(explainWriteError(error as { message?: string; hint?: string; code?: string }));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form
      className="grid gap-5"
      data-testid="correction-form"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      {sourceOffset ? (
        <p className="type-meta text-on-surface-variant">
          These times carried their own UTC offset in the imported file, so the offset is kept as
          imported. Correct the wall-clock time below if it was wrong.
        </p>
      ) : null}
      {sourceOffset ? (
        <div className="grid gap-5 md:grid-cols-2">
          <Field label="Entry time (as imported)" htmlFor="c-entered">
            <Input
              id="c-entered"
              value={entered}
              onChange={(e) => setEntered(e.target.value)}
              className="data-mono"
            />
          </Field>
          <Field label="Exit time (as imported)" htmlFor="c-exited">
            <Input
              id="c-exited"
              value={exited}
              onChange={(e) => setExited(e.target.value)}
              className="data-mono"
            />
          </Field>
        </div>
      ) : (
        <TradeTimeFields
          entered={entered}
          exited={exited}
          zone={zone}
          onEntered={setEntered}
          onExited={setExited}
          onZone={setZone}
        />
      )}
      <div className="grid gap-5 md:grid-cols-3">
        <Field label="Entry price" htmlFor="c-entry">
          <Input
            id="c-entry"
            type="number"
            step="any"
            value={entryPrice}
            onChange={(e) => setEntryPrice(e.target.value)}
            className="data-mono"
          />
        </Field>
        <Field label="Exit price" htmlFor="c-exit">
          <Input
            id="c-exit"
            type="number"
            step="any"
            value={exitPrice}
            onChange={(e) => setExitPrice(e.target.value)}
            className="data-mono"
          />
        </Field>
        <Field label="P&L (USD)" htmlFor="c-pnl">
          <Input
            id="c-pnl"
            type="number"
            step="any"
            value={pnl}
            onChange={(e) => setPnl(e.target.value)}
            className="data-mono"
          />
        </Field>
        <Field label="Risk taken (% of equity)" htmlFor="c-risk" hint="Blank = not recorded.">
          <Input
            id="c-risk"
            type="number"
            step={0.001}
            value={risk}
            onChange={(e) => setRisk(e.target.value)}
            className="data-mono"
          />
        </Field>
        <Field label="Initial stop price" htmlFor="c-stop" hint="Blank = none.">
          <Input
            id="c-stop"
            type="number"
            step="any"
            value={stop}
            onChange={(e) => setStop(e.target.value)}
            className="data-mono"
          />
        </Field>
      </div>
      <Field label="Notes" htmlFor="c-notes">
        <Textarea id="c-notes" rows={3} value={notes} onChange={(e) => setNotes(e.target.value)} />
      </Field>
      <div>
        <Button type="submit" disabled={saving}>
          {saving ? "Saving…" : "Save correction"}
        </Button>
      </div>
    </form>
  );
}

/**
 * SPR-08 sections of the trade page (flag on only): when the trade happened, which exact
 * version it is attributed to, planned versus actual, corrections and the history.
 */
export function TradeAttributionSection({ entry }: { entry: JournalEntry }) {
  const queryClient = useQueryClient();
  const attributionQuery = useQuery({
    queryKey: ["journal-attribution", entry.id],
    queryFn: () => journalAttributionService.attributionOf(entry.id),
  });
  const eventsQuery = useQuery({
    queryKey: ["journal-events", entry.id],
    queryFn: () => journalAttributionService.events(entry.id),
  });
  const strategyId = entry.strategyId ?? "";
  const strategyQuery = useQuery({
    queryKey: ["strategy", strategyId],
    queryFn: () => strategyService.get(strategyId),
    enabled: strategyId !== "",
  });
  const [pickedVersion, setPickedVersion] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [correcting, setCorrecting] = useState(false);

  const attribution = attributionQuery.data;
  if (attributionQuery.isLoading) return <Skeleton className="h-48 rounded-lg" />;
  if (attributionQuery.isError) {
    return (
      <p className="type-value text-destructive" role="alert">
        This trade's attribution could not be loaded. Reload to try again.
      </p>
    );
  }
  if (!attribution) return null;

  const versions = strategyQuery.data?.versions ?? [];
  const version = versions.find((v) => v.id === attribution.strategyVersionId);
  const selected = pickedVersion ?? attribution.strategyVersionId ?? "";

  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["journal-attribution", entry.id] }),
      queryClient.invalidateQueries({ queryKey: ["journal-events", entry.id] }),
      queryClient.invalidateQueries({ queryKey: ["journal-entry", entry.id] }),
      queryClient.invalidateQueries({ queryKey: ["strategy-attribution"] }),
    ]);
    await invalidateAfterJournalChange(queryClient);
  }

  async function saveAttribution(versionId: string) {
    setBusy(true);
    try {
      await journalAttributionService.setAttribution(
        entry.id,
        entry.strategyId ?? null,
        versionId === "" ? null : versionId,
      );
      toast.success(versionId === "" ? "Attribution removed." : "Trade attributed.");
      setPickedVersion(undefined);
      await refresh();
    } catch (error) {
      toast.error(explainWriteError(error as { message?: string; hint?: string; code?: string }));
    } finally {
      setBusy(false);
    }
  }

  const pva =
    version?.definition && attribution.strategyVersionId
      ? plannedVsActual(version.definition, {
          instrument: entry.instrument,
          direction: entry.direction,
          enteredAt: attribution.enteredAt,
          exitedAt: attribution.exitedAt,
          entryPrice: entry.entry,
          stopPrice: attribution.stopPrice,
          actualRiskPct: attribution.actualRiskPct,
        })
      : undefined;

  return (
    <ReportSection
      id="attribution"
      title="Attribution and plan"
      description="When the trade happened, the exact strategy version it was taken under, and how it compares with that version's rules."
    >
      <div className="flex flex-col gap-6">
        <div className="grid items-start gap-6 xl:grid-cols-2">
          <Frame title="Timing" bodyClassName="px-4 py-1">
            <FactList
              className="[&>div:last-child]:border-b-0"
              facts={[
                {
                  label: "Times read in",
                  value: attribution.timeZoneKind
                    ? describeZone(attribution.timeZoneKind, attribution.timeZone)
                    : "not recorded",
                  mono: false,
                },
                {
                  label: "Entry (as recorded)",
                  value: localWithOffset(
                    attribution.enteredLocal,
                    attribution.enteredOffsetSeconds,
                  ),
                },
                { label: "Entry (UTC)", value: utcText(attribution.enteredAt) },
                {
                  label: "Exit (as recorded)",
                  value: localWithOffset(attribution.exitedLocal, attribution.exitedOffsetSeconds),
                },
                { label: "Exit (UTC)", value: utcText(attribution.exitedAt) },
                {
                  label: "Risk taken",
                  value:
                    attribution.actualRiskPct === null
                      ? "not recorded"
                      : `${attribution.actualRiskPct}%`,
                },
                {
                  label: "Initial stop",
                  value:
                    attribution.stopPrice === null ? "not recorded" : String(attribution.stopPrice),
                },
              ]}
            />
          </Frame>
          <Frame title="Strategy version" meta={version ? `v${version.version}` : "not attributed"}>
            {entry.strategyId ? (
              <div className="flex flex-col gap-4">
                <VersionPicker
                  versions={versions}
                  enteredAt={attribution.enteredAt}
                  value={selected}
                  onChange={setPickedVersion}
                />
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    disabled={busy || selected === (attribution.strategyVersionId ?? "")}
                    onClick={() => void saveAttribution(selected)}
                  >
                    {selected === "" ? "Remove attribution" : "Save attribution"}
                  </Button>
                </div>
              </div>
            ) : (
              <p className="type-value text-on-surface-variant">
                This trade is logged as discretionary. Only a trade logged under a strategy can be
                attributed to one of its versions.
              </p>
            )}
          </Frame>
        </div>

        {pva && version ? (
          <PlannedVsActualPanel
            result={pva}
            versionLabel={`v${version.version}`}
            entryId={entry.id}
          />
        ) : attribution.strategyVersionId ? (
          <Skeleton className="h-32 rounded-lg" />
        ) : null}

        <Frame
          title="Correct this trade"
          meta="Saved changes are recorded with the previous values; nothing is overwritten silently."
        >
          {correcting ? (
            <CorrectionForm
              entry={entry}
              attribution={attribution}
              onSaved={async () => {
                setCorrecting(false);
                await refresh();
              }}
            />
          ) : (
            <Button variant="outline" size="sm" onClick={() => setCorrecting(true)}>
              Correct details
            </Button>
          )}
        </Frame>

        <Frame
          title="History"
          meta="Append-only. Kept after the trade is deleted, until your account is deleted."
        >
          {eventsQuery.isLoading ? (
            <Skeleton className="h-20 rounded-lg" />
          ) : eventsQuery.isError ? (
            <p className="type-value text-destructive" role="alert">
              This trade's history could not be loaded. Reload to try again.
            </p>
          ) : (
            <EventHistory events={eventsQuery.data ?? []} />
          )}
        </Frame>
      </div>
    </ReportSection>
  );
}
