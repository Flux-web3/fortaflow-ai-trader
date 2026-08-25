import { useEffect, useState } from "react";

/**
 * Trails `value` by `delay`, so an expensive consumer sees a typing pause
 * instead of every keystroke.
 *
 * The point of this is what it is used *for*, not the debounce itself. A search
 * box that feeds a query key directly fires a request per character — "breakout"
 * is eight round trips, seven of which are already obsolete when they land, and
 * they can resolve out of order. Debouncing the key rather than the input keeps
 * the field fully controlled and instantly responsive while only the fetch waits.
 *
 * The timer is cleared on every change, so a fast typist causes exactly one
 * trailing update. `delay` is a dependency too: changing it restarts the wait
 * rather than leaving a stale timer to fire on the old schedule.
 */
export function useDebouncedValue<T>(value: T, delay: number): T {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);

  return debounced;
}
