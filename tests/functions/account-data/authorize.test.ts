/** The two limits have no default, because nobody has approved a number. */
import { expect, test } from "bun:test";
import { changedRecently, limitsFrom } from "../../../supabase/functions/account-data/authorize.ts";

test("without a sensible number for both, nothing can be deleted", () => {
  const limits = (signIn?: string, hold?: string) => () =>
    limitsFrom((name) => (name.endsWith("SECONDS") ? signIn : hold));
  expect(limits("300", "24")()).toEqual({ signIn: 300, hold: 24 });
  expect(limits("60", "1")()).toEqual({ signIn: 60, hold: 1 });
  for (const bad of [
    undefined,
    "",
    "0",
    "59",
    "901",
    "-300",
    "5e2",
    "300.5",
    " 300",
    "0x12c",
    "NaN",
    "Infinity",
  ])
    expect(limits(bad, "24")).toThrow("ACCOUNT_DELETION_SIGN_IN_SECONDS must be");
  for (const bad of [undefined, "", "0", "169", "-1", "1.5", "24h"])
    expect(limits("300", bad)).toThrow("ACCOUNT_DELETION_HOLD_HOURS must be");
});

test("a change counts until the time is over, and an answer that is not a time counts too", () => {
  const now = Date.parse("2026-06-02T00:00:00Z") / 1000;
  expect(changedRecently(null, now, 24)).toBe(false);
  expect(changedRecently("2026-05-31T23:59:59Z", now, 24)).toBe(false);
  for (const at of ["2026-06-01T00:00:00Z", "2026-06-01T23:59:59Z", "2027-01-01T00:00:00Z"])
    expect(changedRecently(at, now, 24)).toBe(true);
  for (const odd of [undefined, "", "yesterday", 0, false, {}])
    expect(changedRecently(odd, now, 24)).toBe(true);
});
