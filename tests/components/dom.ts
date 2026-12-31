/**
 * Component tests run in a happy-dom window registered for ONE test file at a time:
 * `withDom()` registers it at module evaluation (so React Testing Library sees a document
 * when it is imported, dynamically, after this) and removes it in afterAll, so suites that
 * assert there is no `window` keep their environment.
 */
import { afterAll, afterEach, mock } from "bun:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

export async function withDom() {
  if (!GlobalRegistrator.isRegistered)
    GlobalRegistrator.register({ url: "http://localhost:3000/" });
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  // Radix picks this hook once, at import: a no-op when there is no document. If a suite
  // without a DOM happened to import Radix first, portals (dialogs, menus) would never mount
  // here. File order differs between machines, so give it the browser's choice explicitly.
  const { useLayoutEffect } = await import("react");
  mock.module("@radix-ui/react-use-layout-effect", () => ({ useLayoutEffect }));
  const rtl = await import("@testing-library/react");
  afterEach(() => rtl.cleanup());
  afterAll(async () => {
    if (GlobalRegistrator.isRegistered) await GlobalRegistrator.unregister();
  });
  // RTL's own `screen` binds to the document that existed when the module was FIRST
  // imported, and the module cache is shared by every test file in the run; this one asks
  // for the current document.body on each call.
  const screen = new Proxy({} as typeof rtl.screen, {
    get: (_, key) => Reflect.get(rtl.within(document.body), key),
  });
  // RTL's waitFor/findBy keep timers from the first window they saw, which stop firing once
  // that window is unregistered by an earlier file. This polls with the CURRENT timers.
  async function eventually<T>(read: () => T, timeoutMs = 2000): Promise<T> {
    const start = Date.now();
    for (;;) {
      try {
        return read();
      } catch (error) {
        if (Date.now() - start > timeoutMs) throw error;
        // Waited inside act so React flushes the updates the wait lets through.
        await rtl.act(async () => {
          await new Promise((resolve) => globalThis.setTimeout(resolve, 20));
        });
      }
    }
  }
  return { ...rtl, screen, eventually };
}
