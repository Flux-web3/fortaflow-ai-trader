import { useState } from "react";
import { Check, Loader2, X } from "lucide-react";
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
import { cn } from "@/lib/utils";
import type { PublicConnection } from "@/lib/types";

/**
 * Step 10: disconnecting, and saying plainly what that does and does not delete.
 *
 * WHY THE TWO LISTS ARE SPELLED OUT
 * "Are you sure?" is not consent. A trader disconnecting an exchange has one real
 * question — will this delete my journal — and a generic confirm dialog does not answer
 * it, so they either keep a connection they no longer want or lose work they wanted to
 * keep. Both lists are itemised, and the deleted list comes first because that is the
 * irreversible half.
 *
 * WHY `purge` IS OPT-IN AND OFF BY DEFAULT
 * The default deletion is the mirror of the provider's data: the credential, the
 * discovered accounts, the synced rows. Journal entries a trader typed against those
 * trades are theirs, and a disconnect quietly deleting written work would be
 * unrecoverable and unforgivable. So the wider deletion exists — people leaving the
 * product deserve it — and it is a separate, clearly worded checkbox.
 */
export function DisconnectDialog({
  connection,
  open,
  onOpenChange,
  onConfirm,
  busy,
}: {
  connection: PublicConnection;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onConfirm: (purge: boolean) => void;
  busy: boolean;
}) {
  const [purge, setPurge] = useState(false);

  return (
    <AlertDialog
      open={open}
      onOpenChange={(next) => {
        if (busy) return;
        if (!next) setPurge(false);
        onOpenChange(next);
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Disconnect {connection.label}?</AlertDialogTitle>
          <AlertDialogDescription>
            FortaFlow will stop reading from {connection.providerName}. Your key is revoked on our
            side immediately — you should also delete it at {connection.providerName}, which is the
            only place it can be used from.
          </AlertDialogDescription>
        </AlertDialogHeader>

        <div className="grid gap-3 sm:grid-cols-2">
          <Consequences
            tone="removed"
            title="Deleted, permanently"
            items={[
              "Your stored API credential",
              `The ${connection.accounts.length} ${connection.accounts.length === 1 ? "account" : "accounts"} found on it`,
              "Every trade, order and balance synced through it",
              "Its sync history and any pending jobs",
            ]}
          />
          <Consequences
            tone="kept"
            title="Kept"
            items={[
              "Journal entries you wrote",
              "Your strategies, rules and backtests",
              "Trades you added by hand or imported from a file",
              "Your FortaFlow account itself",
            ]}
          />
        </div>

        {/*
          Armed state is a surface step plus a solid destructive border, not a wash.
          `bg-destructive/5` over --surface-dialog is roughly a 1.02:1 lift — invisible,
          so the most dangerous control in the product looked identical whether or not it
          was armed. The checkbox itself and the changed footer verb carry the state
          without colour (SC 1.4.1), and the full-strength border clears the 3:1 that
          SC 1.4.11 asks of a component boundary.
        */}
        <label
          className={cn(
            "flex cursor-pointer items-start gap-2.5 rounded-lg border p-3",
            purge
              ? "border-destructive bg-surface-container-highest"
              : "border-outline-variant hover:border-outline",
            busy && "cursor-not-allowed opacity-60",
          )}
        >
          <input
            type="checkbox"
            checked={purge}
            disabled={busy}
            onChange={(e) => setPurge(e.target.checked)}
            className="mt-0.5 h-4 w-4 shrink-0 accent-destructive"
          />
          <span className="min-w-0">
            <span className="block text-[12px] font-medium text-on-surface">
              Also delete everything derived from this connection
            </span>
            <span className="block text-[11px] leading-relaxed text-on-surface-variant">
              Includes journal entries and notes attached to trades that came from it. Leave this
              unticked to keep your own writing. This cannot be undone.
            </span>
          </span>
        </label>

        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Keep it connected</AlertDialogCancel>
          <AlertDialogAction
            disabled={busy}
            onClick={(event) => {
              // The dialog closes itself on action; the mutation needs to outlive that,
              // so the parent owns both the request and when to dismiss.
              event.preventDefault();
              onConfirm(purge);
            }}
            className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
          >
            {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            {purge ? "Disconnect and delete everything" : "Disconnect"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function Consequences({
  tone,
  title,
  items,
}: {
  tone: "removed" | "kept";
  title: string;
  items: string[];
}) {
  const removed = tone === "removed";
  return (
    <div
      /*
        One shared surface step for both columns, with the hue only in the border, the
        caps label and the per-item glyph. The two `/5` washes this replaced were
        indistinguishable from the dialog behind them and from each other, so the deleted
        column and the kept column — the entire point of the dialog — read as one
        undivided block of small grey text. Meaning rides on the ✕ / ✓ glyph and the
        wording, so it survives without colour vision (SC 1.4.1).
      */
      className={cn(
        "rounded-lg border bg-surface-container-highest p-3",
        removed ? "border-destructive" : "border-secondary",
      )}
    >
      <p className={cn("label-caps", removed ? "text-destructive" : "text-secondary")}>{title}</p>
      <ul className="mt-2 flex flex-col gap-1.5">
        {items.map((item) => (
          <li key={item} className="flex items-start gap-1.5 type-meta text-on-surface-variant">
            {removed ? (
              <X className="mt-0.5 h-3 w-3 shrink-0 text-destructive" aria-hidden />
            ) : (
              <Check className="mt-0.5 h-3 w-3 shrink-0 text-secondary" aria-hidden />
            )}
            {item}
          </li>
        ))}
      </ul>
    </div>
  );
}
