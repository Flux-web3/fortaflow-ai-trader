/**
 * Secret redaction for every line the gateway logs, every error it stores, and every
 * diagnostic it reports. Two layers:
 *  - by KEY: any object key that names a secret has its value replaced, recursively;
 *  - by VALUE: registered secret values (the credential and device token of the job at hand)
 *    are replaced wherever they appear inside any string, including exception messages and
 *    terminal output.
 */

const SECRET_KEY =
  /pass(word)?|secret|token|authorization|api[-_]?key|private|credential|cookie|seal|ciphertext/i;

export const REDACTED = "***redacted***";

export class Redactor {
  readonly #values = new Set<string>();

  /** Register a value that must never appear in output. Short values are refused. */
  add(value: string | null | undefined): void {
    if (typeof value === "string" && value.length >= 4) this.#values.add(value);
  }

  text(input: string): string {
    let out = input;
    for (const v of this.#values) out = out.split(v).join(REDACTED);
    // Belt and braces for formats a value-match cannot know: `Password=...` in an ini line,
    // `"password":"..."` in JSON, and Bearer headers.
    out = out
      .replace(/(password|pass|token|secret)\s*[=:]\s*("[^"]*"|[^\s,;"]+)/gi, `$1=${REDACTED}`)
      .replace(/(bearer)\s+[A-Za-z0-9._~+/=-]+/gi, `$1 ${REDACTED}`);
    return out;
  }

  value(input: unknown, depth = 0): unknown {
    if (depth > 8) return REDACTED;
    if (typeof input === "string") return this.text(input);
    if (input instanceof Error) return this.text(`${input.name}: ${input.message}`);
    if (Array.isArray(input)) return input.map((v) => this.value(v, depth + 1));
    if (input !== null && typeof input === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(input)) {
        out[k] = SECRET_KEY.test(k) ? REDACTED : this.value(v, depth + 1);
      }
      return out;
    }
    return input;
  }
}

export interface LogLine {
  level: "info" | "warn" | "error";
  msg: string;
  [field: string]: unknown;
}

export type Sink = (line: string) => void;

/** A structured logger that redacts before anything leaves the process. */
export function logger(redactor: Redactor, sink: Sink, base: Record<string, unknown> = {}) {
  const emit = (level: LogLine["level"], msg: string, fields: Record<string, unknown> = {}) =>
    sink(JSON.stringify(redactor.value({ level, msg: redactor.text(msg), ...base, ...fields })));
  return {
    info: (msg: string, f?: Record<string, unknown>) => emit("info", msg, f),
    warn: (msg: string, f?: Record<string, unknown>) => emit("warn", msg, f),
    error: (msg: string, f?: Record<string, unknown>) => emit("error", msg, f),
  };
}
export type Logger = ReturnType<typeof logger>;
