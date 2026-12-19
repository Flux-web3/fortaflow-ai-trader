import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Link2, Plug, RefreshCw, ShieldCheck, TriangleAlert, Unplug } from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/layout/AppShell";
import { PageHeader } from "@/components/ui/report";
import { Panel, PanelHeader, SectionLabel } from "@/components/ui/panel";
import { StatusPill, type StatusTone } from "@/components/ui/status-pill";
import { StatRow } from "@/components/ui/metric-card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { IntegrationsSection } from "@/components/integrations/IntegrationsSection";
import { ProviderAccountPanel } from "@/components/providers/ProviderAccountPanel";
import {
  brokerService,
  connectablePlatforms,
  isConnectablePlatform,
  platformLabels,
} from "@/lib/services";
import { currency, dateTime, toneFor } from "@/lib/format";
import {
  allSpent,
  dueForRetry,
  PENDING_SYNC_POLL_MS,
  prunePendingAttempts,
} from "@/lib/broker/pendingRetry";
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

/**
 * Ties a greyed-out chip to the sentence that explains it. A dimmed control with no stated
 * reason is a dead end, and dimming is invisible to anyone not reading the pixels.
 *
 * Two ids because there are two unrelated reasons a chip can be dark, and one sentence
 * covering both would be wrong about whichever chip it was not describing. cTrader is the
 * case that forced the split: it is a platform FortaFlow supports, dimmed because this
 * deployment has no cTrader credentials, and it used to be dimmed with no description at
 * all — the only note on the page was wired to the product-level refusal, so a trader saw
 * cTrader greyed out directly above a sentence calling cTrader supported.
 */
const unsupportedNoteId = "platform-unsupported-note";
const unconfiguredNoteId = "platform-unconfigured-note";

/**
 * Derived from `connectablePlatforms` rather than written out, so the sentence on screen
 * cannot drift from what `brokerService.connectMt` will actually accept.
 */
const unsupportedLabels = platforms
  .filter((option) => !isConnectablePlatform(option))
  .map((option) => platformLabels[option]);

/** Where cTrader sends the user back to. Must match the app's registered redirect URI. */
const ctraderRedirect = () => `${window.location.origin}/accounts/callback`;

/**
 * Re-invokes `sync` for connections stuck on `pending`, quietly, until they resolve.
 *
 * WHY THIS IS NOT A MUTATION
 * A mutation would hand the page an `isPending` a card could render, an `error` a toast
 * could pick up, and an entry in devtools that reads like something the trader did. None
 * of that is wanted. The trader did not ask for this call and must not be told about it:
 * the whole of its UI is the "Starting up" pill already on the card, and the only thing it
 * changes is how long that pill stays there.
 *
 * WHY THE REJECTION IS SWALLOWED
 * "Still connecting" is the *expected* answer here, not a failure — but `brokerService`
 * has to raise it, because 202 is a success status to supabase-js and the sentence in the
 * body would otherwise be returned as data. So the rejection this discards is, in the
 * normal case, the server working exactly as designed. Nothing is lost by ignoring it: a
 * genuine failure moves the row to `error` with a `lastError`, and the card renders that
 * on its own from the next read.
 *
 * @param connections the read model. Anything not `pending` is left alone — `syncing`
 *   already has a worker on it, and `connected`, `error` and `disconnected` are settled.
 * @param isBusy the trader's own Sync now or Disconnect, by connection id. Their click
 *   owns the connection while it runs: two syncs against one account double the provider
 *   requests and can interleave writes, and theirs is the one with a toast attached.
 * @param onResolved run after an attempt that actually returned something, so the pill and
 *   the trade list catch up. Not run for a 202, which changed nothing worth re-reading.
 */
function usePendingSyncRetry(options: {
  connections: BrokerConnection[] | undefined;
  isBusy: (connectionId: string) => boolean;
  onResolved: () => void;
}) {
  // Read through a ref rather than closed over, because both callbacks are fresh closures
  // on every render and an effect that depended on them would tear down and rebuild the
  // interval on every keystroke in the connect form above — restarting the cadence each
  // time, so a pending connection would be re-asked either far faster than every 20s or,
  // while the trader kept typing, never.
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });

  const attempts = useRef(new Map<string, number>());
  const inFlight = useRef(new Set<string>());

  // The interval's handle. Held in a ref rather than a local because `tick` has to be able
  // to stop the interval that runs it, and the handle does not exist yet at the point where
  // `tick` is written.
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);

  // An in-flight request cannot be cancelled, so unmounting has to be recorded rather than
  // relied upon: without this the last attempt of a page the trader has navigated away
  // from would still invalidate its queries.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Joined into a string rather than kept as an array so the effect below re-runs when
  // *which* connections are pending changes, and not merely because a poll handed back a
  // new array with the same ids in it.
  const pendingKey = (options.connections ?? [])
    .filter((connection) => connection.status === "pending")
    .map((connection) => connection.id)
    .join(",");

  useEffect(() => {
    const ids = pendingKey === "" ? [] : pendingKey.split(",");

    // Runs before the early return, so it also runs on the change to an empty set — which
    // is the case that matters. See `prunePendingAttempts`: pruning only while some other
    // connection happened to still be pending would let a row that goes back to `pending`
    // inherit an exhausted budget and never be asked again.
    prunePendingAttempts(attempts.current, ids);
    if (!ids.length) return;

    const tick = () => {
      // Not a hidden tab's problem: nobody is watching the pill this exists to change, and
      // the provider charges for the request either way. Skipping the tick rather than
      // clearing the interval is the whole of the pause — no request leaves while the
      // document is hidden, and the next tick after it comes back does the work. Tearing
      // the timer down and rebuilding it on `visibilitychange` would also let a trader
      // burn the entire budget in seconds by alt-tabbing repeatedly.
      if (document.visibilityState !== "visible") return;

      // Every pending connection has spent its budget, so no later tick can do anything
      // either. Stop rather than run an empty one for as long as the page stays open.
      if (allSpent(ids, attempts.current)) {
        clearInterval(timer.current);
        return;
      }

      for (const id of dueForRetry(ids, {
        attempts: attempts.current,
        inFlight: inFlight.current,
        isBusy: latest.current.isBusy,
      })) {
        attempts.current.set(id, (attempts.current.get(id) ?? 0) + 1);
        inFlight.current.add(id);
        void brokerService
          .sync(id)
          .then(() => {
            if (mounted.current) latest.current.onResolved();
          })
          .catch(() => {
            // Silent by design — see the note above this hook. The rejection expected here
            // is the 202 that says the terminal is still starting up.
          })
          .finally(() => {
            inFlight.current.delete(id);
          });
      }
    };

    // No attempt on mount. `connect-mt` already tried once on the server and it was that
    // attempt's 202 which put the row in `pending`, so asking again immediately would
    // spend a request on an answer we are already holding.
    timer.current = setInterval(tick, PENDING_SYNC_POLL_MS);
    return () => clearInterval(timer.current);
  }, [pendingKey]);
}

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

  // The other half of the poll above. That query re-reads a `pending` row; this re-asks the
  // question that would change it. Given `busy` so a background attempt never races the
  // trader's own Sync now, and `refresh` so a connection that finally comes up updates the
  // pill and the trade list the same way a manual sync does.
  usePendingSyncRetry({
    connections: connections.data,
    isBusy: (connectionId) => busy === connectionId,
    onResolved: () => void refresh(),
  });

  /**
   * Three platforms, three different ways in, and MT5 no longer shares one with MT4.
   *
   * MT5 is served by the native connector: the trader installs a small program on the
   * Windows machine their terminal already runs on, and it pushes to the `connector`
   * Edge Function. There is no credential for this page to collect — no login, no
   * investor password, no server name — because the connector reads a terminal the
   * trader logged into themselves. So the MT5 branch below is a doorway into
   * `/accounts/connect`, which owns that flow, and not a form.
   *
   * Until this split, `isMt` was `platform !== "ctrader"` and MT5 fell into the MT4
   * credential form, which submits to `brokerService.connectMt` → the legacy `broker`
   * function → MetaApi. That is the obsolete path: MetaApi refuses on this deployment
   * ("To allow trading account deployment please top up your account"), so selecting
   * MT5 — the chip this page defaults to — could only ever produce a connection stuck
   * on NEEDS ATTENTION. The native flow was already built, deployed and reachable from
   * `IntegrationsSection` above; nothing on the MetaTrader half of the page pointed at
   * it.
   */
  const isMt5 = platform === "mt5";
  const isMt = platform === "mt4";
  const formReady = form.login.trim() && form.password && form.server.trim();

  /**
   * Whether this deployment holds the secrets a platform needs. Separate question from
   * whether FortaFlow supports the platform at all, and `providers` cannot answer the
   * second one — its single `mt` flag covers MetaTrader as a whole and cannot tell MT4
   * from MT5.
   *
   * MT5 answers `true` unconditionally, and that is the point of the connector rather
   * than an exemption from a check. `providers.mt` reports whether `METAAPI_TOKEN` is
   * set, and MT5 no longer goes anywhere near MetaApi — its descriptor declares
   * `serverSecrets: []`, so there is no environment variable an operator could forget
   * that would stop it working. Leaving it on the `mt` flag would have dimmed the chip
   * for the wrong reason the moment MetaApi is retired, which is the direction this
   * deployment is going.
   *
   * An unresolved query counts as provisioned on purpose. Defaulting to "not set up"
   * would dim every chip for as long as the request takes and then blame a configuration
   * problem we had not finished asking about.
   */
  const isProvisioned = (option: BrokerPlatform) => {
    if (option === "mt5") return true;
    return option === "ctrader" ? providers.data?.ctrader !== false : providers.data?.mt !== false;
  };

  /**
   * The two halves of `connectablePlatforms`, split by what this deployment can actually
   * do today. Naming a platform as supported while its chip is dark is what the split
   * exists to prevent.
   *
   * MetaTrader used to be the trap here: one `mt` flag covered both platforms, so
   * retiring `METAAPI_TOKEN` would have darkened MT4 and MT5 together. It now only
   * governs MT4 — MT5 is provisioned by definition — so when MetaApi goes, the sentence
   * below stops naming MT4 and MT5 keeps working, which is the whole point of moving it
   * onto the connector.
   */
  const connectableLabels = connectablePlatforms
    .filter((option) => isProvisioned(option))
    .map((option) => platformLabels[option]);
  const unconfiguredLabels = connectablePlatforms
    .filter((option) => !isProvisioned(option))
    .map((option) => platformLabels[option]);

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
      // The platform and server are passed so the failure can be phrased about *this*
      // account rather than in the abstract — the same context `connect` supplies. Without
      // it a sync failure fell through to the provider's raw sentence, ids and all.
      const result = await brokerService.sync(connection.id, {
        platform: connection.platform,
        server: connection.server,
      });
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
      <div className="flex flex-col gap-6">
        <PageHeader
          eyebrow="Accounts"
          title="Connected accounts"
          meta="Read-only connections. FortaFlow reads your history and balances, and never places an order."
        />
        {/*
          Exchanges and brokers, above the MetaTrader and cTrader form rather than
          replacing it. The two systems are deliberately parallel: legacy connections
          keep their own service, tables and cards, and adding a provider here changes
          nothing about them.
        */}
        <IntegrationsSection />

        {/*
          §7's read surface, directly beneath the connections it describes. It replaces
          nothing and controls nothing: `IntegrationsSection` above still owns connecting,
          pairing and disconnecting, and this only reads — balance, equity, open positions
          and recent executions out of the `provider_*` tables the connector writes. It
          renders nothing until an account is actually synced, so the "you have not connected
          anything" message on a fresh install stays the one inside `IntegrationsSection`
          rather than becoming two of them.
        */}
        <ProviderAccountPanel />

        <Panel>
          <PanelHeader
            title="Connect a trading account"
            subtitle="MetaTrader and cTrader. FortaFlow reads your closed trades and account details. It never places orders."
          />

          <div className="mt-4 flex gap-2 overflow-x-auto">
            {platforms.map((option) => {
              // Two independent questions, and a chip is offered only when both answer yes.
              // `providers` reports what this *deployment* holds secrets for, and its single
              // `mt` flag cannot separate MT4 from MT5. `isConnectablePlatform` is the product
              // answer and does not vary by environment — which is what makes MT4 unavailable
              // even on a deployment that does hold the MetaTrader secrets.
              const provisioned = isProvisioned(option);
              const supported = isConnectablePlatform(option);
              const available = provisioned && supported;
              return (
                <button
                  key={option}
                  type="button"
                  onClick={() => setPlatform(option)}
                  // `opacity-50` alone left the chip fully clickable, so MT4 could be selected
                  // and the form filled in before `connectMt` refused it at submit. Disabling
                  // it is still only a courtesy — the service refuses independently.
                  disabled={!available}
                  // A disabled button leaves the tab order but stays in the accessibility
                  // tree, so this is what carries the reason to a screen reader. Whichever
                  // of the two sentences is actually about this chip: a missing deployment
                  // secret used to be treated as ops-only and left undescribed, which meant
                  // the cTrader chip announced itself as unavailable with no reason given.
                  aria-describedby={
                    !supported ? unsupportedNoteId : provisioned ? undefined : unconfiguredNoteId
                  }
                  aria-pressed={platform === option}
                  className={cn(
                    "inline-flex min-h-11 shrink-0 items-center rounded-full border px-4 type-meta transition-colors",
                    "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                    // Base surface unconditional and one rung above the Panel, so the
                    // selected branch can only override it, never delete it via twMerge.
                    "bg-surface-container-high",
                    platform === option
                      ? // Solid stroke, a further rung, and semibold — three carriers, so the
                        // chosen platform survives without colour vision (SC 1.4.1).
                        // `bg-primary/15` was a ~1.1:1 lift on this canvas: invisible.
                        "border-primary bg-surface-container-highest font-semibold text-on-surface"
                      : "border-outline-variant font-medium text-on-surface-variant hover:border-outline hover:text-on-surface",
                    // No hover promise on something that cannot be chosen.
                    !available && "cursor-not-allowed opacity-50 hover:border-outline-variant",
                  )}
                >
                  {platformLabels[option]}
                </button>
              );
            })}
          </div>

          {unsupportedLabels.length > 0 ? (
            <p id={unsupportedNoteId} className="mt-2 type-meta text-on-surface-variant">
              {unsupportedLabels.join(" and ")} cannot be connected yet
              {connectableLabels.length > 0
                ? ` — ${connectableLabels.join(" and ")} ${
                    connectableLabels.length === 1 ? "is" : "are"
                  } supported today.`
                : "."}
            </p>
          ) : null}

          {unconfiguredLabels.length > 0 ? (
            <p id={unconfiguredNoteId} className="mt-2 type-meta text-on-surface-variant">
              {unconfiguredLabels.join(" and ")} {unconfiguredLabels.length === 1 ? "is" : "are"}{" "}
              not set up on this FortaFlow deployment yet, so connecting would fail. Nothing you can
              fix from here.
            </p>
          ) : null}

          {isMt5 ? (
            /*
             * No form, deliberately. Everything the legacy path asked for here — login,
             * investor password, server — is information the connector already has by
             * being inside the terminal session, and asking for it again would be
             * collecting a credential we have no use for. The one thing MT5 needs from
             * this page is a way into the flow that mints a pairing code, which lives on
             * the connection's own page behind `/accounts/connect`.
             */
            <div className="mt-5 flex flex-col gap-4">
              <div className="flex items-start gap-2.5 rounded-lg border border-secondary bg-surface-container-high p-3.5">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-secondary" aria-hidden />
                <p className="type-meta text-on-surface-variant">
                  MetaTrader 5 connects through a small{" "}
                  <strong className="text-on-surface">connector you install</strong> on the Windows
                  computer your terminal already runs on. You log in to MetaTrader yourself, so your
                  broker password never leaves that computer and FortaFlow never sees it. The
                  connector only ever sends — it cannot place, change or cancel an order.
                </p>
              </div>
              <Button asChild className="self-start">
                <Link to="/accounts/connect" search={{ provider: "metatrader5" }}>
                  <Plug className="h-4 w-4" />
                  Set up MetaTrader 5
                </Link>
              </Button>
            </div>
          ) : isMt ? (
            <div className="mt-5 flex flex-col gap-4">
              <div className="flex items-start gap-2.5 rounded-lg border border-secondary bg-surface-container-high p-3.5">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-secondary" aria-hidden />
                <p className="type-meta text-on-surface-variant">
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
                  <p className="type-meta text-on-surface-variant">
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
                        // min-h-9 rather than min-h-11: this pair sits on one row with the
                        // submit Button, whose default is h-9, and a 44px pill beside a 36px
                        // button reads as a mistake. 36px still clears SC 2.5.8's 24px floor.
                        "inline-flex min-h-9 items-center rounded-full border px-3.5 type-meta transition-colors",
                        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                        "bg-surface-container-high",
                        isLive === live
                          ? "border-primary bg-surface-container-highest font-semibold text-on-surface"
                          : "border-outline-variant font-medium text-on-surface-variant hover:border-outline hover:text-on-surface",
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
              <div className="flex items-start gap-2.5 rounded-lg border border-secondary bg-surface-container-high p-3.5">
                <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-secondary" aria-hidden />
                <p className="type-meta text-on-surface-variant">
                  cTrader asks you to sign in on its own site — no password is typed here. FortaFlow
                  requests view-only access, so it can read your history and cannot place a trade.
                  If you open another cTrader account later, authorise again to add it — a grant
                  only covers the accounts you already had.
                </p>
              </div>
              <Button
                onClick={connectCtrader}
                // Reachable even while the chip is disabled: `providers` starts unresolved,
                // so the cTrader chip is briefly clickable before the answer arrives, and
                // the platform it selects then sticks. Without this guard the trader lands
                // on a live Authorise button that hands them to cTrader and fails on the
                // way back, with no credentials on this deployment to complete the grant.
                disabled={busy === "connect" || !isProvisioned("ctrader")}
                aria-describedby={isProvisioned("ctrader") ? undefined : unconfiguredNoteId}
                className="self-start"
              >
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
                      <h3 className="type-section-title truncate text-on-surface">
                        {connection.label ||
                          `${platformLabels[connection.platform]} ${connection.accountLogin}`}
                      </h3>
                      <p className="data-mono type-meta mt-1 truncate text-on-surface-variant">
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
                    <div className="mt-4 flex items-start gap-2.5 rounded-lg border border-warning bg-surface-container-high p-3">
                      <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
                      <p className="type-meta text-on-surface-variant">{connection.lastError}</p>
                    </div>
                  ) : null}

                  {confirming === connection.id ? (
                    <div
                      className="mt-4 rounded-lg border border-destructive bg-surface-container-high p-3.5"
                      role="alert"
                    >
                      <p className="type-value text-on-surface">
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
            <h3 className="type-section-title text-on-surface">No accounts connected yet</h3>
            <p className="type-value mx-auto mt-2 max-w-md text-balance text-on-surface-variant">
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
              <table className="type-value w-full min-w-[620px]">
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
                          // One rule for sign colour, in `format`, rather than three
                          // inline comparisons per table. `--success` and `--secondary`
                          // are the same mint in both themes, so this is a no-op visually.
                          // `currency(..., { sign: true })` keeps the +/- glyph, so the
                          // sign is never carried by colour alone (SC 1.4.1).
                          "data-mono px-5 py-2.5",
                          toneFor(trade.netPnl),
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
