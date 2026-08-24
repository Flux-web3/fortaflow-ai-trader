/**
 * A rate limiter the tests can inspect, and a logger the tests can accuse.
 *
 * Both doubles exist for the same reason: the interesting property is not what
 * the code returned, it is what it *did on the way*. An adapter that forgot to
 * take a rate-limit token still returns the right trades in a test — and then
 * gets a production key banned. A worker that logged the provider's error body
 * still syncs correctly — and then writes an API secret into the Supabase log
 * viewer, where it is readable by anyone with dashboard access and is retained
 * for weeks. Neither failure is visible in a return value, so neither is
 * catchable without a double that records.
 */

/* ------------------------------------------------------------------ */
/* Limiter                                                             */
/* ------------------------------------------------------------------ */

/**
 * The limiter contract the injected `AdapterContext.limiter` is expected to
 * satisfy.
 *
 * `weight` is not decoration. Binance prices each endpoint in request weight
 * rather than in requests — a heavy history call can cost fifty times a server
 * time call against the same per-minute budget — so a limiter that counted calls
 * would be wrong by two orders of magnitude on exactly the endpoints a backfill
 * hammers. `penalise` exists so that a 429 teaches the limiter something instead
 * of only being retried.
 */
export interface LimiterLike {
  acquire(weight?: number): Promise<void>;
  penalise(retryAfterMs: number): void;
}

export interface Acquisition {
  weight: number;
  /** `clock.now()` at the moment of the call, when a clock was supplied. */
  at: number | null;
}

export interface FakeLimiterOptions {
  /** Supply the fake clock to timestamp acquisitions against virtual time. */
  clock?: { now(): number };
  /**
   * A fixed wait to charge every `acquire`, in milliseconds. Zero by default, so
   * a limiter is free unless a test is specifically about queueing. When set, the
   * fake sleeps on the supplied clock, which in `auto` mode means virtual time
   * moves and no test actually waits.
   */
  costMs?: number;
}

export class FakeLimiter implements LimiterLike {
  #clock: { now(): number; sleep?(ms: number): Promise<void> } | undefined;
  #costMs: number;

  /** Every `acquire` in call order. */
  readonly acquisitions: Acquisition[] = [];
  /** Every `penalise` in call order, as the retry-after it was told about. */
  readonly penalties: number[] = [];

  constructor(options: FakeLimiterOptions = {}) {
    this.#clock = options.clock;
    this.#costMs = options.costMs ?? 0;
  }

  async acquire(weight = 1): Promise<void> {
    this.acquisitions.push({ weight, at: this.#clock ? this.#clock.now() : null });
    if (this.#costMs > 0 && this.#clock?.sleep) await this.#clock.sleep(this.#costMs);
  }

  penalise(retryAfterMs: number): void {
    this.penalties.push(retryAfterMs);
  }

  /** How many times a token was taken. */
  get callCount(): number {
    return this.acquisitions.length;
  }

  /** The sum of the weights taken — the figure a provider's budget is spent in. */
  get totalWeight(): number {
    return this.acquisitions.reduce((total, entry) => total + entry.weight, 0);
  }

  /**
   * Throw unless the limiter was consulted at least `times` over.
   *
   * The failure this catches is an adapter that calls the transport directly in a
   * loop, which passes every functional test and then trips the provider's ban.
   */
  assertAcquired(times: number): void {
    if (this.acquisitions.length < times) {
      throw new Error(
        `Expected at least ${times} rate-limit acquisition(s) but saw ${this.acquisitions.length}. ` +
          `An adapter that skips the limiter passes its own tests and then gets the key banned.`,
      );
    }
  }

  reset(): void {
    this.acquisitions.length = 0;
    this.penalties.length = 0;
  }
}

export const fakeLimiter = (options?: FakeLimiterOptions): FakeLimiter => new FakeLimiter(options);

/* ------------------------------------------------------------------ */
/* Logger                                                             */
/* ------------------------------------------------------------------ */

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogEntry {
  level: LogLevel;
  message: string;
  /** Structured fields, if the call site supplied any. */
  fields: unknown;
}

/**
 * The logger contract the injected `AdapterContext.log` is expected to satisfy.
 */
export interface LoggerLike {
  debug(message: string, fields?: unknown): void;
  info(message: string, fields?: unknown): void;
  warn(message: string, fields?: unknown): void;
  error(message: string, fields?: unknown): void;
}

export class FakeLogger implements LoggerLike {
  readonly entries: LogEntry[] = [];

  debug(message: string, fields?: unknown): void {
    this.#record("debug", message, fields);
  }

  info(message: string, fields?: unknown): void {
    this.#record("info", message, fields);
  }

  warn(message: string, fields?: unknown): void {
    this.#record("warn", message, fields);
  }

  error(message: string, fields?: unknown): void {
    this.#record("error", message, fields);
  }

  #record(level: LogLevel, message: string, fields: unknown): void {
    this.entries.push({ level, message, fields });
  }

  /** Entries at one level, for "did it warn about the withdrawal permission". */
  at(level: LogLevel): LogEntry[] {
    return this.entries.filter((entry) => entry.level === level);
  }

  /** Every message and field, flattened to one searchable string. */
  text(): string {
    return this.entries
      .map((entry) => `${entry.level} ${entry.message} ${safeStringify(entry.fields)}`)
      .join("\n");
  }

  /** Throw unless some entry's message matches. */
  assertLogged(match: string | RegExp): void {
    const found = this.entries.some((entry) =>
      typeof match === "string" ? entry.message.includes(match) : match.test(entry.message),
    );
    if (!found) {
      throw new Error(
        `No log entry matched ${String(match)}. Entries:\n${this.text() || "  (none)"}`,
      );
    }
  }

  reset(): void {
    this.entries.length = 0;
  }
}

export const fakeLogger = (): FakeLogger => new FakeLogger();

/**
 * Throw if any of `secrets` appears anywhere in what was logged.
 *
 * WHY A SUBSTRING SEARCH OVER THE WHOLE SERIALISED ENTRY
 * The leak that actually happens is never `log.info("key", apiKey)`. It is
 * `log.error("Binance rejected the request", { request })` where `request` is the
 * whole signed request object three levels down, with `X-MBX-APIKEY` still on it.
 * A check that only looked at the message string, or only at the top level of
 * `fields`, would pass. So this flattens everything — message and fields, at
 * every depth — into one string and searches it.
 *
 * Short needles are refused rather than checked. A four-character secret would
 * match by coincidence inside a UUID or a base64 blob and produce a failure
 * nobody can explain, which trains people to delete the assertion. Fixtures
 * should use secrets long enough to be unambiguous, which real ones are.
 */
export function assertNoSecretsLogged(logger: FakeLogger, secrets: readonly string[]): void {
  const haystack = logger.text();
  for (const secret of secrets) {
    if (secret.length < 8) {
      throw new Error(
        `assertNoSecretsLogged was given the needle "${secret}", which is too short to ` +
          `search for without matching by coincidence. Use a realistic secret in the fixture.`,
      );
    }
    if (haystack.includes(secret)) {
      const offender = logger.entries.find((entry) =>
        `${entry.message} ${safeStringify(entry.fields)}`.includes(secret),
      );
      throw new Error(
        `A secret reached the log.\n` +
          `  needle:  ${secret.slice(0, 4)}… (${secret.length} chars)\n` +
          `  level:   ${offender?.level ?? "unknown"}\n` +
          `  message: ${offender?.message ?? "unknown"}\n` +
          `  fields:  ${safeStringify(offender?.fields)}\n` +
          `Log the provider's error *code* and our own request id, never the request.`,
      );
    }
  }
}

/**
 * Throw if any of `secrets` appears in an arbitrary value — a response body about
 * to be returned to the browser, a `raw` payload about to be persisted, or the
 * serialised form of a thrown error including its stack.
 */
export function assertNoSecretsIn(
  value: unknown,
  secrets: readonly string[],
  label = "value",
): void {
  const haystack =
    value instanceof Error
      ? `${value.name} ${value.message} ${value.stack ?? ""} ${safeStringify(value)}`
      : safeStringify(value);
  for (const secret of secrets) {
    if (secret.length < 8) {
      throw new Error(`assertNoSecretsIn needle "${secret}" is too short to search for.`);
    }
    if (haystack.includes(secret)) {
      throw new Error(
        `A secret reached ${label}.\n` +
          `  needle: ${secret.slice(0, 4)}… (${secret.length} chars)\n` +
          `  in:     ${haystack.slice(0, 600)}`,
      );
    }
  }
}

/**
 * `JSON.stringify` that survives what real log fields contain: circular
 * references from a response object holding its own request, `bigint` from a
 * provider's id, `Error` instances whose enumerable properties are empty, and
 * `Map`/`Set`. A serialiser that threw here would turn a leak check into a test
 * failure about the checker.
 */
export function safeStringify(value: unknown): string {
  const seen = new WeakSet<object>();
  try {
    return (
      JSON.stringify(value, (_key, item: unknown) => {
        if (typeof item === "bigint") return `${item.toString()}n`;
        if (item instanceof Error) {
          return { name: item.name, message: item.message, stack: item.stack };
        }
        if (item instanceof Map) return Object.fromEntries(item);
        if (item instanceof Set) return [...item];
        if (typeof item === "object" && item !== null) {
          if (seen.has(item)) return "[circular]";
          seen.add(item);
        }
        return item;
      }) ?? String(value)
    );
  } catch {
    return String(value);
  }
}
