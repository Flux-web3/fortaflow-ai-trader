import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FileUp,
  HardDrive,
  PlayCircle,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { Callout, PageHeader } from "@/components/ui/report";
import { Panel, PanelHeader, SectionLabel } from "@/components/ui/panel";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { count, dateTime, percent, ratio } from "@/lib/format";
import { strategyService } from "@/lib/services";
import { rulesOfVersion } from "@/lib/backtest/versionRules";
import { ACCOUNT_CURRENCIES, DEFAULT_ACCOUNT_CURRENCY } from "@/lib/backtest/instruments";
import type { MetricKey } from "@/lib/backtest/metricAudit";
import { metricText } from "@/lib/backtest/metricView";
import { sameInstrumentRef } from "@/lib/strategy/spec/instruments";
import { currentVersionRow, formatVersion } from "@/lib/strategy/versionLabel";
import { requireUserId } from "@/lib/supabase/client";
import { EntitlementDenied } from "@/lib/vie/entitlements";
import type { TimestampFormat } from "@/lib/vie/localImport";
import type { PriceSide, VolumeSemantics } from "@/lib/vie/events";
import { defineFxInstrument, fxPairSpec } from "@/lib/vie/fx";
import {
  deleteSavedDataset,
  initialiseWorkspace,
  listSavedDatasets,
  listSavedRuns,
  removeOldCopies,
  runSavedDatasetBacktest,
  verifySavedRun,
  stageUserFile,
} from "@/lib/vie/localDataService";
import type { DatasetRecord } from "@/lib/vie/researchStore";
import type { ImportProgress, ImportSummary, StagedImport } from "@/lib/vie/streamingImport";
import type { PersonalRunSummary } from "@/lib/vie/personalBacktest";
import type { UserRightsBasis } from "@/lib/vie/userSupplied";
import { declaredInstrument, INTERVAL_OPTIONS, intervalLabel } from "@/lib/vie/userInstrument";

export const Route = createFileRoute("/data")({
  head: () => ({
    meta: [
      { title: "Personal data — FortaFlow" },
      {
        name: "description",
        content:
          "Import your own price files, check their quality and backtest them on this device. Nothing is uploaded.",
      },
    ],
  }),
  component: PersonalData,
});

const BASIS_LABELS: Record<UserRightsBasis, string> = {
  owned: "I created or own this data",
  licensed: "I hold a licence that covers personal use",
  public_domain: "It is public domain / openly licensed",
  other_permission: "I have other written permission",
};

/** A user-facing sentence for any failure; entitlement denials name their reason. */
function explain(error: unknown): string {
  if (error instanceof EntitlementDenied) {
    return `This data source is not permitted for that operation (${error.decision.reason}).`;
  }
  return error instanceof Error && error.message ? error.message : "Something went wrong.";
}

function PersonalData() {
  const queryClient = useQueryClient();
  const workspace = useQuery({
    queryKey: ["personal-data", "workspace"],
    queryFn: initialiseWorkspace,
    retry: false,
  });
  const datasets = useQuery({
    queryKey: ["personal-data", "datasets"],
    queryFn: listSavedDatasets,
    enabled: workspace.isSuccess || workspace.isError,
    retry: false,
  });
  const [selected, setSelected] = useState<DatasetRecord | null>(null);

  return (
    <AppShell title="Personal data">
      <div className="flex flex-col gap-6">
        <PageHeader
          eyebrow={
            <>
              <ShieldCheck className="h-3.5 w-3.5" aria-hidden /> Stays on this device
            </>
          }
          title="Personal data"
          meta="Import your own price files and backtest on them in the browser."
        />
        <Callout title="Your files never leave this browser.">
          Files you import here stay <strong>in this browser on this device</strong>. They are not
          uploaded to FortaFlow, not shared with other users and not shown to anyone else. Use only
          data you are entitled to use for your own research. Server price data is separate: see{" "}
          <Link to="/backtests/new" className="text-primary hover:underline">
            New backtest
          </Link>
          .
        </Callout>

        <ImportPanel
          onSaved={async () => {
            await queryClient.invalidateQueries({ queryKey: ["personal-data"] });
          }}
        />

        <Panel>
          <PanelHeader
            title="Your datasets"
            subtitle="Saved on this device for your signed-in account only"
          />
          {datasets.isLoading ? (
            <p className="text-[13px] text-on-surface-variant">Loading…</p>
          ) : datasets.isError ? (
            <p role="alert" className="text-[13px] text-destructive">
              {explain(datasets.error)}
            </p>
          ) : !datasets.data?.length ? (
            <p className="text-[13px] text-on-surface-variant">
              No datasets yet. Import a CSV or FortaFlow JSON file above.
            </p>
          ) : (
            <ul className="flex flex-col divide-y divide-outline-variant">
              {datasets.data.map((d) => (
                <li key={d.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div className="min-w-0">
                    <p className="font-medium text-on-surface">
                      {d.instrumentId} · {intervalLabel(d.intervalMs)}
                    </p>
                    <p className="text-[12px] text-on-surface-variant">
                      {d.sourceName} · {count(d.quality.accepted)} usable of {count(d.barCount)}{" "}
                      bars · {d.quality.rejected} rejected ·{" "}
                      {d.quality.genuineGaps ?? d.quality.gaps} genuine gaps
                      {d.quality.expectedClosureGaps
                        ? ` · ${count(d.quality.expectedClosureGaps)} closure bars`
                        : ""}
                      {" · "}
                      {d.priceSide ?? "trade"} prices · imported {dateTime(d.importedAt)}
                    </p>
                  </div>
                  <div className="flex gap-2">
                    <Button size="sm" variant="outline" onClick={() => setSelected(d)}>
                      <PlayCircle className="mr-1 h-4 w-4" /> Backtest
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      aria-label={`Delete ${d.instrumentId} dataset`}
                      onClick={async () => {
                        try {
                          await deleteSavedDataset(d.id);
                          if (selected?.id === d.id) setSelected(null);
                          await queryClient.invalidateQueries({ queryKey: ["personal-data"] });
                          toast.success("Dataset deleted from this device");
                        } catch (error) {
                          toast.error(explain(error));
                        }
                      }}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        {selected && <BacktestPanel key={selected.id} dataset={selected} />}
        <RunHistory />
        <StoragePanel status={workspace.data ?? null} error={workspace.error} />
      </div>
    </AppShell>
  );
}

function ImportPanel({ onSaved }: { onSaved: () => Promise<void> }) {
  const fileInput = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [market, setMarket] = useState<"crypto" | "fx">("crypto");
  const [pair, setPair] = useState("EURUSD");
  const [priceSide, setPriceSide] = useState<PriceSide>("bid");
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const abort = useRef<AbortController | null>(null);
  const [venue, setVenue] = useState<"binance" | "bybit" | "okx">("binance");
  const [productType, setProductType] = useState<"spot" | "linear_perpetual">("spot");
  const [symbol, setSymbol] = useState("BTCUSDT");
  const [baseAsset, setBaseAsset] = useState("BTC");
  const [quoteAsset, setQuoteAsset] = useState("USDT");
  const [interval, setInterval] = useState<string>("1h");
  const [format, setFormat] = useState<"ohlcv_csv_v1" | "vie_candles_json_v1">("ohlcv_csv_v1");
  const [timestampFormat, setTimestampFormat] = useState<TimestampFormat>("unix_ms");
  const [volumeSemantics, setVolumeSemantics] = useState<VolumeSemantics>("traded");
  const [sourceName, setSourceName] = useState("");
  const [basis, setBasis] = useState<UserRightsBasis>("owned");
  const [permissionReference, setPermissionReference] = useState("");
  const [acknowledged, setAcknowledged] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<ImportSummary | null>(null);
  const staged = useRef<StagedImport | null>(null);

  // A staged import that is never saved is discarded (and recovered if the page closes).
  useEffect(() => () => void staged.current?.discard().catch(() => undefined), []);
  async function discardStaged() {
    const s = staged.current;
    staged.current = null;
    setPreview(null);
    if (s) await s.discard().catch(() => undefined);
  }

  const needsReference = basis === "licensed" || basis === "other_permission";

  async function validate() {
    setError(null);
    await discardStaged();
    if (!file) return setError("Choose a file first.");
    if (!sourceName.trim()) return setError("Name where this data comes from.");
    if (needsReference && !permissionReference.trim()) {
      return setError("Reference the licence or permission you rely on.");
    }
    if (!acknowledged) return setError("Confirm the rights statement before importing.");
    setBusy(true);
    abort.current = new AbortController();
    setProgress(null);
    try {
      const intervalMs = INTERVAL_OPTIONS.find((o) => o.value === interval)?.ms ?? 3_600_000;
      const instrument =
        market === "fx"
          ? defineFxInstrument(pair.trim().toUpperCase())
          : declaredInstrument({ venue, productType, symbol, baseAsset, quoteAsset });
      const result = await stageUserFile(
        file,
        {
          format,
          instrument,
          intervalMs,
          priceSide: market === "fx" ? priceSide : "trade",
          ...(format === "ohlcv_csv_v1" ? { timestampFormat, volumeSemantics } : {}),
          attestation: {
            id: globalThis.crypto.randomUUID(),
            sourceName: sourceName.trim(),
            basis,
            ...(needsReference ? { permissionReference: permissionReference.trim() } : {}),
            acknowledgedAt: new Date().toISOString(),
            statementVersion: "local-personal-data-v1",
            acknowledged: true,
          },
        },
        { signal: abort.current.signal, onProgress: setProgress },
      );
      staged.current = result;
      setPreview(result.summary);
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
      abort.current = null;
    }
  }

  async function save() {
    const s = staged.current;
    if (!s) return;
    setBusy(true);
    try {
      await s.commit();
      staged.current = null;
      toast.success("Dataset saved on this device");
      setPreview(null);
      setFile(null);
      await onSaved();
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Panel>
      <PanelHeader
        title="Import a price file"
        subtitle="CSV with a header row (timestamp, open, high, low, close, volume) or FortaFlow candles JSON"
      />
      <input
        ref={fileInput}
        type="file"
        accept=".csv,.json,text/csv,application/json"
        className="hidden"
        onChange={(event) => {
          setFile(event.target.files?.[0] ?? null);
          void discardStaged();
          event.target.value = "";
        }}
      />
      <div className="flex flex-col gap-5">
        <div className="flex flex-wrap items-center gap-3">
          <Button variant="outline" onClick={() => fileInput.current?.click()}>
            <FileUp className="mr-1 h-4 w-4" /> {file ? "Choose another file" : "Choose file"}
          </Button>
          {file && (
            <span className="text-[13px] text-on-surface-variant">
              {file.name} · {count(file.size)} bytes
            </span>
          )}
        </div>

        <SectionLabel>Instrument</SectionLabel>
        <div className="grid gap-4 sm:grid-cols-3">
          <Choice
            id="market"
            label="Market"
            value={market}
            onChange={(v) => {
              const m = v as typeof market;
              setMarket(m);
              setVolumeSemantics(m === "fx" ? "quoted_size" : "traded");
            }}
            options={[
              ["crypto", "Crypto (exchange)"],
              ["fx", "FX spot (OTC)"],
            ]}
          />
          {market === "fx" ? (
            <>
              <Field
                id="pair"
                label="Currency pair (e.g. EURUSD)"
                value={pair}
                onChange={setPair}
              />
              <Choice
                id="side"
                label="Prices are"
                value={priceSide}
                onChange={(v) => setPriceSide(v as PriceSide)}
                options={[
                  ["bid", "Bid"],
                  ["ask", "Ask"],
                  ["mid", "Mid"],
                ]}
              />
              <FxPairHint pair={pair} />
            </>
          ) : (
            <>
              <Choice
                id="venue"
                label="Venue"
                value={venue}
                onChange={(v) => setVenue(v as typeof venue)}
                options={[
                  ["binance", "Binance"],
                  ["bybit", "Bybit"],
                  ["okx", "OKX"],
                ]}
              />
              <Choice
                id="product"
                label="Product"
                value={productType}
                onChange={(v) => setProductType(v as typeof productType)}
                options={[
                  ["spot", "Spot"],
                  ["linear_perpetual", "Linear perpetual"],
                ]}
              />
              <Field id="symbol" label="Venue symbol" value={symbol} onChange={setSymbol} />
              <Field id="base" label="Base asset" value={baseAsset} onChange={setBaseAsset} />
              <Field id="quote" label="Quote asset" value={quoteAsset} onChange={setQuoteAsset} />
            </>
          )}
          <Choice
            id="interval-shared"
            label="Bar interval"
            value={interval}
            onChange={setInterval}
            options={INTERVAL_OPTIONS.map((o) => [o.value, o.label])}
          />
        </div>

        <SectionLabel>File format</SectionLabel>
        <div className="grid gap-4 sm:grid-cols-3">
          <Choice
            id="format"
            label="Format"
            value={format}
            onChange={(v) => setFormat(v as typeof format)}
            options={[
              ["ohlcv_csv_v1", "OHLCV CSV"],
              ["vie_candles_json_v1", "FortaFlow candles JSON"],
            ]}
          />
          {format === "ohlcv_csv_v1" && (
            <>
              <Choice
                id="timestamps"
                label="Timestamps"
                value={timestampFormat}
                onChange={(v) => setTimestampFormat(v as TimestampFormat)}
                options={[
                  ["unix_ms", "Unix milliseconds"],
                  ["unix_us", "Unix microseconds"],
                  ["iso8601", "ISO-8601 with timezone"],
                ]}
              />
              <Choice
                id="volume"
                label="Volume column means"
                value={volumeSemantics}
                onChange={(v) => setVolumeSemantics(v as VolumeSemantics)}
                options={[
                  ...(market === "crypto" ? [["traded", "Traded volume"] as const] : []),
                  ["quoted_size", "Quoted size (not trades)"],
                  ["tick_volume", "Tick volume (price updates)"],
                  ["none", "No volume"],
                ]}
              />
            </>
          )}
        </div>

        <SectionLabel>Your right to use it</SectionLabel>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            id="source"
            label="Where the data comes from"
            value={sourceName}
            onChange={setSourceName}
          />
          <Choice
            id="basis"
            label="Basis"
            value={basis}
            onChange={(v) => setBasis(v as UserRightsBasis)}
            options={Object.entries(BASIS_LABELS) as [string, string][]}
          />
          {needsReference && (
            <Field
              id="reference"
              label="Licence or permission reference"
              value={permissionReference}
              onChange={setPermissionReference}
            />
          )}
        </div>
        <div className="flex items-start gap-2">
          <Checkbox
            id="ack"
            checked={acknowledged}
            onCheckedChange={(v) => setAcknowledged(v === true)}
          />
          <Label htmlFor="ack" className="text-[13px] font-normal leading-snug">
            I confirm I may use this file for my own personal research and backtesting. It stays on
            this device and grants no commercial, sharing or redistribution rights.
          </Label>
        </div>

        {error && (
          <p role="alert" className="flex items-center gap-2 text-[13px] text-destructive">
            <AlertTriangle className="h-4 w-4" /> {error}
          </p>
        )}
        <div>
          <Button onClick={validate} disabled={busy}>
            {busy && !preview ? "Validating…" : "Validate file"}
          </Button>
          {busy && abort.current && (
            <Button variant="ghost" className="ml-2" onClick={() => abort.current?.abort()}>
              Cancel
            </Button>
          )}
          {busy && progress && (
            <span role="status" className="ml-3 text-[13px] text-on-surface-variant">
              {PHASE_LABEL[progress.phase]} · {Math.floor(progress.percent)}% ·{" "}
              {count(progress.rows)} rows checked
              {progress.rejected ? ` · ${count(progress.rejected)} rejected` : ""}
            </span>
          )}
        </div>

        {preview && (
          <ImportReport result={preview} busy={busy} onSave={save} onDiscard={discardStaged} />
        )}
      </div>
    </Panel>
  );
}

function ImportReport({
  result,
  busy,
  onSave,
  onDiscard,
}: {
  result: ImportSummary;
  busy: boolean;
  onSave: () => void;
  onDiscard: () => void;
}) {
  const stats: [string, string][] = [
    ["Rows read", count(result.rows)],
    ["Usable bars", count(result.accepted)],
    ["Rejected rows", count(result.rejectedCount)],
    ["Duplicates", count(result.duplicates)],
    ["Out of order", count(result.outOfOrder)],
    ["Genuine gaps", count(result.genuineGaps) + (result.gapsCapped ? "+" : "")],
    ["Market closures (expected)", count(result.expectedClosureGaps)],
    ["Prices", result.priceSide],
    ["Unfinished bars", count(result.notFinal)],
  ];
  const reasons = Object.entries(result.reasonCounts).sort((a, b) => b[1] - a[1]);
  return (
    <div className="flex flex-col gap-4 rounded-lg border border-outline-variant p-4">
      <p className="flex items-center gap-2 font-medium text-on-surface">
        {result.canBacktest ? (
          <CheckCircle2 className="h-4 w-4 text-primary" />
        ) : (
          <AlertTriangle className="h-4 w-4 text-destructive" />
        )}
        Validation report — {result.fileName}
      </p>
      <p className="text-[12px] text-on-surface-variant">
        Checked and held in a temporary area on this device. It is not a dataset until you save it;
        discarding (or leaving the page) deletes it.
      </p>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {stats.map(([k, v]) => (
          <div key={k}>
            <dt className="text-[12px] text-on-surface-variant">{k}</dt>
            <dd className="font-medium text-on-surface">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="break-all text-[12px] text-on-surface-variant">
        SHA-256 {result.fileSha256} (a fingerprint of this exact file, not proof of its source)
      </p>
      {!result.volumeIsTraded && (
        <p className="text-[13px] text-on-surface-variant">
          Volume is not traded volume, so volume-based strategy rules will not see it.
        </p>
      )}
      {result.rejectedCount > 0 && (
        <div>
          <p className="mb-1 text-[13px] font-medium text-on-surface">
            Rows to fix (showing {Math.min(20, result.rejectedSample.length)} of{" "}
            {count(result.rejectedCount)})
          </p>
          <ul className="text-[12px] text-on-surface-variant">
            {result.rejectedSample.slice(0, 20).map((r) => (
              <li key={r.line}>
                Line {r.line}: {r.reason}
              </li>
            ))}
          </ul>
          {reasons.length > 1 && (
            <ul
              className="mt-2 text-[12px] text-on-surface-variant"
              aria-label="Rejections by reason"
            >
              {reasons.slice(0, 8).map(([reason, n]) => (
                <li key={reason}>
                  {count(n)} × {reason}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {!result.canBacktest && (
        <p className="text-[13px] text-destructive">
          This file cannot be backtested as it stands. Fix the rows above and import it again.
        </p>
      )}
      <div className="flex gap-2">
        <Button onClick={onSave} disabled={busy || !result.storageAllowed}>
          <Database className="mr-1 h-4 w-4" /> Save to this device
        </Button>
        <Button variant="ghost" onClick={onDiscard} disabled={busy}>
          Discard
        </Button>
      </div>
    </div>
  );
}

function toUtcMs(date: string, endOfDay: boolean): number | undefined {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return undefined;
  const t = Date.parse(`${date}T00:00:00Z`);
  return Number.isFinite(t) ? t + (endOfDay ? 86_400_000 - 1 : 0) : undefined;
}

function BacktestPanel({ dataset }: { dataset: DatasetRecord }) {
  const queryClient = useQueryClient();
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const strategies = useQuery({
    queryKey: ["strategies", "list"],
    queryFn: () => strategyService.list(),
  });
  const [strategyId, setStrategyId] = useState("");
  const [capital, setCapital] = useState("10000");
  const [risk, setRisk] = useState("1");
  const [accountCurrency, setAccountCurrency] = useState<string>(DEFAULT_ACCOUNT_CURRENCY);
  const [accountChosen, setAccountChosen] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [run, setRun] = useState<PersonalRunSummary | null>(null);

  async function start() {
    setError(null);
    if (!strategies.data?.some((s) => s.id === strategyId)) return setError("Choose a strategy.");
    setRunning(true);
    try {
      // Replay the strategy's current SAVED version (its stored definition), never the
      // live row: the run is then reproducible from the snapshot it names (FFB-006).
      const full = await strategyService.get(strategyId);
      const current = full ? currentVersionRow(full) : null;
      if (!full || !current?.ok || !current.row.definition) {
        setError(
          "This strategy has no saved version to replay. Save it once, then run the backtest.",
        );
        return;
      }
      const definition = current.row.definition;
      // A staged strategy reads one pair across its timeframes (AC-002.21 / AC-006.10):
      // running it on another instrument's bars would test something nobody wrote.
      if (
        definition.workflow &&
        definition.instruments.length &&
        !definition.instruments.some((i) => sameInstrumentRef(i, dataset.instrumentId))
      ) {
        setError(
          `This staged strategy is for ${definition.instruments.join(", ")}, but this dataset is ` +
            `${dataset.instrumentId}. Every stage must read the same pair, so the run was not started.`,
        );
        return;
      }
      const strategy = {
        ...rulesOfVersion(definition),
        id: full.id,
        version: current.row.version,
        ...(current.row.id ? { versionId: current.row.id } : {}),
        versionConfirmed: Boolean(current.row.confirmation),
        timeframe: definition.timeframe,
      };
      const fromMs = toUtcMs(from, false);
      const toMs = toUtcMs(to, true);
      const summary = await runSavedDatasetBacktest({
        datasetId: dataset.id,
        strategy,
        initialCapital: Number(capital),
        riskPerTradePct: Number(risk),
        account: { currency: accountCurrency, currencySource: accountChosen ? "user" : "default" },
        ...(fromMs !== undefined || toMs !== undefined
          ? {
              range: {
                ...(fromMs !== undefined ? { fromMs } : {}),
                ...(toMs !== undefined ? { toMs } : {}),
              },
            }
          : {}),
      });
      setRun(summary);
      await queryClient.invalidateQueries({ queryKey: ["personal-data", "runs"] });
      toast.success("Personal backtest complete");
    } catch (e) {
      setError(explain(e));
    } finally {
      setRunning(false);
    }
  }

  return (
    <Panel>
      <PanelHeader
        title={`Backtest ${dataset.instrumentId}`}
        subtitle="Runs in your browser on the bars saved above; results stay on this device"
      />
      <div className="grid gap-4 sm:grid-cols-3">
        <Choice
          id="strategy"
          label="Strategy"
          value={strategyId}
          onChange={setStrategyId}
          placeholder={strategies.isLoading ? "Loading…" : "Choose a strategy"}
          options={(strategies.data ?? []).map((s) => [
            s.id,
            `${s.name} (${formatVersion(s.version)})`,
          ])}
        />
        <Field
          id="capital"
          label="Starting capital"
          value={capital}
          onChange={setCapital}
          inputMode="decimal"
        />
        <Field
          id="risk"
          label="Risk per trade (%)"
          value={risk}
          onChange={setRisk}
          inputMode="decimal"
        />
        <Choice
          id="accountCurrency"
          label="Account currency"
          value={accountCurrency}
          onChange={(v) => {
            setAccountCurrency(v);
            setAccountChosen(true);
          }}
          placeholder="USD"
          options={ACCOUNT_CURRENCIES.map((c) => [c, c])}
        />
        <Field id="from" label="From (UTC date, optional)" value={from} onChange={setFrom} />
        <Field id="to" label="To (UTC date, optional)" value={to} onChange={setTo} />
      </div>
      <p className="mt-2 text-[12px] text-on-surface-variant">
        {count(dataset.barCount)} bars stored
        {dataset.firstOpenMs !== null && dataset.lastOpenMs !== null
          ? ` · ${new Date(dataset.firstOpenMs).toISOString().slice(0, 10)} → ${new Date(dataset.lastOpenMs).toISOString().slice(0, 10)}`
          : ""}
        . Bars are read in batches for the chosen range only.
      </p>
      {error && (
        <p role="alert" className="mt-3 flex items-center gap-2 text-[13px] text-destructive">
          <AlertTriangle className="h-4 w-4" /> {error}
        </p>
      )}
      <div className="mt-4">
        <Button onClick={start} disabled={running}>
          <PlayCircle className="mr-1 h-4 w-4" /> {running ? "Running…" : "Run personal backtest"}
        </Button>
      </div>
      {run && <RunResult run={run} />}
    </Panel>
  );
}

/** FFB-007: replay a stored personal run from its retained dataset and compare. */
function VerifyRun({ run }: { run: PersonalRunSummary }) {
  const p = run.provenance;
  const [state, setState] = useState<{ state: string; detail: string } | null>(null);
  const [busy, setBusy] = useState(false);
  if (!p.manifest) return null;
  async function verify() {
    setBusy(true);
    try {
      const full = p.strategyId ? await strategyService.get(p.strategyId) : undefined;
      const row = full?.versions.find((v) => v.id === p.strategyVersionId);
      if (!full || !row?.definition || !row.id) {
        setState({
          state: "unverifiable",
          detail: "The strategy version this run used is no longer available.",
        });
        return;
      }
      setState(
        await verifySavedRun(run, {
          ...rulesOfVersion(row.definition),
          id: full.id,
          version: row.version,
          versionId: row.id,
          versionConfirmed: Boolean(row.confirmation),
          timeframe: row.definition.timeframe,
        }),
      );
    } catch (e) {
      setState({ state: "unverifiable", detail: explain(e) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-col gap-2">
      <Button size="sm" variant="outline" onClick={verify} disabled={busy} className="self-start">
        {busy ? "Verifying…" : "Verify reproducibility"}
      </Button>
      {state ? (
        <p
          data-testid="run-verification"
          data-state={state.state}
          className="text-[12px] text-on-surface-variant"
        >
          <span className="font-semibold text-on-surface">
            {state.state === "identical"
              ? "Reproduced exactly."
              : state.state === "data-changed"
                ? "The dataset changed since this run."
                : state.state === "result-differs"
                  ? "Same data, different result."
                  : "Could not verify."}
          </span>{" "}
          {state.detail}
        </p>
      ) : null}
    </div>
  );
}

function RunResult({ run }: { run: PersonalRunSummary }) {
  const m = run.metrics;
  const p = run.provenance;
  const sizing = p.records?.sizing;
  // FFB-012: shown through the run's metric audit, so an undefined metric reads "n/a".
  const audit = p.records?.metricAudit;
  const show = (key: MetricKey, formatted: string) =>
    audit ? metricText(audit, key, formatted).text : formatted;
  const cells: [string, string][] = [
    ["Trades", count(run.trades)],
    ["Net return", show("netReturnPct", percent(m.netReturnPct, { sign: true }))],
    ["Win rate", show("winRate", percent(m.winRate))],
    ["Profit factor", show("profitFactor", ratio(m.profitFactor))],
    ["Max drawdown", show("maxDrawdownPct", percent(m.maxDrawdownPct))],
    ["Sharpe", show("sharpe", ratio(m.sharpe))],
  ];
  return (
    <div className="mt-5 flex flex-col gap-3 rounded-lg border border-outline-variant p-4">
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        {cells.map(([k, v]) => (
          <div key={k}>
            <dt className="text-[12px] text-on-surface-variant">{k}</dt>
            <dd className="font-medium text-on-surface">{v}</dd>
          </div>
        ))}
      </dl>
      {sizing ? (
        <p data-testid="personal-sizing" className="text-[12px] text-on-surface-variant">
          {sizing.mode === "contract"
            ? `Sized from the ${sizing.contract?.specVersion} contract in ${sizing.accountCurrency} (${sizing.accountCurrencySource === "user" ? "your choice" : "default"}).`
            : `Money is indicative: ${sizing.reasons.join(" ")}`}{" "}
          {p.manifest?.disclosure}
        </p>
      ) : null}
      <VerifyRun run={run} />
      <details className="text-[12px] text-on-surface-variant">
        <summary className="cursor-pointer text-on-surface">Run provenance</summary>
        <ul className="mt-2 flex flex-col gap-1 break-all">
          <li>
            Dataset {p.datasetId} · {p.instrumentId} · {intervalLabel(p.intervalMs)}
          </li>
          <li>
            Source: {p.sourceName} ({p.sourceKind})
          </li>
          <li>
            Entitlement: {p.entitlementId} ({p.entitlementStatus})
          </li>
          <li>
            Bars {count(p.bars)} · excluded {p.excluded.flagged + p.excluded.notFinal} · gaps{" "}
            {p.gaps}
          </li>
          <li>
            Period {p.periodStart} → {p.periodEnd}
          </li>
          <li>Input digest {p.inputDigest}</li>
          {p.manifest ? (
            <li>
              Input fingerprint ({p.manifest.input.version}) {p.manifest.input.hex} · engine{" "}
              {p.manifest.versions.engine} · {p.manifest.versions.costModel} ·{" "}
              {p.manifest.versions.fillModel} · {p.manifest.versions.instrumentRegistry}
            </li>
          ) : null}
          {p.range && (
            <li>
              Range {p.range.fromMs !== null ? new Date(p.range.fromMs).toISOString() : "start"} →{" "}
              {p.range.toMs !== null ? new Date(p.range.toMs).toISOString() : "end"} of{" "}
              {count(p.datasetBars ?? 0)} stored bars
            </li>
          )}
          {p.executionAssumptions && (
            <li>
              Execution: {p.market} · {p.priceSide} prices · {p.executionAssumptions.assetClass}
              {" · "}pip {p.executionAssumptions.pipSize} · spread {p.executionAssumptions.spread} ·
              slippage {p.executionAssumptions.slippage} · commission{" "}
              {p.executionAssumptions.commissionRate} · engine {p.engineVersion}
            </li>
          )}
          {p.executionAssumptions?.notModelled.map((n) => (
            <li key={n}>Not modelled: {n}</li>
          ))}
          {p.fileSha256 && <li>File SHA-256 {p.fileSha256}</li>}
          {p.attribution.map((a) => (
            <li key={a}>Attribution: {a}</li>
          ))}
        </ul>
      </details>
    </div>
  );
}

function RunHistory() {
  const history = useQuery({
    queryKey: ["personal-data", "runs"],
    queryFn: () => listSavedRuns(20),
    retry: false,
  });
  if (!history.data?.length) return null;
  return (
    <Panel>
      <PanelHeader
        title="Recent personal runs"
        subtitle="Metrics and provenance only, kept on this device"
      />
      <ul className="flex flex-col divide-y divide-outline-variant text-[13px]">
        {history.data.slice(0, 10).map((r) => (
          <li key={r.provenance.runId} className="flex flex-wrap justify-between gap-2 py-2">
            <span className="text-on-surface">
              {r.provenance.strategyName} on {r.provenance.instrumentId}
            </span>
            <span className="text-on-surface-variant">
              {count(r.trades)} trades · {percent(r.metrics.netReturnPct, { sign: true })} ·{" "}
              {dateTime(r.provenance.ranAt)}
            </span>
          </li>
        ))}
      </ul>
    </Panel>
  );
}

const PHASE_LABEL: Record<ImportProgress["phase"], string> = {
  preflight: "Checking",
  reading: "Reading and validating",
  staged: "Ready to review",
  committing: "Saving",
  complete: "Saved",
};

function mb(bytes: number | null): string {
  return bytes === null ? "unknown" : `${(bytes / 1e6).toFixed(1)} MB`;
}

function StoragePanel({
  status,
  error,
}: {
  status: Awaited<ReturnType<typeof initialiseWorkspace>> | null;
  error: unknown;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  if (error) {
    return (
      <Panel>
        <p role="alert" className="text-[13px] text-destructive">
          {explain(error)}
        </p>
      </Panel>
    );
  }
  if (!status) return null;
  const m = status.migration;
  return (
    <Panel>
      <PanelHeader
        title="Storage on this device"
        subtitle="Browser storage for this site, shared by every account that signs in here"
      />
      <div className="flex flex-col gap-2 text-[13px] text-on-surface-variant" id="storage-status">
        <p className="flex items-center gap-2">
          <HardDrive className="h-4 w-4" /> Used {mb(status.usage)} of {mb(status.quota)} available
          to this site ·{" "}
          {status.persisted
            ? "persistent storage granted (the browser may still clear it if you ask it to)"
            : "not persistent: the browser may clear it under storage pressure"}
        </p>
        <p>
          Not encrypted and not a security boundary: anyone using this browser profile can read it
          with developer tools. Keep your original files.
        </p>
        {status.recoveredImports > 0 && (
          <p>
            Cleaned up {status.recoveredImports} unfinished import
            {status.recoveredImports === 1 ? "" : "s"} from an earlier visit; nothing from them was
            saved.
          </p>
        )}
        {m && m.status !== "no_legacy_data" && (
          <div id="migration-status">
            <p>
              Earlier saved data: {m.migrated.length} migrated, {m.alreadyPresent.length} already
              present, {m.runsMigrated} runs moved
              {m.quarantined.length
                ? `, ${m.quarantined.length} could not be migrated and were left untouched`
                : ""}
              .
            </p>
            {m.quarantined.length > 0 && (
              <ul className="text-[12px]">
                {m.quarantined.slice(0, 10).map((q) => (
                  <li key={q.legacyId}>
                    {q.legacyId}: {q.reason}
                  </li>
                ))}
              </ul>
            )}
            {m.migrated.length + m.alreadyPresent.length > 0 && (
              <Button
                size="sm"
                variant="outline"
                className="mt-2"
                disabled={busy}
                onClick={async () => {
                  setBusy(true);
                  try {
                    const out = await removeOldCopies();
                    toast.success(
                      `Removed ${out.removed.length} verified old cop${out.removed.length === 1 ? "y" : "ies"}`,
                    );
                    await queryClient.invalidateQueries({ queryKey: ["personal-data"] });
                  } catch (e) {
                    toast.error(explain(e));
                  } finally {
                    setBusy(false);
                  }
                }}
              >
                Remove verified old copies
              </Button>
            )}
          </div>
        )}
      </div>
    </Panel>
  );
}

function Field({
  id,
  label,
  value,
  onChange,
  inputMode,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  inputMode?: "decimal";
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        {...(inputMode ? { inputMode } : {})}
      />
    </div>
  );
}

function Choice({
  id,
  label,
  value,
  onChange,
  options,
  placeholder,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (v: string) => void;
  options: readonly (readonly [string, string])[];
  placeholder?: string;
}) {
  return (
    <div className="flex flex-col gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select value={value} onValueChange={onChange}>
        <SelectTrigger id={id}>
          <SelectValue {...(placeholder ? { placeholder } : {})} />
        </SelectTrigger>
        <SelectContent>
          {options.map(([v, l]) => (
            <SelectItem key={v} value={v}>
              {l}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

/** Pip convention and class for the typed pair, or why it is not a canonical pair. */
function FxPairHint({ pair }: { pair: string }) {
  let text: string;
  try {
    const spec = fxPairSpec(pair.trim().toUpperCase());
    text = `${spec.display} · ${spec.class} · pip ${spec.pipSize} · ${spec.priceDecimals} decimals · week closes Fri 17:00 New York`;
  } catch (e) {
    text = e instanceof Error ? e.message : "Not a valid pair";
  }
  return <p className="self-end text-[12px] text-on-surface-variant">{text}</p>;
}
