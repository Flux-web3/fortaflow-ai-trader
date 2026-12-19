import { useRef, useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, ShieldCheck, Unplug } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { StatusPill } from "@/components/ui/status-pill";
import { STATE_VIEW } from "@/components/integrations/managedMtView";
import { dateTime } from "@/lib/format";
import {
  DEFAULT_STALENESS,
  displayStatus,
  type ManagedConnection,
} from "@/lib/integrations/managedMt";
import { integrationService } from "@/lib/services";

/**
 * FFB-134 — connect a MetaTrader 5 account to FortaFlow's own servers.
 *
 * The customer types three things and ticks one box. Nothing is installed, paired or kept
 * running on their computer: a FortaFlow-managed worker signs in with the INVESTOR
 * (read-only) password and syncs on a schedule whether their device is on or off.
 *
 * WHERE THE PASSWORD LIVES
 * In the password input's DOM value until submit, never in React state. The submit handler
 * reads it, clears the input, and hands it straight to `managedConnect`, which sends it once
 * over TLS to the Edge Function that seals it to the gateway's public key. It is never put
 * in a query cache, a toast, the router, local/session storage or an error message.
 *
 * WHAT IS NEVER ASKED FOR: the master (trading) password. The gateway refuses a password that
 * turns out to allow trading and discards it (`trade_credential_refused`).
 */

export interface ManagedMtService {
  listManagedConnections(): Promise<ManagedConnection[]>;
  managedConnect(input: {
    server: string;
    login: string;
    investorPassword: string;
    consent: boolean;
  }): Promise<{ connectionId: string; state: "pending" }>;
  managedRevoke(connectionId: string, purge?: boolean): Promise<{ revoked: true; purged: boolean }>;
}

const KEY = ["managed-mt", "connections"] as const;

const errorMessage = (e: unknown) =>
  e instanceof Error && e.message ? e.message : "Something went wrong. Nothing was stored.";

const notSupported = (e: unknown) =>
  typeof e === "object" && e !== null && (e as { kind?: unknown }).kind === "notSupported";

export function ManagedMtPanel({
  service = integrationService,
  now = () => Date.now(),
}: {
  service?: ManagedMtService;
  now?: () => number;
}) {
  const client = useQueryClient();
  const connections = useQuery({
    queryKey: KEY,
    queryFn: () => service.listManagedConnections(),
    // Pending/validating move within minutes; everything else is hourly, but "stale" is
    // derived from the clock, so a periodic re-read also re-derives it.
    refetchInterval: (q) =>
      (q.state.data ?? []).some((c) => c.state === "pending" || c.state === "validating")
        ? 15_000
        : 60_000,
  });

  if (connections.isError && notSupported(connections.error)) {
    return <Unavailable />;
  }

  const live = (connections.data ?? []).filter((c) => c.state !== "revoked");
  return (
    <div className="mt-5 flex flex-col gap-5" data-testid="managed-mt-panel">
      <div className="flex items-start gap-2.5 rounded-lg border border-secondary bg-surface-container-high p-3.5">
        <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-secondary" aria-hidden />
        <p className="type-meta text-on-surface-variant">
          FortaFlow connects to your broker from{" "}
          <strong className="text-on-surface">FortaFlow's own servers</strong> — nothing to install,
          and syncing continues while your computer is off. Use your{" "}
          <strong className="text-on-surface">investor password</strong> (read-only). It can read
          the account and cannot trade it. Never enter your master password: FortaFlow refuses a
          password that can trade and deletes it.
        </p>
      </div>

      {connections.isPending ? (
        <p className="type-meta text-on-surface-variant">Loading your MetaTrader connections…</p>
      ) : connections.isError ? (
        <p role="alert" className="type-meta text-destructive">
          {errorMessage(connections.error)}{" "}
          <button type="button" className="underline" onClick={() => void connections.refetch()}>
            Try again
          </button>
        </p>
      ) : (
        live.map((c) => (
          <ConnectionStatus
            key={c.connectionId}
            connection={c}
            now={now()}
            service={service}
            onChanged={() => void client.invalidateQueries({ queryKey: KEY })}
          />
        ))
      )}

      <ConnectForm
        service={service}
        onConnected={() => void client.invalidateQueries({ queryKey: KEY })}
      />

      <p className="type-meta text-on-surface-variant">
        Prefer not to share a password?{" "}
        <Link to="/journal/import" className="underline">
          Import a MetaTrader CSV export instead
        </Link>
        .
      </p>
    </div>
  );
}

function Unavailable() {
  return (
    <div className="mt-5 flex flex-col gap-2" data-testid="managed-mt-unavailable">
      <p className="type-meta text-on-surface-variant">
        Automatic MetaTrader 5 sync is not available on this FortaFlow deployment yet. Nothing you
        can fix from here.
      </p>
      <p className="type-meta text-on-surface-variant">
        <Link to="/journal/import" className="underline">
          Import a MetaTrader CSV export
        </Link>{" "}
        to bring in your history today.
      </p>
    </div>
  );
}

function ConnectionStatus({
  connection,
  now,
  service,
  onChanged,
}: {
  connection: ManagedConnection;
  now: number;
  service: ManagedMtService;
  onChanged: () => void;
}) {
  const status = displayStatus(connection, now, DEFAULT_STALENESS);
  const view = STATE_VIEW[status.state];
  const [confirming, setConfirming] = useState(false);
  const revoke = useMutation({
    mutationFn: (purge: boolean) => service.managedRevoke(connection.connectionId, purge),
    onSuccess: (r) => {
      toast.success(
        r.purged
          ? "Disconnected. The credential and the synced history were deleted."
          : "Disconnected. The credential was deleted; your synced history is kept.",
      );
      setConfirming(false);
      onChanged();
    },
    onError: (e) => toast.error(errorMessage(e)),
  });

  return (
    <section
      aria-label={`MetaTrader 5 account ${connection.login}`}
      className="rounded-lg border border-outline-variant bg-surface-container-high p-4"
      data-testid="managed-mt-connection"
      data-state={status.state}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="type-body font-semibold text-on-surface">
          {connection.login} · {connection.server}
        </p>
        <StatusPill status={view.tone} label={view.label} />
      </div>
      <p className="mt-2 type-meta text-on-surface-variant">{status.message}</p>
      <dl className="mt-3 grid gap-x-6 gap-y-1 type-meta sm:grid-cols-2">
        <div>
          <dt className="inline text-on-surface-variant">Last successful sync: </dt>
          <dd className="inline text-on-surface">
            {status.lastSuccessAt ? dateTime(status.lastSuccessAt) : "never"}
          </dd>
        </div>
        <div>
          <dt className="inline text-on-surface-variant">History held: </dt>
          <dd className="inline text-on-surface">
            {status.historyFrom && status.historyTo
              ? `${dateTime(status.historyFrom)} – ${dateTime(status.historyTo)}${
                  connection.historyPartial ? " (partial)" : ""
                }`
              : "not imported yet"}
          </dd>
        </div>
      </dl>
      {!status.current && status.lastSuccessAt ? (
        <p className="mt-2 type-meta font-semibold text-on-surface">
          This data is not live. Figures shown are as of the last successful sync.
        </p>
      ) : null}

      <div className="mt-3 flex flex-wrap gap-2">
        {confirming ? (
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={revoke.isPending}
              onClick={() => revoke.mutate(false)}
            >
              Disconnect, keep history
            </Button>
            <Button
              variant="destructive"
              size="sm"
              disabled={revoke.isPending}
              onClick={() => revoke.mutate(true)}
            >
              Disconnect and delete history
            </Button>
            <Button variant="ghost" size="sm" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </>
        ) : (
          <Button variant="outline" size="sm" onClick={() => setConfirming(true)}>
            <Unplug className="h-4 w-4" />
            Disconnect
          </Button>
        )}
      </div>
    </section>
  );
}

function ConnectForm({
  service,
  onConnected,
}: {
  service: ManagedMtService;
  onConnected: () => void;
}) {
  const passwordRef = useRef<HTMLInputElement>(null);
  const [server, setServer] = useState("");
  const [login, setLogin] = useState("");
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setFailure(null);
    const input = passwordRef.current;
    const investorPassword = input?.value ?? "";
    // Out of the DOM before the network call: a failure means retyping, never a lingering copy.
    if (input) input.value = "";
    setBusy(true);
    try {
      await service.managedConnect({
        server: server.trim(),
        login: login.trim(),
        investorPassword,
        consent,
      });
      toast.success("Connection received. FortaFlow will validate it shortly.");
      setServer("");
      setLogin("");
      setConsent(false);
      onConnected();
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  const ready = server.trim() !== "" && /^\d{1,20}$/.test(login.trim()) && consent && !busy;
  return (
    <form
      onSubmit={(e) => void submit(e)}
      className="flex flex-col gap-4"
      aria-label="Connect a MetaTrader 5 account"
      data-testid="managed-mt-form"
      autoComplete="off"
    >
      <div className="grid gap-4 sm:grid-cols-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="mmt-server">Broker server</Label>
          <Input
            id="mmt-server"
            value={server}
            onChange={(e) => setServer(e.target.value)}
            placeholder="Broker-Demo"
            autoComplete="off"
            maxLength={128}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="mmt-login">Account number</Label>
          <Input
            id="mmt-login"
            value={login}
            onChange={(e) => setLogin(e.target.value)}
            placeholder="1234567"
            inputMode="numeric"
            autoComplete="off"
            maxLength={20}
          />
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="mmt-investor">Investor password (read-only)</Label>
          <Input
            id="mmt-investor"
            ref={passwordRef}
            type="password"
            autoComplete="new-password"
            maxLength={128}
          />
        </div>
      </div>
      <label className="flex items-start gap-2 type-meta text-on-surface-variant">
        <input
          type="checkbox"
          checked={consent}
          onChange={(e) => setConsent(e.target.checked)}
          className="mt-0.5"
        />
        <span>
          I allow FortaFlow's servers to sign in with this investor password and read this account's
          balance, positions, orders and trade history on a schedule. FortaFlow cannot place, change
          or cancel orders. I can disconnect at any time.
        </span>
      </label>
      {failure ? (
        <p role="alert" className="type-meta text-destructive">
          {failure}
        </p>
      ) : null}
      <Button type="submit" className="self-start" disabled={!ready}>
        {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
        Connect MetaTrader 5
      </Button>
    </form>
  );
}
