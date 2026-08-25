import { TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * The permission warnings `connect` and `verify` return.
 *
 * WHY THIS IS LOUD
 * Everywhere else this UI is deliberately calm — a queued job is grey, a pending
 * connection is not red. This is the exception. `warnings` is where the server says
 * "the key you just handed us is allowed to withdraw your funds", and that is worth
 * interrupting someone over: they are three seconds from navigating away and never
 * thinking about that key again. Amber rather than red because nothing is broken and
 * the connection did succeed; the trader has a decision to make, not a failure to fix.
 *
 * The remedy line is fixed copy rather than something the server writes, because the
 * server knows what is wrong and this file knows what the trader can do about it.
 */
export function PermissionWarnings({
  warnings,
  className,
}: {
  warnings: string[];
  className?: string;
}) {
  if (warnings.length === 0) return null;

  return (
    <div
      /*
        The one loud block in this flow, so it has to actually be visible: a full-strength
        amber border over a real surface step. `bg-warning/10` on the near-black canvas is
        about a 1.09:1 lift — under the 3:1 SC 1.4.11 asks of a boundary and, in practice,
        indistinguishable from the page, which left the "this key can withdraw your funds"
        warning with no visual weight at all. The heading states the problem in words and
        the remedy line states the fix, so none of it rests on amber (SC 1.4.1).
      */
      className={cn("rounded-lg border-2 border-warning bg-surface-container-high p-4", className)}
      role="alert"
    >
      <div className="flex items-start gap-2.5">
        <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-warning" aria-hidden />
        <div className="min-w-0">
          <p className="type-value font-semibold text-on-surface">
            {warnings.length === 1
              ? "This key can do more than FortaFlow needs"
              : `This key can do ${warnings.length} things FortaFlow does not need`}
          </p>
          <ul className="mt-2 flex flex-col gap-1.5">
            {warnings.map((warning) => (
              <li key={warning} className="type-meta text-on-surface-variant">
                {warning}
              </li>
            ))}
          </ul>
          <p className="mt-2.5 type-meta text-on-surface-variant">
            FortaFlow will not use any of it — it only ever reads. But a key is only as safe as the
            permissions on it. The fix is to create a fresh read-only key at your provider, connect
            that one, and delete this key on their side.
          </p>
        </div>
      </div>
    </div>
  );
}

/**
 * The all-clear, shown only where a warning would otherwise have gone.
 *
 * Worth rendering because an empty space after a permission check is ambiguous: it
 * looks identical to a check that never ran. Only shown when the provider actually
 * supports introspection — see PermissionNotice for the case where it does not.
 */
export function PermissionAllClear({ className }: { className?: string }) {
  return (
    <p className={cn("type-meta text-secondary", className)}>
      Checked — this key can read and nothing else.
    </p>
  );
}
