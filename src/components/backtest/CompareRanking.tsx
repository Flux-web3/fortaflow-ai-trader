import type { ReactNode } from "react";
import { RotateCcw, Scale } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Callout } from "@/components/ui/report";
import type { ComparisonVerdict } from "@/lib/services";
import { cn } from "@/lib/utils";
import { listNames, type RankingState } from "./rankingRules";

/**
 * The ranking panel on the compare page. It shows only what `state` allows: no leader when a
 * run has no trades, a tie when the top scores are level, and the service's verdict only
 * when it names the same leader the page does.
 */
export function CompareRanking({
  state,
  verdict,
  failed,
  onRetry,
}: {
  state: RankingState;
  verdict: ComparisonVerdict | null | undefined;
  failed: boolean;
  onRetry: () => void;
}) {
  if (state.kind === "no-trades") {
    const one = state.withoutTrades.length === 1;
    return (
      <Callout tone="warning" role="status" title="Not ranked: no trades to compare">
        {listNames(state.withoutTrades)} {one ? "has" : "have"} no closed trades, so there is
        nothing to rank {one ? "it" : "them"} on, and no run is named as ahead. Choose runs that
        closed trades to see a ranking. Figures for a run without trades are not marked as best in
        the matrix.
      </Callout>
    );
  }

  if (state.kind === "tie") {
    return (
      <RankingSection provisional={false} label="Ranking">
        <h3 className="mt-3 type-section-title text-on-surface">
          Level: {listNames(state.tied)} rank the same
        </h3>
        <p className="mt-2 max-w-4xl type-value text-on-surface-variant">
          They score the same on the ranking&apos;s blend of profit factor, net return, expectancy
          and drawdown, so no run is named as ahead. Read the matrix below for where they differ.
        </p>
      </RankingSection>
    );
  }

  if (failed) {
    // The matrix below still renders — the metrics came with the list. Only the ranking is
    // missing, so say that rather than silently dropping the panel and leaving the reader to
    // wonder whether these runs simply tied.
    return (
      <Callout
        tone="danger"
        title="The ranking did not load."
        action={
          <Button size="sm" variant="outline" onClick={onRetry}>
            <RotateCcw className="h-4 w-4" /> Try again
          </Button>
        }
      >
        The metric matrix below is unaffected — it comes from the runs themselves — so you can still
        compare the figures directly.
      </Callout>
    );
  }

  // Loading, or a verdict that disagrees with the page about who leads: say nothing rather
  // than print a headline the trophy contradicts.
  if (!verdict || verdict.winnerId !== state.winnerId) return null;

  return (
    /*
      "Ranking" and not "AI verdict": comparisonService.score is a weighted sum of this run's
      own metrics, and calling arithmetic a verdict invites more trust than a weighting nobody
      agreed on deserves.
    */
    <RankingSection
      provisional={state.provisional}
      label={state.provisional ? "Provisional ranking" : "Ranking"}
    >
      <h3 className="mt-3 type-section-title text-on-surface">{verdict.headline}</h3>
      <p className="mt-2 max-w-4xl type-value text-on-surface-variant">{verdict.body}</p>
      <ul className="mt-4 flex flex-col gap-1.5">
        {verdict.notes.map((note) => (
          <li key={note} className="type-meta text-on-surface-variant">
            · {note}
          </li>
        ))}
      </ul>
    </RankingSection>
  );
}

function RankingSection({
  provisional,
  label,
  children,
}: {
  provisional: boolean;
  label: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-label="Ranking"
      className={cn("border-l-2 pl-4", provisional ? "border-warning" : "border-primary")}
    >
      <div className="flex items-center gap-2">
        <Scale
          className={cn(
            "h-4 w-4 shrink-0",
            provisional ? "text-warning" : "text-on-surface-variant",
          )}
        />
        <span
          className={cn("label-caps", provisional ? "text-warning" : "text-on-surface-variant")}
        >
          {label}
        </span>
      </div>
      {children}
    </section>
  );
}
