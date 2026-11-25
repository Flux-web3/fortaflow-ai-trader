import { useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { CheckCircle2, ShieldAlert } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Panel } from "@/components/ui/panel";
import { StrategyReview } from "@/components/strategy/builder/StrategyReview";
import { SpecReviewPanel } from "@/components/strategy/v1/SpecReviewPanel";
import { strategyService } from "@/lib/services";
import { draftFromDefinition, reviewFor } from "@/lib/strategy/draft";
import type { Strategy } from "@/lib/types";
import { currentVersionRow } from "@/lib/strategy/versionLabel";

/**
 * The strategy page's view of the confirmation lifecycle for the CURRENT version.
 *
 * Confirmed: says so, with the date — this version is backtest-eligible. Unconfirmed:
 * says it cannot be backtested and offers the same review the builder uses, against the
 * definition stored for this exact version. Confirming sends that stored definition back
 * as the reviewed one, so a stale page (the version changed elsewhere) is refused by the
 * database rather than confirming something the trader did not see.
 */
export function VersionConfirmation({ strategy }: { strategy: Strategy }) {
  const queryClient = useQueryClient();
  // The row the strategy is AT, by label under the one rule. No positional fallback: if
  // there is no single current row, nothing is offered for confirmation (it would be the
  // wrong snapshot), and the strategy page explains the missing version instead.
  const resolved = currentVersionRow(strategy);
  const current = resolved.ok ? resolved.row : undefined;
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const draft = useMemo(
    () => (current?.definition ? draftFromDefinition(current.definition, current.authoring) : null),
    [current],
  );
  const items = useMemo(() => (draft ? reviewFor(draft) : []), [draft]);

  if (!current) return null;

  if (current.confirmation) {
    return (
      <p
        className="flex items-center gap-2 text-[13px] text-on-surface-variant"
        data-testid="version-status"
      >
        <CheckCircle2 className="h-4 w-4 text-success" aria-hidden />
        Version {current.version} confirmed on{" "}
        {new Date(current.confirmation.confirmedAt).toLocaleDateString()} — it can be backtested.
      </p>
    );
  }

  return (
    <Panel>
      <div className="flex flex-col gap-3" data-testid="version-status">
        <p className="flex items-start gap-2 text-[13.5px] text-on-surface">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
          <span>
            <strong>Version {current.version} is saved but not confirmed.</strong> It cannot be
            backtested until you review it and confirm it.
          </span>
        </p>
        {!current.id || !current.definition || !draft ? (
          <p className="text-[12.5px] text-on-surface-variant">
            This version has no stored definition to confirm.
          </p>
        ) : open && current.definition.spec ? (
          // A V1 strategy: review the canonical spec stored in THIS version's snapshot, so
          // a staged workflow is reviewed as stages, never as its flat display list.
          <SpecReviewPanel
            spec={current.definition.spec}
            busy={busy}
            error={error}
            allowUnconfirmed={false}
            confirmLabel={`Confirm version ${current.version}`}
            onSave={async () => {
              setBusy(true);
              setError(null);
              try {
                await strategyService.confirmVersion(current.id!, current.definition!, []);
                toast.success(`Version ${current.version} confirmed. It can now be backtested.`);
                await queryClient.invalidateQueries({ queryKey: ["strategy", strategy.id] });
                await queryClient.invalidateQueries({ queryKey: ["strategies"] });
                setOpen(false);
              } catch (e) {
                setError(
                  `Not confirmed: ${e instanceof Error ? e.message : "the confirmation failed"}.`,
                );
              } finally {
                setBusy(false);
              }
            }}
          />
        ) : open ? (
          <StrategyReview
            definition={{
              name: draft.name,
              description: draft.description,
              market: draft.market,
              instruments: draft.instruments,
              timeframe: draft.timeframe,
              sessions: draft.sessions,
              entryConditions: draft.entryConditions,
              exitConditions: draft.exitConditions,
              stopLoss: draft.risk.stopLoss,
              takeProfit: draft.risk.takeProfit,
              riskPerTradePct: draft.risk.riskPerTradePct,
              maxDailyLossPct: draft.risk.maxDailyLossPct,
              maxBarsInTrade: draft.risk.maxBarsInTrade,
              flatAtUtcDayEnd: draft.risk.flatAtUtcDayEnd,
            }}
            items={items}
            busy={busy}
            error={error}
            primaryLabel={`Confirm version ${current.version}`}
            onConfirm={async (dispositions) => {
              setBusy(true);
              setError(null);
              try {
                await strategyService.confirmVersion(
                  current.id!,
                  current.definition!,
                  dispositions,
                );
                toast.success(`Version ${current.version} confirmed. It can now be backtested.`);
                await queryClient.invalidateQueries({ queryKey: ["strategy", strategy.id] });
                await queryClient.invalidateQueries({ queryKey: ["strategies"] });
                setOpen(false);
              } catch (e) {
                setError(
                  `Not confirmed: ${e instanceof Error ? e.message : "the confirmation failed"}.`,
                );
              } finally {
                setBusy(false);
              }
            }}
            secondary={{ label: "Not now", onClick: () => setOpen(false) }}
          />
        ) : (
          <Button className="self-start" onClick={() => setOpen(true)}>
            Review and confirm version {current.version}
          </Button>
        )}
      </div>
    </Panel>
  );
}
