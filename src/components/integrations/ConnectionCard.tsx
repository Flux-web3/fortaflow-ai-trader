import { Link } from "@tanstack/react-router";
import { ChevronRight, Clock, RotateCw, TriangleAlert } from "lucide-react";
import { StatusPill } from "@/components/ui/status-pill";
import {
  connectionPill,
  lastSyncedLabel,
  pulledSummary,
} from "@/components/integrations/connectionCopy";
import { cn } from "@/lib/utils";
import type { PublicConnection } from "@/lib/types";

/**
 * Step 9, in its list form: what state each connection is in, and when it last read
 * anything.
 *
 * The status words, the last-synced sentence and the pulled-counts line live in
 * `connectionCopy.ts` because the detail page uses the same three, and one connection
 * described two different ways on two pages is the kind of inconsistency that makes a
 * trader distrust the numbers.
 */

export function ConnectionCard({
  connection,
  retryingNow = false,
}: {
  connection: PublicConnection;
  /** True when a failed job on this connection has `willRetry`. Changes the error copy. */
  retryingNow?: boolean;
}) {
  const pill = connectionPill[connection.status];
  const pulled = pulledSummary(connection);
  const accountCount = connection.accounts.length;

  return (
    <Link
      to="/accounts/connections/$connectionId"
      params={{ connectionId: connection.id }}
      className={cn(
        "block rounded-lg border p-4 transition-colors",
        connection.status === "error"
          ? "border-destructive/40 bg-destructive/5 hover:border-destructive/60"
          : "border-outline-variant bg-surface-container hover:border-outline",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate text-[14px] font-semibold text-on-surface">{connection.label}</p>
          <p className="mt-0.5 truncate text-[11px] text-on-surface-variant">
            {connection.providerName}
            {connection.environment === "live" ? "" : ` · ${connection.environment}`}
            {accountCount > 0
              ? ` · ${accountCount} ${accountCount === 1 ? "account" : "accounts"}`
              : ""}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <StatusPill status={pill.tone} label={pill.label} />
          <ChevronRight className="h-4 w-4 text-on-surface-variant" />
        </div>
      </div>

      <p className="mt-2.5 flex items-center gap-1.5 text-[11px] text-on-surface-variant">
        <Clock className="h-3 w-3 shrink-0" />
        {lastSyncedLabel(connection)}
      </p>
      {pulled ? (
        <p className="mt-1 text-[11px] text-on-surface-variant">Holding {pulled}.</p>
      ) : null}

      {connection.lastError ? (
        <ConnectionErrorLine error={connection.lastError} retryingNow={retryingNow} compact />
      ) : null}
    </Link>
  );
}

/**
 * The readable version of a broken connection.
 *
 * The distinction this makes is the whole reason it exists. A trader whose key expired
 * has to go and make a new one; a trader whose exchange is having an outage has to do
 * nothing at all, and telling them to reconnect would have them revoke a working key
 * for no reason. `willRetry` on the connection's latest failed job is exactly that
 * signal, and it is passed in rather than guessed from the error text — parsing a
 * provider's prose to decide whether to alarm someone is a guess dressed as a fact.
 */
export function ConnectionErrorLine({
  error,
  retryingNow,
  compact = false,
}: {
  error: string;
  retryingNow: boolean;
  compact?: boolean;
}) {
  return (
    <div
      className={cn(
        "mt-3 flex items-start gap-2 rounded-md p-2.5",
        retryingNow ? "bg-warning/10" : "bg-destructive/10",
      )}
    >
      {retryingNow ? (
        <RotateCw className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" />
      ) : (
        <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" />
      )}
      <div className="min-w-0">
        <p className="text-[12px] leading-relaxed text-on-surface">{error}</p>
        {compact ? null : (
          <p className="mt-1 text-[11px] leading-relaxed text-on-surface-variant">
            {retryingNow
              ? "The provider is the problem, not your credentials. FortaFlow keeps retrying and will pick up where it stopped — you do not need to reconnect."
              : "This will not fix itself. If your API key expired or was revoked, create a fresh read-only key and reconnect below."}
          </p>
        )}
      </div>
    </div>
  );
}
