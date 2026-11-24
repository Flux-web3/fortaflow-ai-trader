/** FFB-006 / 0023 G9: the one version-label rule, identical to public.strategy_version_label(). */
import { describe, expect, test } from "bun:test";
import {
  canonicalVersion,
  compareVersions,
  currentVersionRow,
  formatVersion,
  sameVersion,
} from "../../../src/lib/strategy/versionLabel.ts";

describe("canonicalVersion", () => {
  test("accepts canonical N.N and the single legacy spelling vN.N", () => {
    expect(canonicalVersion("1.0")).toBe("1.0");
    expect(canonicalVersion("1.10")).toBe("1.10");
    expect(canonicalVersion("12.3")).toBe("12.3");
    expect(canonicalVersion("0.1")).toBe("0.1");
    expect(canonicalVersion("v1.0")).toBe("1.0");
    expect(canonicalVersion("v2.17")).toBe("2.17");
  });
  test("refuses everything else instead of rewriting it", () => {
    for (const bad of [
      "vv1.0",
      "V1.0",
      "1.01",
      "01.0",
      "1",
      "1.0.0",
      "v",
      "",
      " 1.0",
      "1.0 ",
      "v 1.0",
      "1.a",
      "1234567890.0",
    ]) {
      expect(canonicalVersion(bad)).toBeNull();
    }
    expect(canonicalVersion(null)).toBeNull();
    expect(canonicalVersion(undefined)).toBeNull();
  });
});

describe("display and comparison", () => {
  test("formatVersion adds exactly one v: never vv", () => {
    expect(formatVersion("1.0")).toBe("v1.0");
    expect(formatVersion("v1.0")).toBe("v1.0");
    expect(formatVersion("1.1")).toBe("v1.1");
    expect(formatVersion("vv1.0")).toBe("vv1.0"); // malformed: shown as stored, not "vvv1.0"
  });
  test("sameVersion follows the rule; malformed labels never match", () => {
    expect(sameVersion("v1.0", "1.0")).toBe(true);
    expect(sameVersion("1.1", "1.10")).toBe(false);
    expect(sameVersion("vv1.0", "vv1.0")).toBe(false);
  });
  test("compareVersions is numeric (1.9 < 1.10), malformed last", () => {
    expect(["1.10", "1.9", "v1.2", "2.0"].sort(compareVersions)).toEqual([
      "v1.2",
      "1.9",
      "1.10",
      "2.0",
    ]);
    expect(compareVersions("bad", "1.0")).toBeGreaterThan(0);
  });
});

describe("currentVersionRow (by label, never by position)", () => {
  const rows = [
    { id: "a", version: "1.0" },
    { id: "b", version: "1.1" },
  ];
  test("a legacy v1.0 strategy resolves its 1.0 row, not the last row", () => {
    expect(currentVersionRow({ version: "v1.0", versions: rows })).toEqual({
      ok: true,
      row: rows[0]!,
    });
  });
  test("missing, ambiguous and malformed are reported, not guessed", () => {
    expect(currentVersionRow({ version: "1.2", versions: rows })).toEqual({
      ok: false,
      reason: "missing",
    });
    expect(
      currentVersionRow({ version: "1.0", versions: [...rows, { id: "c", version: "v1.0" }] }),
    ).toEqual({ ok: false, reason: "ambiguous" });
    expect(currentVersionRow({ version: "vv1.1", versions: rows })).toEqual({
      ok: false,
      reason: "malformed",
    });
  });
});
