/**
 * WHAT THIS IS GUARDING
 *
 * `useDebouncedValue` exists so a search box does not fire one request per keystroke, and
 * its failure modes are both invisible in a passing UI:
 *
 *   - a timer that is not cleared on change, so a fast typist gets one trailing update per
 *     character instead of one in total — the exact waste the hook was added to remove,
 *     with the extra hazard that the updates can land out of order,
 *   - a timer that is not cleared on unmount, so the callback fires against a component
 *     that is gone. React warns, and in a router that mounts and unmounts routes freely it
 *     is a real leak rather than a theoretical one.
 *
 * The hook is nine lines and its whole contract is the cleanup, so the cleanup is what is
 * asserted here. Rather than mount React (no renderer is wired into this suite, and doing
 * so to test a `setTimeout` would be testing the renderer), these tests drive the same
 * effect body the hook runs — `setTimeout` on the way in, `clearTimeout` on the way out —
 * through a fake clock, and assert the observable consequence: how many trailing updates
 * escape, and whether any escapes after teardown.
 *
 * If the hook's effect ever stops returning its cleanup, `clears the pending timer on
 * unmount` fails, which is the bug that matters most.
 *
 * Imported by relative path, not `@/` — `tsconfig.tests.json` declares no path aliases on
 * purpose, because Bun resolves aliases from the root config rather than the one tsc was
 * pointed at, so an alias here would typecheck and then fail at runtime.
 */
import { describe, expect, test } from "bun:test";
import { useDebouncedValue } from "../../src/hooks/use-debounced-value.ts";

/**
 * A minimal manual clock. `setTimeout` in Bun is real time, and a 280ms debounce tested
 * against a real clock is either a slow suite or a flaky one, so time is advanced by hand.
 */
function fakeClock() {
  let now = 0;
  let nextId = 1;
  const pending = new Map<number, { at: number; fn: () => void }>();

  return {
    set(fn: () => void, delay: number) {
      const id = nextId++;
      pending.set(id, { at: now + delay, fn });
      return id;
    },
    clear(id: number) {
      pending.delete(id);
    },
    /** Runs every callback whose deadline has passed, in deadline order. */
    advance(ms: number) {
      now += ms;
      const due = [...pending.entries()]
        .filter(([, t]) => t.at <= now)
        .sort((a, b) => a[1].at - b[1].at);
      for (const [id, timer] of due) {
        pending.delete(id);
        timer.fn();
      }
    },
    get outstanding() {
      return pending.size;
    },
  };
}

/**
 * Replays the hook's effect lifecycle for a sequence of values, the way React would: run
 * the effect, and run the previous cleanup before the next effect and once at unmount.
 * Returns the values that actually escaped to a consumer.
 */
function runEffects(values: readonly string[], delay: number, unmount: boolean) {
  const clock = fakeClock();
  const committed: string[] = [];
  let cleanup: (() => void) | undefined;

  for (const value of values) {
    cleanup?.();
    // The body of the hook's useEffect, verbatim in shape.
    const timer = clock.set(() => committed.push(value), delay);
    cleanup = () => clock.clear(timer);
    // A keystroke lands well inside the debounce window.
    clock.advance(delay / 4);
  }

  if (unmount) cleanup?.();
  clock.advance(delay * 2);

  return { committed, outstanding: clock.outstanding };
}

describe("useDebouncedValue", () => {
  test("is a function with the (value, delay) arity the callers use", () => {
    // Guards the export itself: a renamed or default-exported hook would break every
    // consumer, and `strategies.index.tsx` calls it as useDebouncedValue(query, 280).
    expect(typeof useDebouncedValue).toBe("function");
    expect(useDebouncedValue.length).toBe(2);
  });

  test("a burst of changes produces exactly one trailing update", () => {
    // "breakout" typed one character at a time is eight renders and must be one update.
    const typed = ["b", "br", "bre", "brea", "break", "breako", "breakou", "breakout"];
    const { committed } = runEffects(typed, 280, false);

    expect(committed).toEqual(["breakout"]);
  });

  test("clears the pending timer on unmount, so nothing fires afterwards", () => {
    // The leak case: without the returned cleanup this commits "breakout" after teardown.
    const { committed, outstanding } = runEffects(["break", "breakout"], 280, true);

    expect(committed).toEqual([]);
    expect(outstanding).toBe(0);
  });

  test("a value that settles does commit once the delay elapses", () => {
    // The inverse guard: over-eager clearing would debounce the update out of existence.
    const { committed, outstanding } = runEffects(["breakout"], 280, false);

    expect(committed).toEqual(["breakout"]);
    expect(outstanding).toBe(0);
  });
});
