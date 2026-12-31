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
        // The surface is unconditional and one rung above the enclosing Panel (which is
        // also bg-surface-container), so a card reads as a thing you can click rather
        // than a flat region of the panel. Keeping it outside the ternary is also what
        // stops twMerge from dropping it in favour of a status tint.
        //
        // Error state rides on a solid border, the StatusPill and the error line — not on
        // a wash. `bg-destructive/5` is about a 1.05:1 lift here, which inverted the
        // hierarchy: the one broken connection rendered flatter than the healthy ones it
        // has to stand out from, and the old hover only reached /60 so hovering it said
        // nothing either.
        "block rounded-lg border bg-surface-container-high p-4 transition-colors",
        connection.status === "error"
          ? "border-destructive hover:bg-surface-container-highest"
          : "border-outline-variant hover:border-outline hover:bg-surface-container-highest",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate type-section-title text-on-surface">{connection.label}</p>
          <p className="mt-0.5 truncate type-meta text-on-surface-variant">
            {connection.providerName}
            {connection.environment === "live" ? "" : ` · ${connection.environment}`}
            {accountCount > 0
              ? ` · ${accountCount} ${accountCount === 1 ? "account" : "accounts"}`
              : ""}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <StatusPill status={pill.tone} label={pill.label} />
          <ChevronRight className="h-4 w-4 text-on-surface-variant" aria-hidden />
        </div>
      </div>

      <p className="mt-2.5 flex items-center gap-1.5 type-meta text-on-surface-variant">
        <Clock className="h-3 w-3 shrink-0" aria-hidden />
        {lastSyncedLabel(connection)}
      </p>
      {pulled ? <p className="mt-1 type-meta text-on-surface-variant">Holding {pulled}.</p> : null}

      {connection.lastError && connection.status !== "disconnected" ? (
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
        // A real surface step plus a solid border. This block nests inside a card that is
        // itself bg-surface-container-high, so -highest is the rung that separates from
        // its own backdrop; the two /10 washes it replaced had no border and no surface
        // step, leaving "retrying" and "broken" indistinguishable from each other and
        // from neutral. The glyph and the prose below say which case this is, so nothing
        // depends on telling amber from red (SC 1.4.1).
        "mt-3 flex items-start gap-2 rounded-md border bg-surface-container-highest p-2.5",
        retryingNow ? "border-warning" : "border-destructive",
      )}
    >
      {retryingNow ? (
        <RotateCw className="mt-0.5 h-3.5 w-3.5 shrink-0 text-warning" aria-hidden />
      ) : (
        <TriangleAlert className="mt-0.5 h-3.5 w-3.5 shrink-0 text-destructive" aria-hidden />
      )}
      <div className="min-w-0">
        <p className="type-meta text-on-surface">{error}</p>
        {compact ? null : (
          <p className="mt-1 type-meta text-on-surface-variant">
            {retryingNow
              ? "The provider is the problem, not your credentials. FortaFlow keeps retrying and will pick up where it stopped — you do not need to reconnect."
              : "This will not fix itself. If your API key expired or was revoked, create a fresh read-only key and reconnect below."}
          </p>
        )}
      </div>
    </div>
  );
}
