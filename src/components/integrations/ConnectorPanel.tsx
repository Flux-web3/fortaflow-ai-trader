import { useEffect, useState } from "react";
import { Check, Copy, Loader2, MonitorSmartphone, Plug, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Panel, PanelHeader, SectionLabel } from "@/components/ui/panel";
import { StatusPill } from "@/components/ui/status-pill";
import { deviceExplanation, devicePill } from "@/components/integrations/connectionCopy";
import {
  useConnections,
  useConnectorPairMutation,
  useConnectorRevokeMutation,
} from "@/components/integrations/queries";
import { newDeviceIds, pairingRemainingMs } from "@/lib/connector/pairing";
import { countdown, sinceLabel } from "@/lib/format";
import type { PublicConnection, PublicConnectorDevice } from "@/lib/types";

/**
 * Phase 4: pairing a MetaTrader connector, and managing the machines already paired.
 *
 * WHY THIS PANEL EXISTS AT ALL
 * MetaTrader is the one provider with no credential to collect. There is no read-only API
 * key a trader can issue from MT5, so the data cannot be pulled — a connector process runs
 * on the Windows machine beside their terminal and pushes. Pairing is how that process
 * proves which FortaFlow account it belongs to: this panel mints a short-lived code, the
 * trader types it into the connector once, and the connector exchanges it for a device
 * token it keeps. Everything else on the connection detail page describes a credential
 * FortaFlow holds; this describes one it hands out.
 *
 * WHY THE PANEL OWNS ITS OWN MUTATIONS AND TOASTS
 * Elsewhere on this page the route owns the mutations. Here the mint has to be owned by the
 * component that displays it, because the response is a live credential and the guarantee
 * worth having is that it dies when the panel unmounts — `useConnectorPairMutation` sets
 * `gcTime: 0` for exactly that, and a route-owned mutation would outlive the panel inside
 * the route's own lifetime. `mutation.data` is then the single owner of the code: there is
 * no `useState` copy of it anywhere below, and `mutation.reset()` is what clears it.
 *
 * WHY THERE IS NO REVEAL-TO-SHOW STEP
 * The code is on screen because the trader pressed a button one second ago asking for it,
 * and it stops working in ten minutes. A blur they have to click through would add a step
 * without protecting anything — the threat a reveal defends against is a secret sitting
 * visible on a page the trader did not ask for it on, which is not this. Minting again is
 * the recovery path for a code seen by the wrong person, and it invalidates the old one.
 */
export function ConnectorPanel({ connection }: { connection: PublicConnection }) {
  const devices = connection.connector?.devices ?? [];

  const pair = useConnectorPairMutation();
  const revoke = useConnectorRevokeMutation();

  /**
   * The browser clock, re-read once a second while a code is live.
   *
   * State rather than a ref because the countdown has to re-render, and re-read rather
   * than decremented because a decremented counter drifts: a backgrounded tab whose timer
   * fires late would keep counting from where it left off and show time on a code the
   * server had already dropped. `pairingRemainingMs` recomputes from `expiresAt` and the
   * receipt instant every tick, so a late tick shows the truth instead of an accumulated
   * lie.
   */
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  /**
   * The device ids that existed when the trader asked for a code.
   *
   * Null when nobody is waiting. Snapshotted before the mint rather than derived from the
   * list length, because a trader who retires an old machine and pairs a new one in the
   * same sitting leaves the count unchanged — see `newDeviceIds`.
   */
  const [waitingFrom, setWaitingFrom] = useState<string[] | null>(null);
  const [confirming, setConfirming] = useState<PublicConnectorDevice | null>(null);

  const minted = pair.data ?? null;
  const remainingMs = minted === null ? 0 : pairingRemainingMs({ ...minted, nowMs });
  const codeLive = minted !== null && remainingMs > 0;

  // A code that ran out is not a code. Keep the panel honest about that even though the
  // request that would fail is the connector's rather than this browser's.
  const expired = minted !== null && remainingMs === 0;

  /**
   * The machines that turned up while we were waiting.
   *
   * Derived rather than stored so it cannot go stale against a refetch that has already
   * landed.
   */
  const paired = waitingFrom === null ? [] : newDeviceIds(waitingFrom, devices);

  /*
   * While a code is live, re-read the connections list every few seconds.
   *
   * This is a second observer of a query the route is already reading, which is the point:
   * the panel contributes the interval and the route's copy of the data updates with it.
   * The normal rule cannot cover this — the connection is `connected` and nothing is
   * `syncing` while a trader waits, so a newly paired machine would not appear until a
   * reload.
   */
  useConnections({ pollForDevices: codeLive });

  // One second per tick, chained rather than an interval so it stops the moment the code
  // does and never has to be cleared from two places.
  useEffect(() => {
    if (!codeLive) return;
    const timer = setTimeout(() => setNowMs(Date.now()), 1_000);
    return () => clearTimeout(timer);
  }, [codeLive, nowMs]);

  // "Copied" is a transient confirmation, not a state of the code.
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 4_000);
    return () => clearTimeout(timer);
  }, [copied]);

  /*
   * A machine paired. Drop the code and say so.
   *
   * The code has been redeemed, so continuing to display it would be showing a credential
   * that no longer works — and `reset()` also stops the poll, because `codeLive` is derived
   * from `pair.data`.
   */
  useEffect(() => {
    if (paired.length === 0) return;
    setWaitingFrom(null);
    setCopied(false);
    pair.reset();
    toast.success(
      paired.length === 1
        ? "Paired. That machine will send your trades as they close."
        : `${paired.length} machines paired.`,
    );
  }, [paired.length, pair]);

  async function mint() {
    // Snapshotted before the request so a connector that redeems the code unusually fast
    // is still measured against the list as it was before any of this started.
    setWaitingFrom(devices.map((device) => device.id));
    setCopied(false);
    try {
      await pair.mutateAsync(connection.id);
      setNowMs(Date.now());
    } catch (error) {
      setWaitingFrom(null);
      toast.error(error instanceof Error ? error.message : "Could not create a pairing code.");
    }
  }

  async function copy(code: string) {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
    } catch {
      // `writeText` rejects on an insecure origin and when the permission is refused, and
      // it is absent altogether in some embedded webviews. None of that is worth a dead
      // button, because the code is legible on screen and typing twelve characters is the
      // fallback.
      toast.error("Your browser would not allow copying. Select the code and copy it by hand.");
    }
  }

  async function confirmRevoke(device: PublicConnectorDevice) {
    try {
      await revoke.mutateAsync(device.id);
      setConfirming(null);
      toast.success(
        `${device.label ?? "That machine"} can no longer send data. Everything it already sent is kept.`,
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not retire that machine.");
    }
  }

  return (
    <Panel>
      <PanelHeader
        title="Connector"
        subtitle={
          devices.length === 0
            ? "No machine is sending data to this connection yet"
            : `${devices.length} ${devices.length === 1 ? "machine" : "machines"} paired`
        }
        action={
          <Button size="sm" onClick={mint} disabled={pair.isPending}>
            {pair.isPending ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            ) : (
              <Plug className="mr-1.5 h-3.5 w-3.5" />
            )}
            {devices.length === 0 ? "Pair a machine" : "Pair another machine"}
          </Button>
        }
      />

      {minted === null ? (
        <p className="mt-4 type-meta leading-relaxed text-on-surface-variant">
          MetaTrader has no API key to issue, so FortaFlow cannot read your terminal directly.
          Install the FortaFlow connector on the Windows machine your MT5 terminal runs on, then
          pair it with a code from here. It sends closed trades, orders, positions and balances one
          way — it cannot place, change or cancel anything.
        </p>
      ) : (
        <PairingCode
          code={minted.code}
          remainingMs={remainingMs}
          expired={expired}
          copied={copied}
          onCopy={() => void copy(minted.code)}
          onDiscard={() => {
            pair.reset();
            setWaitingFrom(null);
            setCopied(false);
          }}
        />
      )}

      {devices.length === 0 || minted !== null ? <InstallSteps /> : null}

      {devices.length > 0 ? (
        <div className="mt-5">
          <SectionLabel>Paired machines</SectionLabel>
          <ul className="mt-2 flex flex-col gap-2">
            {devices.map((device) => (
              <DeviceRow
                key={device.id}
                device={device}
                onRevoke={() => setConfirming(device)}
                busy={revoke.isPending && confirming?.id === device.id}
              />
            ))}
          </ul>
        </div>
      ) : null}

      <AlertDialog
        open={confirming !== null}
        onOpenChange={(next) => {
          if (revoke.isPending) return;
          if (!next) setConfirming(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Stop {confirming?.label ?? "this machine"} from sending data?
            </AlertDialogTitle>
            {/*
              The two halves are spelled out because "are you sure?" does not answer the
              only question a trader actually has here, which is whether this deletes their
              imported history. It does not — this is the narrow removal, and `disconnect`
              is the other one.
            */}
            <AlertDialogDescription>
              Its access is revoked, so FortaFlow refuses it from now on. The connector closes
              itself the next time it tries to send. Everything it has already sent — your trades,
              orders and balances — is kept, and the connection itself stays exactly as it is. If
              you want that machine back later, pair it again with a new code.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={revoke.isPending}>Leave it paired</AlertDialogCancel>
            <AlertDialogAction
              disabled={revoke.isPending}
              onClick={(event) => {
                // The mutation has to outlive the dialog's own dismissal, so this owns
                // both the request and when to close. Same contract as DisconnectDialog.
                event.preventDefault();
                if (confirming) void confirmRevoke(confirming);
              }}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {revoke.isPending ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
              Retire this machine
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </Panel>
  );
}

/**
 * The code itself, its countdown, and the fact that nothing has claimed it yet.
 *
 * WHY THE TWELVE CHARACTERS ARE NOT GROUPED
 * `XXXX-XXXX-XXXX` is easier to read and would be wrong. The server hashes what it is
 * given after a trim and nothing else, so a trader who copies a grouped code and pastes it
 * into the connector sends hyphens that were never part of the secret — and the failure
 * arrives as "that code is not valid", indistinguishable from a mistyped one. Legibility
 * comes from letter-spacing and a monospace family instead, which changes how it looks
 * without changing what it is. The alphabet is already Crockford base32: no I, L, O or U,
 * so there is no character pair left to confuse.
 */
function PairingCode({
  code,
  remainingMs,
  expired,
  copied,
  onCopy,
  onDiscard,
}: {
  code: string;
  remainingMs: number;
  expired: boolean;
  copied: boolean;
  onCopy: () => void;
  onDiscard: () => void;
}) {
  return (
    <div className="mt-4 rounded-lg border border-primary bg-surface-container-high p-4">
      <SectionLabel>Type this into the connector</SectionLabel>

      <div className="mt-2 flex flex-wrap items-center gap-3">
        <p
          className="data-mono min-w-0 break-all text-[20px] font-semibold tracking-[0.18em] text-on-surface"
          // Announced as individual characters rather than as a word. A screen reader
          // saying "kay-three-em-pea..." as though it were pronounceable is not something
          // anyone can transcribe.
          aria-label={`Pairing code: ${code.split("").join(" ")}`}
        >
          {code}
        </p>
        <Button size="sm" variant="outline" onClick={onCopy} disabled={expired}>
          {copied ? (
            <Check className="mr-1.5 h-3.5 w-3.5" />
          ) : (
            <Copy className="mr-1.5 h-3.5 w-3.5" />
          )}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>

      {/*
        One live region for both the copy confirmation and the pairing wait. The visible
        text is hidden from assistive tech and replaced by a sentence, because "0:47" read
        aloud every second is noise and the useful announcement is what is being waited for.
      */}
      <div role="status" aria-live="polite" className="mt-3">
        <p className="sr-only">
          {expired
            ? "That pairing code has expired. Ask for a new one."
            : copied
              ? "Pairing code copied to the clipboard."
              : "Waiting for a connector to use this code."}
        </p>

        {expired ? (
          <p className="type-meta text-warning" aria-hidden="true">
            This code has expired. Ask for a new one — the old one stops working either way.
          </p>
        ) : (
          <p
            className="flex items-center gap-1.5 type-meta text-on-surface-variant"
            aria-hidden="true"
          >
            <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
            Waiting for your machine to use this code · expires in {countdown(remainingMs)}
          </p>
        )}
      </div>

      <p className="mt-3 type-meta leading-relaxed text-on-surface-variant">
        Paste it into the FortaFlow connector on the machine running MetaTrader 5. It works once,
        and only for the next few minutes. Asking for another code cancels this one.
      </p>

      <Button size="sm" variant="ghost" className="mt-1" onClick={onDiscard}>
        Done with this code
      </Button>
    </div>
  );
}

/**
 * One paired machine.
 *
 * `mtLogin` and `mtServer` are rendered rather than treated as diagnostics because they are
 * the only way a trader running two terminals can tell which row is which — a label is
 * optional and both machines may well be called "Desktop". Both are null until the
 * connector has reported once, which is the state a machine sits in between pairing and
 * MetaTrader next opening.
 */
function DeviceRow({
  device,
  onRevoke,
  busy,
}: {
  device: PublicConnectorDevice;
  onRevoke: () => void;
  busy: boolean;
}) {
  const pill = devicePill[device.status];
  const identity = [device.mtLogin, device.mtServer].filter(Boolean).join(" · ");

  return (
    <li className="rounded-lg border border-outline-variant bg-surface-container-high p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 type-value font-medium text-on-surface">
            <MonitorSmartphone className="h-3.5 w-3.5 shrink-0" aria-hidden />
            {device.label ?? "Unnamed machine"}
          </p>
          <p className="mt-0.5 type-meta text-on-surface-variant">
            {identity === "" ? "Has not reported which account it is attached to yet" : identity}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <StatusPill status={pill.tone} label={pill.label} />
          <Button
            size="sm"
            variant="ghost"
            className="text-destructive hover:text-destructive"
            onClick={onRevoke}
            disabled={busy}
          >
            {busy ? (
              <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />
            ) : (
              <Trash2 className="mr-1.5 h-3.5 w-3.5" />
            )}
            Retire
          </Button>
        </div>
      </div>

      <p className="mt-2 type-meta leading-relaxed text-on-surface-variant">
        {deviceExplanation[device.status]}{" "}
        {device.lastSeenAt === null
          ? "It has not reported since pairing."
          : `Last heard from ${sinceLabel(device.lastSeenAt)}.`}
      </p>
    </li>
  );
}

/**
 * How to actually get the connector — the one thing this panel used to leave out.
 *
 * The prose above said "install the FortaFlow connector" and the button minted a code, and
 * between those two there was nothing: no download, no command, no location. A trader who
 * followed the flow exactly as designed arrived at a twelve-character code that expires in
 * ten minutes and no way to spend it. That is the difference between a pairing flow that is
 * built and one that works, and it is why these three commands are on screen next to the
 * code rather than only in `connector/README.md`.
 *
 * `pip install .` from a folder, not `pip install fortaflow-connector`. The connector is
 * distributed as the `connector` directory that ships with FortaFlow and is not published
 * to PyPI, so naming a package would fail with "No matching distribution found" — which a
 * trader reads as their own mistake, and which is the exact failure mode this block exists
 * to remove.
 *
 * Shown while no machine is paired, and again whenever a code is live, because minting a
 * second code means a second machine that has not been set up yet. Once a machine is
 * reporting and no code is outstanding it disappears: instructions for work already done
 * are noise on the page that has to answer "is it still running".
 */
function InstallSteps() {
  return (
    <div className="mt-5 rounded-lg border border-outline-variant bg-surface-container-high p-4">
      <SectionLabel>Installing the connector</SectionLabel>
      <p className="mt-1.5 type-meta text-on-surface-variant">
        On the Windows computer running your MetaTrader 5 terminal, with the terminal open and
        logged in. It needs{" "}
        <a
          href="https://www.python.org/downloads/windows/"
          target="_blank"
          rel="noreferrer"
          className="underline decoration-outline hover:decoration-on-surface"
        >
          Python 3.10 or newer
        </a>
        {" — "}tick <strong className="text-on-surface">Add Python to PATH</strong> in the
        installer, which is what makes these commands work.
      </p>
      <ol className="mt-3 ml-5 list-decimal space-y-2.5 type-meta text-on-surface-variant marker:text-on-surface-variant">
        <li>
          Open Command Prompt, go to the <code className="text-on-surface">connector</code> folder
          that came with FortaFlow, and install it. The dot at the end matters.
          <pre className="mt-1.5 overflow-x-auto rounded-md bg-surface-container-highest p-2.5 type-meta text-on-surface">
            <code>pip install .</code>
          </pre>
        </li>
        <li>
          Pair it, once per computer, using the code above.
          <pre className="mt-1.5 overflow-x-auto rounded-md bg-surface-container-highest p-2.5 type-meta text-on-surface">
            <code>python -m fortaflow_connector pair --code YOUR-CODE</code>
          </pre>
        </li>
        <li>
          Start it, and leave the window open. It reads your terminal and sends to FortaFlow about
          once a minute; closing the window stops the syncing and does nothing to your trading.
          <pre className="mt-1.5 overflow-x-auto rounded-md bg-surface-container-highest p-2.5 type-meta text-on-surface">
            <code>python -m fortaflow_connector run</code>
          </pre>
        </li>
      </ol>
      <p className="mt-3 type-meta text-on-surface-variant">
        Your MetaTrader login and password are never typed into the connector and never sent to
        FortaFlow — it reads the terminal session you opened yourself.
      </p>
    </div>
  );
}
