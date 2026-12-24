/** FFB-048: the export is complete or not produced, and the file opens everywhere. */
import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildExport, toCsv, type ExportSource } from "../../src/lib/account/buildExport.ts";
import {
  EXPORT_TABLES,
  NOT_EXPORTED,
  NOT_EXPORTED_ELSEWHERE,
} from "../../src/lib/account/exportRegistry.ts";
import { crc32, zip } from "../../src/lib/account/zip.ts";

const source = (over: Partial<ExportSource> = {}): ExportSource => ({
  coverage: async () => ({ held: { "public.strategies": 1 }, copies: {}, unchecked: {} }),
  rows: async ({ table }) =>
    table === "strategies"
      ? [{ id: "s1", name: '=HYPERLINK("x")', nested: { a: 1 }, risk: -2, note: "é, two" }]
      : table === "product_events"
        ? null
        : [],
  files: async () => [{ name: "chart.png", bytes: new Uint8Array([1, 2, 3]) }],
  ...over,
});

describe("buildExport", () => {
  test("lists every part with a count and checksum, and what is left out", async () => {
    const { manifest, entries } = await buildExport(source(), new Date("2026-01-02T00:00:00Z"));
    expect(Object.keys(manifest.tables)).toHaveLength(EXPORT_TABLES.length - 1);
    expect(manifest.tables["product_events"]).toBeUndefined();
    expect(manifest.tables["strategies"]?.rows).toBe(1);
    expect(manifest.uploadedFiles).toEqual([
      {
        name: "chart.png",
        bytes: 3,
        sha256: new Bun.CryptoHasher("sha256").update(new Uint8Array([1, 2, 3])).digest("hex"),
      },
    ]);
    expect(manifest.notExported).toEqual({ ...NOT_EXPORTED, ...NOT_EXPORTED_ELSEWHERE });
    expect(manifest).toMatchObject({ complete: true, missing: [], copies: {} });
    expect(JSON.stringify(manifest)).toBe(
      new TextDecoder()
        .decode(entries.find((e) => e.name === "manifest.json")!.bytes)
        .replace(/\n\s*/g, "")
        .replaceAll('": ', '":'),
    );
    const readme = new TextDecoder().decode(entries.find((e) => e.name === "README.txt")!.bytes);
    expect(readme).toContain("broker_credentials");
  });

  test("anything held that is neither in the file nor listed is named, first thing", async () => {
    const { manifest, entries } = await buildExport(
      source({
        coverage: async () => ({
          held: {
            "public.strategies": 3,
            "public.brand_new": 2,
            "public.broker_credentials": 1,
            "auth.users": 1,
            "auth.brand_new": 1,
            "storage.objects": 2,
          },
          copies: { "old.profiles": [{ id: "me" }] },
          unchecked: { unknown_table: 1, unreadable: 2 },
        }),
      }),
    );
    expect(manifest.complete).toBe(false);
    expect(manifest.missing).toEqual([
      "2 of 3 records in public.strategies",
      "2 of 2 records in public.brand_new",
      "1 of 1 records in auth.brand_new",
      "1 of 2 records in storage.objects",
      "1 place we could not check (unknown table)",
      "2 places we could not check (unreadable)",
    ]);
    expect(manifest.copies["old.profiles"]?.rows).toBe(1);
    const text = (name: string) =>
      new TextDecoder().decode(entries.find((e) => e.name === name)!.bytes);
    expect(text("README.txt").split("\r\n")[2]).toStartWith("THIS FILE IS INCOMPLETE");
    expect(JSON.parse(text("copies/old.profiles.json"))).toEqual([{ id: "me" }]);
  });

  test("a failed read or file stops the export", async () => {
    const broken = async () => {
      throw new Error("Could not read");
    };
    await expect(buildExport(source({ rows: broken }))).rejects.toThrow("Could not read");
    await expect(buildExport(source({ coverage: broken }))).rejects.toThrow("Could not read");
    await expect(buildExport(source({ files: broken }))).rejects.toThrow("Could not read");
  });

  test("no secret-bearing table is exported", () => {
    const tables = EXPORT_TABLES.map((t) => t.table);
    for (const secret of [
      "broker_credentials",
      "provider_credentials",
      "connector_devices",
      "connector_pairings",
    ]) {
      expect(tables).not.toContain(secret);
      expect(NOT_EXPORTED[secret]).toBeTruthy();
    }
  });
});

describe("toCsv", () => {
  test("quotes, keeps numbers, and disarms formulas", () => {
    expect(toCsv([{ a: "=1+1", b: -2, c: "-3.5", d: 'say "hi"', e: null, f: { k: 1 } }])).toBe(
      'a,b,c,d,e,f\r\n\'=1+1,-2,-3.5,"say ""hi""",,"{""k"":1}"',
    );
  });
});

describe("zip", () => {
  test("crc32 matches the published check value", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
  });

  test("an independent reader finds it sound and gets the same bytes", () => {
    const dir = mkdtempSync(join(tmpdir(), "ff-zip-"));
    try {
      const file = join(dir, "x.zip");
      const bytes = new Uint8Array(70_000).map((_, i) => i % 251);
      writeFileSync(
        file,
        zip([
          { name: "data/é.bin", bytes },
          { name: "empty", bytes: new Uint8Array() },
        ]),
      );
      const script =
        "import sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\n" +
        "assert z.namelist()==['data/é.bin','empty'],z.namelist()\n" +
        "open(sys.argv[2],'wb').write(z.read('data/é.bin'))";
      execFileSync("python3", ["-I", "-c", script, file, join(dir, "out")]);
      expect(new Uint8Array(readFileSync(join(dir, "out")))).toEqual(bytes);
    } finally {
      rmSync(dir, { recursive: true });
    }
  });
});
