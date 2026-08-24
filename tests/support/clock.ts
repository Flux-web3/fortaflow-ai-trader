/**
 * A clock the tests own, so retry, backoff and rate limiting are testable
 * without waiting for them.
 *
 * WHY TIME IS INJECTED
 * The sync engine's backoff schedule is a decision worth asserting on — a retry
 * ladder that quietly collapsed to three immediate attempts would still pass a
 * test that only checked "it eventually succeeded", and would then hammer a
 * provider until the key was banned. Making the schedule observable means the
 * fake records every sleep it was asked for, and a test asserts on the list.
 *
 * WHY SLEEPS RESOLVE IMMEDIATELY BY DEFAULT
 * A real `setTimeout` in a unit test buys nothing and costs the wall-clock sum of
 * every backoff the code under test wanted. In `auto` mode `sleep()` advances the
 * fake's own notion of now by the requested amount and returns an already
 * resolved promise, so a test that exercises four retries with a two-minute
 * ladder finishes in microseconds and `clock.now()` afterwards reflects the two
 * minutes. Nothing under test can tell the difference, because nothing under test
 * may read the real clock — that is what rule 3.1 buys us.
 *
 * `manual` mode exists for the one case `auto` cannot express: code that starts
 * two overlapping waits and where the *order* they finish in is the thing being
 * tested. There, `sleep()` parks until `advance()` passes its deadline.
 */

/**
 * The clock contract the injected `AdapterContext.clock` is expected to satisfy.
 *
 * Kept structural and minimal on purpose. If the architect's `core/clock.ts`
 * lands with extra members, `FakeClock` still satisfies this and still satisfies
 * theirs as long as theirs is a superset in name only; if it renames one of
 * these, this file is the single place that changes.
 */
export interface ClockLike {
  /** Milliseconds since the epoch. */
  now(): number;
  /** An ISO 8601 UTC timestamp for `now()`. */
  iso(): string;
  /** Resolves after at least `ms` have passed. */
  sleep(ms: number): Promise<void>;
}

interface Parked {
  dueAt: number;
  release: () => void;
}

export interface FakeClockOptions {
  /**
   * Where the fake starts. Defaults to 2026-01-05T09:00:00.000Z — a Monday
   * morning, chosen so that a test which accidentally depends on the day of the
   * week fails on a weekday rather than passing by luck at the weekend.
   */
  start?: Date | string | number;
  /**
   * `auto` (the default) resolves every sleep at once and jumps time forward.
   * `manual` parks sleepers until `advance()` reaches their deadline.
   */
  mode?: "auto" | "manual";
}

export class FakeClock implements ClockLike {
  #now: number;
  #mode: "auto" | "manual";
  #parked: Parked[] = [];

  /**
   * Every duration `sleep()` was asked for, in call order. This is the assertion
   * surface for a backoff ladder: `expect(clock.sleeps).toEqual([250, 500, 1000])`.
   */
  readonly sleeps: number[] = [];

  constructor(options: FakeClockOptions = {}) {
    const start = options.start ?? "2026-01-05T09:00:00.000Z";
    this.#now = typeof start === "number" ? start : new Date(start).getTime();
    this.#mode = options.mode ?? "auto";
  }

  now(): number {
    return this.#now;
  }

  iso(): string {
    return new Date(this.#now).toISOString();
  }

  /** A `Date` for the current instant, for code that wants one rather than a number. */
  date(): Date {
    return new Date(this.#now);
  }

  sleep(ms: number): Promise<void> {
    // A negative or non-finite wait is a bug in the code under test — a backoff
    // computed from a malformed `Retry-After` header, most likely — and silently
    // treating it as zero would hide it.
    if (!Number.isFinite(ms) || ms < 0) {
      throw new Error(`sleep() was asked to wait ${ms}ms, which is not a duration.`);
    }
    this.sleeps.push(ms);

    if (this.#mode === "auto") {
      this.#now += ms;
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      this.#parked.push({ dueAt: this.#now + ms, release: resolve });
    });
  }

  /**
   * Move time forward and release everything now due, in due order.
   *
   * The awaited microtask drain is what makes this usable: releasing a promise
   * only queues its continuation, so without yielding here the caller would
   * assert on state its own `await` had not yet reached.
   */
  async advance(ms: number): Promise<void> {
    this.#now += ms;
    const due = this.#parked.filter((entry) => entry.dueAt <= this.#now);
    this.#parked = this.#parked.filter((entry) => entry.dueAt > this.#now);
    due.sort((a, b) => a.dueAt - b.dueAt);
    for (const entry of due) entry.release();
    await drainMicrotasks();
  }

  /** How many sleeps are still parked. Zero at the end of a well-behaved test. */
  get pending(): number {
    return this.#parked.length;
  }

  /** The sum of every sleep asked for — "how long would this have taken for real". */
  get sleptTotal(): number {
    return this.sleeps.reduce((total, ms) => total + ms, 0);
  }

  reset(): void {
    this.sleeps.length = 0;
    this.#parked = [];
  }
}

/**
 * Let every already-resolved promise continuation run.
 *
 * Two turns rather than one because the code under test is usually two awaits
 * deep — transport resolves, the retry loop resumes, the engine resumes — and a
 * single turn leaves the outermost one unobserved.
 */
export async function drainMicrotasks(turns = 2): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) await Promise.resolve();
}

export const fakeClock = (options?: FakeClockOptions): FakeClock => new FakeClock(options);
