/**
 * One structured line per request, for every edge function (FFB-046).
 *
 * The fields are fixed on purpose. There is nowhere to pass a body, a header, a symbol, a
 * user id or a prompt, so none can reach the log. `detail` exists only for unexpected errors
 * and is redacted and cut short on the way out.
 */
import { redact } from "../integrations/core/errors.ts";

export interface OutcomeLine {
  fn: string;
  /** The action name, when the function has several. A fixed word, never user input. */
  action?: string;
  outcome: "ok" | "refused" | "retryable" | "error";
  /** A fixed word saying why. */
  reason?: string;
  /** Where a deletion is in the history: its number and code. Names nobody (0033). */
  history?: string;
  requestId: string;
  ms: number;
  /** An unexpected error's name and redacted message. */
  detail?: string;
}

const UUID = /[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}/gi;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;

export function safeDetail(error: unknown): string {
  const text =
    error instanceof Error ? `${error.name}: ${error.message}` : "a non-error was thrown";
  return redact(text).replace(EMAIL, "<email>").replace(UUID, "<id>").slice(0, 300);
}

export function logOutcome(
  line: OutcomeLine,
  write: (text: string) => void = line.outcome === "error" ? console.error : console.log,
): void {
  const { fn, action, outcome, reason, history, requestId, ms, detail } = line;
  write(
    JSON.stringify({
      at: new Date().toISOString(),
      fn,
      action,
      outcome,
      reason,
      history,
      requestId,
      ms,
      detail,
    }),
  );
}

/** Start timing a request; call the result once, when its outcome is known. */
export function requestLog(fn: string) {
  const startedAt = Date.now();
  const requestId = crypto.randomUUID();
  return {
    requestId,
    done(
      outcome: OutcomeLine["outcome"],
      extra: Pick<OutcomeLine, "action" | "reason" | "history"> = {},
    ) {
      logOutcome({ fn, outcome, requestId, ms: Date.now() - startedAt, ...extra });
    },
    unexpected(error: unknown, extra: Pick<OutcomeLine, "action"> = {}) {
      logOutcome({
        fn,
        outcome: "error",
        reason: "unexpected",
        requestId,
        ms: Date.now() - startedAt,
        detail: safeDetail(error),
        ...extra,
      });
    },
  };
}
