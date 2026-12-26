/**
 * The sign-in page hides an OAuth button only when the Supabase project explicitly
 * reports that provider as off (staging has no Google client), and keeps it whenever the
 * answer is unknown: `getEnabledProviders` fails open by design, and a diagnostic that
 * could not be reached must not remove a working sign-in from production.
 */
import { describe, expect, test } from "bun:test";
import { isProviderOffered } from "../../../src/lib/services/authService.ts";

describe("isProviderOffered", () => {
  test("hidden when the project reports the provider off", () => {
    expect(isProviderOffered({ google: false, email: true }, "google")).toBe(false);
  });

  test("shown when the project reports it on", () => {
    expect(isProviderOffered({ google: true }, "google")).toBe(true);
  });

  test("shown when the settings call failed (empty answer): fail open", () => {
    expect(isProviderOffered({}, "google")).toBe(true);
  });

  test("shown when the provider is simply not listed", () => {
    expect(isProviderOffered({ github: false }, "google")).toBe(true);
  });
});
