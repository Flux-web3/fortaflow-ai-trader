/** Coming back from Google to the deletion dialog: only the same person, and not for long. */
import { afterAll, beforeEach, expect, test } from "bun:test";
import {
  deletionReturn,
  forgetDeletion,
  rememberDeletion,
} from "../../src/lib/account/deletionReturn.ts";

const kept = new Map<string, string>();
const real = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
Object.defineProperty(globalThis, "sessionStorage", {
  configurable: true,
  value: {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => kept.set(k, v),
    removeItem: (k: string) => kept.delete(k),
  },
});
afterAll(() => {
  if (real) Object.defineProperty(globalThis, "sessionStorage", real);
  else delete (globalThis as { sessionStorage?: unknown }).sessionStorage;
});
beforeEach(() => kept.clear());

test("the same person, another one, nobody", () => {
  expect(deletionReturn("a")).toBeNull();
  rememberDeletion("a", 1000);
  expect(deletionReturn("a", 2000)).toBe("same");
  expect(deletionReturn("b", 2000)).toBe("other");
  forgetDeletion();
  expect(deletionReturn("a", 2000)).toBeNull();
});
test("not after ten minutes, not from the future, not damaged", () => {
  rememberDeletion("a", 1000);
  expect(deletionReturn("a", 1000 + 600_000)).toBe("same");
  expect(deletionReturn("a", 1001 + 600_000)).toBeNull();
  expect(deletionReturn("a", 999)).toBeNull();
  for (const text of ["{", "null", "1", '{"userId":1,"at":1}', '{"userId":"a"}']) {
    for (const key of ["fortaflow-return-to-deletion"]) kept.set(key, text);
    expect(deletionReturn("a", 1000)).toBeNull();
  }
});
