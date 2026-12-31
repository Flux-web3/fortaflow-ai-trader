import { useRef } from "react";

/**
 * Give keyboard focus back to whatever had it when a dialog opened (WCAG 2.4.3).
 *
 * Radix returns focus only to its own Trigger. A dialog opened from state, as the
 * destructive ones here are, has none, so closing it dropped focus on the page body and a
 * keyboard user started again from the top.
 */
export function useReturnFocus() {
  const opener = useRef<HTMLElement | null>(null);
  return {
    remember() {
      opener.current =
        document.activeElement instanceof HTMLElement ? document.activeElement : null;
    },
    restore() {
      if (opener.current?.isConnected) opener.current.focus();
    },
  };
}
