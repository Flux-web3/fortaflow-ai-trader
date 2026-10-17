import { Loader2, RotateCw } from "lucide-react";
import { Progress } from "@/components/ui/progress";
import { StatusPill, type StatusTone } from "@/components/ui/status-pill";
import { syncPhaseLabel } from "@/lib/services";
import { dateTime } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { PublicSyncJob, SyncMode } from "@/lib/types";

/**
 * Step 8: watching the initial historical sync, and afterwards the record of syncs.
 *
 * WHY A FAILED JOB GETS TWO DIFFERENT TREATMENTS
 * `status: "failed"` is not one situation. "Binance timed out, the worker will try
 * again in a moment" and "your key was revoked, this has given up" are the same
 * status word and completely different instructions to the trader — one of them
 * should do nothing and one of them needs to go and make a new key. `willRetry`
 * carries that distinction, so a retrying job renders amber and reassuring and a
 * dead-lettered one renders red with an action. Rendering both as red taught people
 * to ignore red.
 *
 * WHY THE PROGRESS BAR IS SOMETIMES NOT A BAR
 * `progress.total` is null wherever the provider cannot say how much history exists,
 * which is most cursor-paginated APIs: they know there is another page, not how many.
 * Dividing by null renders NaN%, and defaulting to zero shows a bar frozen at 0% for
 * ten minutes, which is indistinguishable from broken. So a null total gets a moving
 * indeterminate bar and an honest count of what has been read so far.
 */

const jobPill: Record<PublicSyncJob["status"], { tone: StatusTone; label: string }> = {
  queued: { tone: "queued", label: "Queued" },
  running: { tone: "running", label: "Running" },
  succeeded: { tone: "complete", label: "Done" },
  failed: { tone: "failed", label: "Failed" },
  cancelled: { tone: "paused", label: "Cancelled" },
};

const modeCopy: Record<SyncMode, string> = {
  initial: "First historical sync",
  incremental: "Update",
  reconcile: "Consistency check",
};

export function SyncJobList({
  jobs,
  accountLabels,
  emptyMessage = "No syncs have run on this connection yet.",
  className,
}: {
  jobs: PublicSyncJob[];
  /** Our account id to its display name. Jobs address our ids, never the provider's. */
  accountLabels?: Record<string, string>;
  emptyMessage?: string;
  className?: string;
}) {
  if (jobs.length === 0) {
    return <p className={cn("type-value text-on-surface-variant", className)}>{emptyMessage}</p>;
  }

  return (
    <ul className={cn("flex flex-col gap-2.5", className)}>
      {jobs.map((job) => (
        <li key={job.id}>
          <SyncJobRow
            job={job}
            accountLabel={job.accountId ? accountLabels?.[job.accountId] : undefined}
          />
        </li>
      ))}
    </ul>
  );
}

export function SyncJobRow({
  job,
  accountLabel,
}: {
  job: PublicSyncJob;
  accountLabel?: string | undefined;
}) {
  const live = job.status === "queued" || job.status === "running";
  const retrying = job.status === "failed" && job.willRetry;
  const pill = retrying
    ? { tone: "warning" as StatusTone, label: "Retrying" }
    : jobPill[job.status];
  const total = job.progress.total;
  const pct =
    total && total > 0 ? Math.min(100, Math.round((job.progress.done / total) * 100)) : null;

  return (
    <div
      className={cn(
        // One rung above the enclosing Panel, unconditionally — see ConnectionCard. Status
        // rides on a solid border plus the StatusPill's own text, because the /5 washes
        // this replaces were imperceptible and made a failed job render exactly like a
        // healthy one.
        "rounded-lg border bg-surface-container-high p-3.5",
        job.status === "failed" && !job.willRetry
          ? "border-destructive"
          : retrying
            ? "border-warning"
            : "border-outline-variant",
      )}
    >
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="truncate type-value font-medium text-on-surface">
            {modeCopy[job.mode]}
            {accountLabel ? (
              <span className="text-on-surface-variant"> · {accountLabel}</span>
            ) : null}
          </p>
          <p className="mt-0.5 type-meta text-on-surface-variant">
            {live ? (
              <span className="inline-flex items-center gap-1.5">
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden />
                {syncPhaseLabel(job.phase)}
              </span>
            ) : job.finishedAt ? (
              `Finished ${dateTime(job.finishedAt)}`
            ) : job.startedAt ? (
              `Started ${dateTime(job.startedAt)}`
            ) : (
              "Not started"
            )}
            {job.attempts > 1 ? ` · attempt ${job.attempts}` : ""}
          </p>
        </div>
        <StatusPill status={pill.tone} label={pill.label} className="shrink-0" />
      </div>

      {live ? (
        <div className="mt-3">
          {pct === null ? <IndeterminateBar /> : <Progress value={pct} className="h-1.5" />}
          <p className="mt-1.5 type-meta text-on-surface-variant">
            {pct === null
              ? `${job.progress.done.toLocaleString()} read so far — this provider cannot say how much history there is, so there is no percentage to show.`
              : `${job.progress.done.toLocaleString()} of ${total?.toLocaleString()} · ${pct}%`}
          </p>
        </div>
      ) : null}

      {job.error ? <JobError job={job} /> : null}
    </div>
  );
}

/**
 * A bar that shows work is happening without claiming to know how much is left.
 *
 * Animated with the Tailwind `animate-pulse` on a partial-width fill rather than a
 * translating sweep, because a sweep at a fixed rate reads as a progress estimate and
 * this is explicitly not one.
 */
function IndeterminateBar() {
  return (
    // Neutral track, brand fill. The track was bg-primary/20 — violet on violet, which
    // left the moving part barely distinguishable from the thing it moves along. Purple
    // stays the fill; it just needs something neutral to read against.
    <div className="h-1.5 w-full overflow-hidden rounded-full bg-surface-container-highest">
      <div className="h-full w-1/3 animate-pulse rounded-full bg-primary" />
    </div>
  );
}

function JobError({ job }: { job: PublicSyncJob }) {
  return (
    <div className="mt-3 border-t border-outline-variant pt-2.5">
      <p className={cn("type-meta", job.willRetry ? "text-on-surface" : "text-destructive")}>
        {job.error}
      </p>
      <p className="mt-1 flex items-start gap-1.5 type-meta text-on-surface-variant">
        {job.willRetry ? (
          <>
            <RotateCw className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
            <span>
              FortaFlow will try this again on its own. Nothing for you to do — anything already
              read has been kept, and the retry picks up from there.
            </span>
          </>
        ) : (
          <span>
            This one has stopped retrying, so it needs you. Reconnect below if your key or password
            changed; otherwise start the sync again once the provider is back.
          </span>
        )}
      </p>
    </div>
  );
}
