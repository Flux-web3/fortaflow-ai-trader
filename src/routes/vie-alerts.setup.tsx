import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type FormEvent } from "react";
import { ListPlus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader } from "@/components/ui/panel";
import { Callout, EmptyState } from "@/components/ui/report";
import { Field } from "@/components/ui/form-section";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { NativeSelect } from "@/components/strategy/v1/fields";
import { QueryError, Section, VieAlertsNav } from "@/components/vieAlerts/shared";
import { vieAlertService } from "@/lib/services/vieAlertService";
import { vieAlertsRouteGuard } from "@/lib/vieAlerts/flag";
import {
  type AlertProduct,
  type AlertRule,
  type AlertTimeframe,
  type AlertVenue,
  minuteOfDay,
  minutesLabel,
  parseMinuteOfDay,
  PRODUCT_OPTIONS,
  productLabel,
  SYMBOL_HINTS,
  TIMEFRAME_OPTIONS,
  validateItem,
  validateRule,
  VENUE_OPTIONS,
  venueLabel,
  type Watchlist,
} from "@/lib/vieAlerts/model";

export const Route = createFileRoute("/vie-alerts/setup")({
  // Off unless VITE_VIE_ALERTS_UI_ENABLED=true: a plain "not found", and no query runs.
  beforeLoad: () => vieAlertsRouteGuard(),
  head: () => ({
    meta: [
      { title: "Volume alert watchlists and rules — FortaFlow" },
      {
        name: "description",
        content: "Choose the crypto markets to watch and when unusual turnover should alert you.",
      },
    ],
  }),
  component: SetupPage,
});

const errorText = (e: unknown) => (e instanceof Error ? e.message : "Something went wrong.");

function AddInstrument({
  watchlist,
  onDone,
}: {
  watchlist: Watchlist;
  onDone: () => Promise<void>;
}) {
  const [venue, setVenue] = useState<AlertVenue>("binance");
  const [product, setProduct] = useState<AlertProduct>("spot");
  const [symbol, setSymbol] = useState("");
  const [base, setBase] = useState("");
  const [quote, setQuote] = useState("");
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const id = `wl-${watchlist.id}`;

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    const item = {
      venue,
      productType: product,
      venueSymbol: symbol.trim(),
      baseAsset: base.trim(),
      quoteAsset: quote.trim(),
    };
    const p = validateItem(item);
    setProblems(p);
    if (p.length) return;
    setBusy(true);
    try {
      await vieAlertService.addItem(watchlist.id, item);
      setSymbol("");
      setBase("");
      setQuote("");
      await onDone();
      toast.success(`Added ${venueLabel(venue)} ${item.venueSymbol}`);
    } catch (e) {
      setProblems([errorText(e)]);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={submit}
      className="flex flex-col gap-3 border-t border-outline-variant pt-4"
      aria-label={`Add an instrument to ${watchlist.name}`}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Venue" labelId={`${id}-venue`}>
          <Segmented
            options={[...VENUE_OPTIONS]}
            value={venue}
            onChange={setVenue}
            labelledBy={`${id}-venue`}
          />
        </Field>
        <Field label="Product" labelId={`${id}-product`}>
          <Segmented
            options={[...PRODUCT_OPTIONS]}
            value={product}
            onChange={setProduct}
            labelledBy={`${id}-product`}
          />
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <Field
          label="Venue symbol"
          htmlFor={`${id}-symbol`}
          hint={`Exactly as ${venueLabel(venue)} publishes it, e.g. ${SYMBOL_HINTS[venue][product]}`}
        >
          <Input
            id={`${id}-symbol`}
            value={symbol}
            onChange={(e) => setSymbol(e.target.value.toUpperCase())}
            autoComplete="off"
          />
        </Field>
        <Field label="Base asset" htmlFor={`${id}-base`}>
          <Input
            id={`${id}-base`}
            value={base}
            onChange={(e) => setBase(e.target.value.toUpperCase())}
            placeholder="BTC"
            autoComplete="off"
          />
        </Field>
        <Field label="Quote asset" htmlFor={`${id}-quote`}>
          <Input
            id={`${id}-quote`}
            value={quote}
            onChange={(e) => setQuote(e.target.value.toUpperCase())}
            placeholder="USDT"
            autoComplete="off"
          />
        </Field>
      </div>
      {problems.length ? (
        <Callout tone="danger" role="alert" title="The instrument was not added.">
          <ul className="list-disc pl-5">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Callout>
      ) : null}
      <Button type="submit" size="sm" variant="outline" className="w-fit" disabled={busy}>
        <ListPlus className="h-4 w-4" /> Add instrument
      </Button>
    </form>
  );
}

const emptyRule = {
  id: undefined as string | undefined,
  name: "",
  watchlistId: "",
  timeframe: "5m" as AlertTimeframe,
  minMultiple: "",
  minVenues: "1",
  cooldownMinutes: "",
  expiryMinutes: "",
  quietStart: "",
  quietEnd: "",
};

function RuleForm({
  watchlists,
  initial,
  onDone,
  onCancel,
}: {
  watchlists: Watchlist[];
  initial: typeof emptyRule;
  onDone: () => Promise<void>;
  onCancel?: () => void;
}) {
  const [f, setF] = useState(initial);
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof emptyRule) => (v: string) => setF((x) => ({ ...x, [k]: v }));

  async function submit(ev: FormEvent) {
    ev.preventDefault();
    const parsed = {
      name: f.name,
      watchlistId: f.watchlistId,
      minMultiple: Number(f.minMultiple),
      minVenues: Number(f.minVenues),
      cooldownMinutes: Number(f.cooldownMinutes),
      expiryMinutes: Number(f.expiryMinutes),
      quietStart: f.quietStart,
      quietEnd: f.quietEnd,
    };
    const p = validateRule({
      ...parsed,
      minMultiple: f.minMultiple.trim() ? parsed.minMultiple : NaN,
      cooldownMinutes: f.cooldownMinutes.trim() ? parsed.cooldownMinutes : NaN,
      expiryMinutes: f.expiryMinutes.trim() ? parsed.expiryMinutes : NaN,
    });
    setProblems(p);
    if (p.length) return;
    setBusy(true);
    try {
      await vieAlertService.saveRule({
        id: f.id,
        name: parsed.name,
        watchlistId: parsed.watchlistId,
        timeframe: f.timeframe,
        minMultiple: parsed.minMultiple,
        minVenues: parsed.minVenues,
        cooldownMinutes: parsed.cooldownMinutes,
        expiryMinutes: parsed.expiryMinutes,
        quietStartMinute: f.quietStart.trim() ? parseMinuteOfDay(f.quietStart) : null,
        quietEndMinute: f.quietEnd.trim() ? parseMinuteOfDay(f.quietEnd) : null,
      });
      if (!f.id) setF(emptyRule);
      await onDone();
      toast.success(f.id ? "Rule saved" : "Rule created");
    } catch (e) {
      setProblems([errorText(e)]);
    } finally {
      setBusy(false);
    }
  }

  const fid = f.id ?? "new";
  return (
    <form
      onSubmit={submit}
      className="flex flex-col gap-4"
      aria-label={f.id ? `Edit rule ${initial.name}` : "New alert rule"}
    >
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Rule name" htmlFor={`rule-${fid}-name`} required>
          <Input
            id={`rule-${fid}-name`}
            value={f.name}
            onChange={(e) => set("name")(e.target.value)}
            maxLength={80}
          />
        </Field>
        <Field label="Watchlist" htmlFor={`rule-${fid}-watchlist`} required>
          <NativeSelect
            id={`rule-${fid}-watchlist`}
            value={f.watchlistId}
            options={watchlists.map((w) => ({
              value: w.id,
              label: `${w.name} (${w.items.length})`,
            }))}
            onChange={set("watchlistId")}
            placeholder="Choose a watchlist"
          />
        </Field>
      </div>
      <Field label="Window" labelId={`rule-${fid}-tf`}>
        <Segmented
          options={TIMEFRAME_OPTIONS.map((t) => ({ value: t, label: t }))}
          value={f.timeframe}
          onChange={(v) => setF((x) => ({ ...x, timeframe: v }))}
          labelledBy={`rule-${fid}-tf`}
        />
      </Field>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Field
          label="Multiple of the 7-day average"
          htmlFor={`rule-${fid}-mult`}
          required
          hint="Your choice. FortaFlow has no approved default threshold."
        >
          <Input
            id={`rule-${fid}-mult`}
            inputMode="decimal"
            value={f.minMultiple}
            onChange={(e) => set("minMultiple")(e.target.value)}
            placeholder="e.g. 3"
          />
        </Field>
        <Field
          label="Venues that must qualify"
          htmlFor={`rule-${fid}-venues`}
          hint="Counted separately, never summed."
        >
          <NativeSelect
            id={`rule-${fid}-venues`}
            value={f.minVenues}
            options={[
              { value: "1", label: "1" },
              { value: "2", label: "2" },
              { value: "3", label: "3" },
            ]}
            onChange={set("minVenues")}
          />
        </Field>
        <Field
          label="Cooldown (minutes)"
          htmlFor={`rule-${fid}-cool`}
          required
          hint="Quiet period after an alert ends."
        >
          <Input
            id={`rule-${fid}-cool`}
            inputMode="numeric"
            value={f.cooldownMinutes}
            onChange={(e) => set("cooldownMinutes")(e.target.value)}
          />
        </Field>
        <Field
          label="Expiry (minutes)"
          htmlFor={`rule-${fid}-exp`}
          required
          hint="Closes if no further window qualifies."
        >
          <Input
            id={`rule-${fid}-exp`}
            inputMode="numeric"
            value={f.expiryMinutes}
            onChange={(e) => set("expiryMinutes")(e.target.value)}
          />
        </Field>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field
          label="Quiet hours start (UTC, optional)"
          htmlFor={`rule-${fid}-qs`}
          hint="HH:MM. Alerts are still recorded, just not delivered."
        >
          <Input
            id={`rule-${fid}-qs`}
            value={f.quietStart}
            onChange={(e) => set("quietStart")(e.target.value)}
            placeholder="22:00"
          />
        </Field>
        <Field label="Quiet hours end (UTC, optional)" htmlFor={`rule-${fid}-qe`}>
          <Input
            id={`rule-${fid}-qe`}
            value={f.quietEnd}
            onChange={(e) => set("quietEnd")(e.target.value)}
            placeholder="06:00"
          />
        </Field>
      </div>
      <p className="type-meta text-on-surface-variant">Delivery: in-app only.</p>
      {problems.length ? (
        <Callout tone="danger" role="alert" title="The rule was not saved.">
          <ul className="list-disc pl-5">
            {problems.map((p) => (
              <li key={p}>{p}</li>
            ))}
          </ul>
        </Callout>
      ) : null}
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy}>
          {f.id ? "Save rule" : "Create rule"}
        </Button>
        {onCancel ? (
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
    </form>
  );
}

const ruleToForm = (r: AlertRule): typeof emptyRule => ({
  id: r.id,
  name: r.name,
  watchlistId: r.watchlistId,
  timeframe: r.timeframe,
  minMultiple: String(r.minMultiple),
  minVenues: String(r.minVenues),
  cooldownMinutes: String(r.cooldownMinutes),
  expiryMinutes: String(r.expiryMinutes),
  quietStart: minuteOfDay(r.quietStartMinute),
  quietEnd: minuteOfDay(r.quietEndMinute),
});

function SetupPage() {
  const qc = useQueryClient();
  const watchlists = useQuery({
    queryKey: ["vie-alerts", "watchlists"],
    queryFn: () => vieAlertService.listWatchlists(),
  });
  const rules = useQuery({
    queryKey: ["vie-alerts", "rules"],
    queryFn: () => vieAlertService.listRules(),
  });
  const [newName, setNewName] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["vie-alerts"] });
  };

  async function act(what: () => Promise<unknown>, ok: string) {
    try {
      await what();
      await refresh();
      toast.success(ok);
    } catch (e) {
      toast.error(errorText(e));
    }
  }

  async function createWatchlist(ev: FormEvent) {
    ev.preventDefault();
    const name = newName.trim();
    if (!name) {
      toast.error("Give the watchlist a name.");
      return;
    }
    await act(() => vieAlertService.createWatchlist(name), `Watchlist "${name}" created`);
    setNewName("");
  }

  const loading = watchlists.isLoading || rules.isLoading;
  const error = watchlists.error ?? rules.error;
  const lists = watchlists.data ?? [];
  const nameOf = new Map(lists.map((w) => [w.id, w.name]));

  return (
    <AppShell title="Volume alerts">
      <div className="flex flex-col gap-6">
        <VieAlertsNav />
        <Callout tone="info" title="Crypto markets only.">
          Binance, Bybit and OKX spot and linear perpetuals. Spot and perpetual of the same pair are
          separate markets, and each venue is measured on its own. FX and metals are not part of
          volume alerts.
        </Callout>
        {loading ? (
          <Skeleton className="h-80 rounded-lg" aria-label="Loading watchlists and rules" />
        ) : error ? (
          <QueryError error={error} what="your watchlists and rules" />
        ) : (
          <>
            <Section
              title="Watchlists"
              subtitle="The instruments a rule watches. Instruments of the same pair and product are grouped into one market."
            >
              <form
                onSubmit={createWatchlist}
                className="flex max-w-md items-end gap-2"
                aria-label="New watchlist"
              >
                <Field label="New watchlist" htmlFor="new-watchlist" className="flex-1">
                  <Input
                    id="new-watchlist"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    maxLength={80}
                    placeholder="Majors"
                  />
                </Field>
                <Button type="submit" size="sm">
                  Create
                </Button>
              </form>
              {lists.length ? (
                <div className="grid gap-4 xl:grid-cols-2">
                  {lists.map((w) => (
                    <Panel key={w.id} className="flex flex-col gap-3">
                      <PanelHeader
                        title={w.name}
                        subtitle={`${w.items.length} instrument${w.items.length === 1 ? "" : "s"}`}
                        action={
                          <Button
                            size="sm"
                            variant="ghost"
                            aria-label={`Delete watchlist ${w.name}`}
                            onClick={() => {
                              if (
                                window.confirm(
                                  `Delete "${w.name}"? Its instruments, the rules on it and their alert history are deleted too.`,
                                )
                              )
                                void act(
                                  () => vieAlertService.deleteWatchlist(w.id),
                                  "Watchlist deleted",
                                );
                            }}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        }
                      />
                      {w.items.length ? (
                        <ul
                          className="flex flex-col gap-1.5"
                          aria-label={`Instruments in ${w.name}`}
                        >
                          {w.items.map((it) => (
                            <li
                              key={it.id}
                              className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2"
                            >
                              <span className="min-w-0 truncate type-value">
                                <span className="text-on-surface">{venueLabel(it.venue)}</span>{" "}
                                <span className="text-on-surface-variant">
                                  {productLabel(it.productType)}
                                </span>{" "}
                                <span className="data-mono">{it.venueSymbol}</span>
                              </span>
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label={`Remove ${venueLabel(it.venue)} ${it.venueSymbol} from ${w.name}`}
                                onClick={() =>
                                  void act(
                                    () => vieAlertService.removeItem(it.id),
                                    "Instrument removed",
                                  )
                                }
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="type-value text-on-surface-variant">No instruments yet.</p>
                      )}
                      <AddInstrument watchlist={w} onDone={refresh} />
                    </Panel>
                  ))}
                </div>
              ) : (
                <EmptyState title="No watchlists yet">
                  Create one above, then add the instruments to watch.
                </EmptyState>
              )}
            </Section>

            <Section
              title="Alert rules"
              subtitle="When a market on a watchlist should alert you. Editing a rule that changes evaluation gives it a new version."
            >
              {(rules.data ?? []).length ? (
                <ul className="flex flex-col gap-3" aria-label="Alert rules">
                  {(rules.data ?? []).map((r) => (
                    <li key={r.id}>
                      <Panel className="flex flex-col gap-3">
                        {editing === r.id ? (
                          <RuleForm
                            watchlists={lists}
                            initial={ruleToForm(r)}
                            onDone={async () => (setEditing(null), refresh())}
                            onCancel={() => setEditing(null)}
                          />
                        ) : (
                          <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
                            <div className="min-w-0">
                              <p className="type-section-title text-on-surface">
                                {r.name}{" "}
                                <span className="type-meta text-on-surface-variant">
                                  v{r.version}
                                </span>
                              </p>
                              <p className="type-meta text-on-surface-variant">
                                {nameOf.get(r.watchlistId) ?? "Watchlist"} · {r.timeframe} · at
                                least {r.minMultiple}× on {r.minVenues} venue
                                {r.minVenues === 1 ? "" : "s"} · cooldown{" "}
                                {minutesLabel(r.cooldownMinutes)} · expiry{" "}
                                {minutesLabel(r.expiryMinutes)}
                                {r.quietStartMinute !== null
                                  ? ` · quiet ${minuteOfDay(r.quietStartMinute)}–${minuteOfDay(r.quietEndMinute)} UTC`
                                  : ""}
                              </p>
                            </div>
                            <div className="flex items-center gap-2">
                              <label className="flex items-center gap-2 type-meta text-on-surface-variant">
                                <Switch
                                  checked={r.enabled}
                                  aria-label={`${r.enabled ? "Turn off" : "Turn on"} ${r.name}`}
                                  onCheckedChange={(v) =>
                                    void act(
                                      () => vieAlertService.setRuleEnabled(r.id, v),
                                      v ? "Rule on" : "Rule off",
                                    )
                                  }
                                />
                                {r.enabled ? "On" : "Off"}
                              </label>
                              <Button size="sm" variant="outline" onClick={() => setEditing(r.id)}>
                                Edit
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                aria-label={`Delete rule ${r.name}`}
                                onClick={() => {
                                  if (window.confirm(`Delete "${r.name}" and its alert history?`))
                                    void act(
                                      () => vieAlertService.deleteRule(r.id),
                                      "Rule deleted",
                                    );
                                }}
                              >
                                <Trash2 className="h-4 w-4" />
                              </Button>
                            </div>
                          </div>
                        )}
                      </Panel>
                    </li>
                  ))}
                </ul>
              ) : null}
              <Panel>
                <PanelHeader title="New rule" />
                <div className="pt-4">
                  {lists.length ? (
                    <RuleForm watchlists={lists} initial={emptyRule} onDone={refresh} />
                  ) : (
                    <p className="type-value text-on-surface-variant">Create a watchlist first.</p>
                  )}
                </div>
              </Panel>
            </Section>
          </>
        )}
      </div>
    </AppShell>
  );
}
