import { createFileRoute } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Link2, Plug, RefreshCw, ShieldCheck, TriangleAlert, Unplug } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { Panel, PanelHeader, SectionLabel } from "@/components/ui/panel";
import { StatusPill, type StatusTone } from "@/components/ui/status-pill";
import { StatRow } from "@/components/ui/metric-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { IntegrationsSection } from "@/components/integrations/IntegrationsSection";
import { brokerService, platformLabels } from "@/lib/services";
import { currency, dateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { BrokerConnection, BrokerConnectionStatus, BrokerPlatform } from "@/lib/types";

export const Route = createFileRoute("/accounts/")({
  head: () => ({
    meta: [
      { title: "Connected accounts — FortaFlow" },
      {
        name: "description",
        content:
          "Connect a MetaTrader 4, MetaTrader 5 or cTrader account and FortaFlow pulls its trade history in automatically.",
      },
      { property: "og:title", content: "Connected accounts — FortaFlow" },
      {
        property: "og:description",
        content: "Sync your real trading history from MetaTrader or cTrader.",
      },
    ],
  }),
  component: AccountsPage,
});

/**
 * Connection status to a pill tone.
 *
 * `pending` is not an error and must not look like one: it is what a freshly
 * connected MetaTrader account says for the minute or so the provider takes to
 * start its terminal, and a red badge there would send people to support over
 * something that fixes itself.
 */
const statusPill: Record<BrokerConnectionStatus, { tone: StatusTone; label: string }> = {
  pending: { tone: "queued", label: "Starting up" },
  connected: { tone: "active", label: "Connected" },
  syncing: { tone: "running", label: "Syncing" },
  error: { tone: "failed", label: "Needs attention" },
  disconnected: { tone: "paused", label: "Disconnected" },
};

const platforms: BrokerPlatform[] = ["mt5", "mt4", "ctrader"];

/** Where cTrader sends the user back to. Must match the app's registered redirect URI. */
const ctraderRedirect = () => `${window.location.origin}/accounts/callback`;

function AccountsPage() {
  const queryClient = useQueryClient();
  const [platform, setPlatform] = useState<BrokerPlatform>("mt5");
  const [form, setForm] = useState({ login: "", password: "", server: "", label: "" });
  const [isLive, setIsLive] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);

  const providers = useQuery({
    queryKey: ["broker", "providers"],
    queryFn: () => brokerService.providers(),
    staleTime: 5 * 60 * 1000,
  });

  const connections = useQuery({
    queryKey: ["broker", "connections"],
    queryFn: () => brokerService.list(),
    // A connection sitting in 'pending' or 'syncing' is waiting on something
    // outside this browser, so the page checks back rather than making the user
    // reload to find out it finished.
    refetchInterval: (query) =>
      (query.state.data ?? []).some((c) => c.status === "pending" || c.status === "syncing")
        ? 15_000
        : false,
  });

  const trades = useQuery({
    queryKey: ["broker", "trades"],
    queryFn: () => brokerService.trades(undefined, 25),
    enabled: (connections.data?.length ?? 0) > 0,
  });

  const refresh = () =>
    Promise.all([
      queryClient.invalidateQueries({ queryKey: ["broker"] }),
      // The dashboard and analytics read from the journal, not from here, but a
      // freshly synced account changes what the account-level cards should say.
      queryClient.invalidateQueries({ queryKey: ["dashboard"] }),
    ]);

  const isMt = platform !== "ctrader";
  const formReady = form.login.trim() && form.password && form.server.trim();

  async function connectMt() {
    if (!formReady || busy) return;
    setBusy("connect");
    try {
      const result = await brokerService.connectMt({
        platform: platform as "mt4" | "mt5",
        login: form.login.trim(),
        password: form.password,
        server: form.server.trim(),
        label: form.label.trim(),
        isLive,
      });
      // The password is dropped from state the moment it is no longer needed. It
      // is never stored anywhere, and there is no reason for it to sit in a React
      // tree either.
      setForm({ login: "", password: "", server: "", label: "" });
      await refresh();
      toast.success(
        result.pending
          ? (result.message ?? "Account connected. It will finish starting up shortly.")
          : `Account connected — ${result.pulled ?? 0} trades pulled.`,
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not connect that account");
    } finally {
      setBusy(null);
    }
  }

  async function connectCtrader() {
    if (busy) return;
    setBusy("connect");
    try {
      window.location.href = await brokerService.ctraderAuthorizeUrl(ctraderRedirect());
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not start the cTrader sign-in");
      setBusy(null);
    }
  }

  async function sync(connection: BrokerConnection) {
    setBusy(connection.id);
    try {
      const result = await brokerService.sync(connection.id);
      await refresh();
      toast.success(`Synced — ${result.pulled ?? 0} trades read, ${result.total ?? 0} stored.`);
    } catch (error) {
      await refresh();
      toast.error(error instanceof Error ? error.message : "That sync did not finish");
    } finally {
      setBusy(null);
    }
  }

  async function disconnect(connection: BrokerConnection) {
    setBusy(connection.id);
    try {
      const { warning } = await brokerService.disconnect(connection.id);
      setConfirming(null);
      await refresh();
      if (warning) toast.warning(warning);
      else toast.success("Disconnected. Everything pulled from that account has been deleted.");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not disconnect that account");
    } finally {
      setBusy(null);
    }
  }

  return (
    <AppShell title="Connected accounts">
      <div className="flex flex-col gap-5">
        {/*
          Exchanges and brokers, above the MetaTrader and cTrader form rather than
          replacing it. The two systems are deliberately parallel: legacy connections
          keep their own service, tables and cards, and adding a provider here changes
          nothing about them.
        */}
        <IntegrationsSection />

        <Panel>
          <PanelHeader
            title="Connect a trading account"
            subtitle="MetaTrader and cTrader. FortaFlow reads your closed trades and account details. It never places orders."
          />

          <div className="mt-4 flex gap-2 overflow-x-auto">
            {platforms.map((option) => {
              const available =
                option === "ctrader"
                  ? providers.data?.ctrader !== false
                  : providers.data?.mt !== false;
              return (
                <button
                  key={option}
                  type="button"
                  onClick={() => setPlatform(option)}
                  aria-pressed={platform === option}
                  className={cn(
                    "shrink-0 rounded-full border px-3.5 py-1.5 text-[12px] font-medium transition-colors",
                    platform === option
                      ? "border-primary bg-primary/15 text-primary"
                      : "border-outline-variant bg-surface-container text-on-surface-variant hover:text-on-surface",
                    !available && "opacity-50",
                  )}
                >
                  {platformLabels[option]}
                </button>
              );
            })}
          </div>

          {isMt ? (
            <div className="mt-5 flex flex-col gap-4">
              <div className="flex items-start gap-2.5 rounded-lg border border-secondary/30 bg-secondary/5 p-3.5">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-secondary" />
                <p className="text-[12px] leading-relaxed text-on-surface-variant">
                  Use your <strong className="text-on-surface">investor password</strong> — the
                  read-only one. In MetaTrader it is under Tools → Options → Server, or your
                  broker's client area. It can read the account and cannot trade it.
                </p>
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mt-login">Account number</Label>
                  <Input
                    id="mt-login"
                    value={form.login}
                    onChange={(e) => setForm((f) => ({ ...f, login: e.target.value }))}
                    placeholder="1234567"
                    autoComplete="off"
                    inputMode="numeric"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mt-password">Investor password</Label>
                  <Input
                    id="mt-password"
                    type="password"
                    value={form.password}
                    onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))}
                    placeholder="••••••••"
                    autoComplete="off"
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mt-server">Server</Label>
                  <Input
                    id="mt-server"
                    value={form.server}
                    onChange={(e) => setForm((f) => ({ ...f, server: e.target.value }))}
                    placeholder="ICMarketsSC-Live12"
                    autoComplete="off"
                  />
                  <p className="text-[11px] text-on-surface-variant">
                    Exactly as MetaTrader shows it, including the part after the dash.
                  </p>
                </div>
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="mt-label">Name (optional)</Label>
                  <Input
                    id="mt-label"
                    value={form.label}
                    onChange={(e) => setForm((f) => ({ ...f, label: e.target.value }))}
                    placeholder="Main funded account"
                    autoComplete="off"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex gap-2">
                  {[true, false].map((live) => (
                    <button
                      key={String(live)}
                      type="button"
                      onClick={() => setIsLive(live)}
                      aria-pressed={isLive === live}
                      className={cn(
                        "rounded-full border px-3 py-1 text-[12px] font-medium transition-colors",
                        isLive === live
                          ? "border-primary bg-primary/15 text-primary"
                          : "border-outline-variant bg-surface-container text-on-surface-variant",
                      )}
                    >
                      {live ? "Live" : "Demo"}
                    </button>
                  ))}
                </div>
                <Button onClick={connectMt} disabled={!formReady || busy === "connect"}>
                  <Plug className="h-4 w-4" />
                  {busy === "connect" ? "Connecting…" : `Connect ${platformLabels[platform]}`}
                </Button>
              </div>
            </div>
          ) : (
            <div className="mt-5 flex flex-col gap-4">
              <div className="flex items-start gap-2.5 rounded-lg border border-secondary/30 bg-secondary/5 p-3.5">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-secondary" />
                <p className="text-[12px] leading-relaxed text-on-surface-variant">
                  cTrader asks you to sign in on its own site — no password is typed here. FortaFlow
                  requests view-only access, so it can read your history and cannot place a trade.
                  If you open another cTrader account later, authorise again to add it — a grant
                  only covers the accounts you already had.
                </p>
              </div>
              <Button onClick={connectCtrader} disabled={busy === "connect"} className="self-start">
                <Link2 className="h-4 w-4" />
                {busy === "connect" ? "Opening cTrader…" : "Authorise with cTrader"}
              </Button>
            </div>
          )}
        </Panel>

        {connections.isLoading ? (
          <div className="grid gap-4 lg:grid-cols-2">
            {Array.from({ length: 2 }).map((_, i) => (
              <Skeleton key={i} className="h-64 rounded-lg" />
            ))}
          </div>
        ) : connections.data?.length ? (
          <div className="grid gap-4 lg:grid-cols-2">
            {connections.data.map((connection) => {
              const pill = statusPill[connection.status];
              // The account's own denomination, not USD with a code stapled on the
              // end. `currency(12430.55)` renders "$12,430.55", so appending the code
              // produced "$12,430.55 EUR" — two currencies in one figure, of which
              // one was wrong.
              const money = (value: number | null) => {
                if (value === null) return "—";
                return connection.currency
                  ? currency(value, { code: connection.currency })
                  : currency(value);
              };

              return (
                <Panel key={connection.id} className="flex flex-col">
                  <div className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-3">
                    <div className="min-w-0">
                      <h3 className="truncate font-display text-base font-semibold text-on-surface">
                        {connection.label ||
                          `${platformLabels[connection.platform]} ${connection.accountLogin}`}
                      </h3>
                      <p className="data-mono mt-1 truncate text-[12px] text-on-surface-variant">
                        {platformLabels[connection.platform]} · {connection.accountLogin}
                        {connection.server ? ` · ${connection.server}` : ""} ·{" "}
                        {connection.isLive ? "Live" : "Demo"}
                      </p>
                    </div>
                    <StatusPill status={pill.tone} label={pill.label} />
                  </div>

                  <div className="mt-4 divide-y divide-outline-variant border-t border-outline-variant pt-1">
                    <StatRow label="Broker" value={connection.brokerName || "—"} />
                    <StatRow label="Balance" value={money(connection.balance)} />
                    <StatRow
                      label="Equity"
                      value={
                        connection.equity === null && connection.platform === "ctrader"
                          ? "Not reported"
                          : money(connection.equity)
                      }
                    />
                    <StatRow
                      label="Leverage"
                      value={connection.leverage ? `1:${connection.leverage}` : "—"}
                    />
                    <StatRow label="Trades stored" value={connection.syncedTrades} />
                    <StatRow
                      label="Last synced"
                      value={connection.lastSyncedAt ? dateTime(connection.lastSyncedAt) : "Never"}
                    />
                  </div>

                  {connection.lastError ? (
                    <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-warning/30 bg-warning/5 p-3">
                      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
                      <p className="text-[12px] leading-relaxed text-on-surface-variant">
                        {connection.lastError}
                      </p>
                    </div>
                  ) : null}

                  {confirming === connection.id ? (
                    <div className="mt-4 rounded-lg border border-destructive/30 bg-destructive/5 p-3.5">
                      <p className="text-[12px] leading-relaxed text-on-surface">
                        Disconnecting deletes the <strong>{connection.syncedTrades} trades</strong>{" "}
                        pulled from this account, along with FortaFlow's access to it. Your journal
                        entries are not touched. This cannot be undone.
                      </p>
                      <div className="mt-3 flex gap-2">
                        <Button
                          size="sm"
                          variant="destructive"
                          onClick={() => disconnect(connection)}
                          disabled={busy === connection.id}
                        >
                          {busy === connection.id ? "Disconnecting…" : "Yes, disconnect"}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setConfirming(null)}>
                          Keep it
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="mt-auto flex gap-2 border-t border-outline-variant pt-4">
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => sync(connection)}
                        disabled={busy === connection.id || connection.status === "syncing"}
                      >
                        <RefreshCw
                          className={cn(
                            "h-3.5 w-3.5",
                            (busy === connection.id || connection.status === "syncing") &&
                              "animate-spin",
                          )}
                        />
                        {busy === connection.id ? "Syncing…" : "Sync now"}
                      </Button>
                      <Button
                        size="sm"
                        variant="ghost"
                        className="text-on-surface-variant hover:text-destructive"
                        onClick={() => setConfirming(connection.id)}
                      >
                        <Unplug className="h-3.5 w-3.5" /> Disconnect
                      </Button>
                    </div>
                  )}
                </Panel>
              );
            })}
          </div>
        ) : (
          <Panel className="py-16 text-center">
            <h3 className="font-display text-lg font-semibold text-on-surface">
              No accounts connected yet
            </h3>
            <p className="mx-auto mt-2 max-w-md text-balance text-[13px] text-on-surface-variant">
              Connect MetaTrader or cTrader above and your closed trades appear here automatically —
              no more copying a statement into a spreadsheet.
            </p>
          </Panel>
        )}

        {trades.data?.length ? (
          <Panel padded={false}>
            <div className="p-5">
              <PanelHeader
                title="Recently pulled trades"
                subtitle="Read from your broker. A mirror of their records, not your journal."
              />
            </div>
            <div className="overflow-x-auto">
              <table className="w-full min-w-[620px] text-[13px]">
                <thead>
                  <tr className="border-b border-outline-variant text-left">
                    {["Closed", "Symbol", "Side", "Volume", "Gross", "Costs", "Net"].map((head) => (
                      <th key={head} className="px-5 py-2.5">
                        <SectionLabel>{head}</SectionLabel>
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {trades.data.map((trade) => (
                    <tr key={trade.id} className="border-b border-outline-variant last:border-0">
                      <td className="data-mono px-5 py-2.5 text-on-surface-variant">
                        {dateTime(trade.closedAt)}
                      </td>
                      <td className="px-5 py-2.5 text-on-surface">{trade.symbol || "—"}</td>
                      <td className="px-5 py-2.5 capitalize text-on-surface-variant">
                        {/* Deposits and withdrawals arrive in the same feed and have
                            no side; a dash is the truthful answer, not "long". */}
                        {trade.direction ?? "—"}
                      </td>
                      <td className="data-mono px-5 py-2.5 text-on-surface-variant">
                        {trade.volume ? trade.volume.toFixed(2) : "—"}
                      </td>
                      <td className="data-mono px-5 py-2.5 text-on-surface-variant">
                        {currency(trade.profit, { sign: true })}
                      </td>
                      <td className="data-mono px-5 py-2.5 text-on-surface-variant">
                        {currency(trade.commission + trade.swap, { sign: true })}
                      </td>
                      <td
                        className={cn(
                          "data-mono px-5 py-2.5",
                          trade.netPnl > 0 && "text-secondary",
                          trade.netPnl < 0 && "text-destructive",
                          trade.netPnl === 0 && "text-on-surface-variant",
                        )}
                      >
                        {currency(trade.netPnl, { sign: true })}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </Panel>
        ) : null}
      </div>
    </AppShell>
  );
}
