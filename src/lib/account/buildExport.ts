/**
 * Builds the account export. Pure: rows and files come in through `source`.
 *
 * Nothing is left out quietly. Any read that fails stops the export. The server also says what
 * it holds (0032): everything there is either in the file, listed as left out with a reason, or
 * makes the file say, first thing, that it is incomplete.
 */
import {
  EXPORT_TABLES,
  NOT_EXPORTED,
  NOT_EXPORTED_ELSEWHERE,
  NOT_ON_THE_SERVER,
  type ExportTable,
} from "./exportRegistry";
import type { ZipEntry } from "./zip";

export type Row = Record<string, unknown>;

/** What the server holds for the person, whatever the export knows about (my_data_coverage). */
export interface Coverage {
  /** Rows by place, such as `public.strategies`. */
  held: Record<string, number>;
  /** Disconnected copies the app cannot reach by itself, with the person's rows. */
  copies: Record<string, Row[]>;
  /** Places nobody has classified, counted by what is wrong. */
  unchecked: Record<string, number>;
}

export interface ExportSource {
  coverage(): Promise<Coverage>;
  /** Every row of a table that belongs to the person, or null when the table does not exist. */
  rows(table: ExportTable): Promise<Row[] | null>;
  /** Every uploaded file, by its path inside the person's own folder. */
  files(): Promise<{ name: string; bytes: Uint8Array }[]>;
}

export interface ExportManifest {
  format: "fortaflow-account-export";
  formatVersion: 2;
  generatedAt: string;
  /** False when `missing` is not empty. */
  complete: boolean;
  /** What is held, or may be, and is not in this file. */
  missing: string[];
  tables: Record<string, { rows: number; sha256: string }>;
  /** Backup copies of your records that are not part of the app. */
  copies: Record<string, { rows: number; sha256: string }>;
  uploadedFiles: { name: string; bytes: number; sha256: string }[];
  notExported: Record<string, string>;
  notHeldByFortaFlow: string;
}

const encoder = new TextEncoder();

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new Uint8Array(bytes));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/**
 * RFC 4180. Text a spreadsheet would run as a formula gets a leading apostrophe; the JSON
 * file next to it always holds the exact value.
 */
export function toCsv(rows: readonly Row[]): string {
  const columns = [...new Set(rows.flatMap((row) => Object.keys(row)))];
  const cell = (value: unknown): string => {
    if (value === null || value === undefined) return "";
    let text = typeof value === "object" ? JSON.stringify(value) : String(value);
    if (typeof value === "string" && /^[=+\-@\t\r]/.test(text) && !Number.isFinite(Number(text))) {
      text = `'${text}`;
    }
    return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  return [columns, ...rows.map((row) => columns.map((c) => row[c]))]
    .map((line) => line.map(cell).join(","))
    .join("\r\n");
}

export async function buildExport(
  source: ExportSource,
  now = new Date(),
): Promise<{ manifest: ExportManifest; entries: ZipEntry[] }> {
  const entries: ZipEntry[] = [];
  const manifest: ExportManifest = {
    format: "fortaflow-account-export",
    formatVersion: 2,
    generatedAt: now.toISOString(),
    complete: true,
    missing: [],
    tables: {},
    copies: {},
    uploadedFiles: [],
    notExported: { ...NOT_EXPORTED, ...NOT_EXPORTED_ELSEWHERE },
    notHeldByFortaFlow: NOT_ON_THE_SERVER,
  };

  // Asked first, so that a record removed or added meanwhile can only make the file say too much
  // is missing, never too little.
  const coverage = await source.coverage();

  for (const table of EXPORT_TABLES) {
    const rows = await source.rows(table);
    if (rows === null) continue; // not part of this deployment, so nothing is held in it
    const json = encoder.encode(JSON.stringify(rows, null, 2));
    entries.push({ name: `data/${table.table}.json`, bytes: json });
    if (rows.length > 0) {
      entries.push({ name: `csv/${table.table}.csv`, bytes: encoder.encode(toCsv(rows)) });
    }
    manifest.tables[table.table] = { rows: rows.length, sha256: await sha256(json) };
  }

  for (const { name, bytes } of await source.files()) {
    entries.push({ name: `files/${name}`, bytes });
    manifest.uploadedFiles.push({ name, bytes: bytes.length, sha256: await sha256(bytes) });
  }

  for (const [place, rows] of Object.entries(coverage.copies)) {
    const json = encoder.encode(JSON.stringify(rows, null, 2));
    entries.push({ name: `copies/${place}.json`, bytes: json });
    manifest.copies[place] = { rows: rows.length, sha256: await sha256(json) };
  }

  for (const [place, held] of Object.entries(coverage.held)) {
    const name = place.replace(/^public\./, "");
    const included =
      place === "storage.objects"
        ? manifest.uploadedFiles.length
        : place.startsWith("public.")
          ? (manifest.tables[name]?.rows ?? 0)
          : (manifest.copies[place]?.rows ?? 0);
    if (included >= held || name in NOT_EXPORTED || place in NOT_EXPORTED_ELSEWHERE) continue;
    manifest.missing.push(`${held - included} of ${held} records in ${place}`);
  }
  for (const [problem, places] of Object.entries(coverage.unchecked)) {
    manifest.missing.push(
      `${places} ${places === 1 ? "place" : "places"} we could not check (${problem.replaceAll("_", " ")})`,
    );
  }
  manifest.complete = manifest.missing.length === 0;

  const readme = [
    "Your FortaFlow data",
    "",
    ...(manifest.complete
      ? []
      : [
          "THIS FILE IS INCOMPLETE. FortaFlow holds, or may hold, more about you:",
          ...manifest.missing.map((what) => `- ${what}`),
          "Ask us for the rest.",
          "",
        ]),
    `Created ${manifest.generatedAt}.`,
    "",
    "data/      Every record held for your account, one JSON file per kind. These are exact.",
    "csv/       The same records for a spreadsheet. Text that a spreadsheet would treat as a",
    "           formula starts with an apostrophe.",
    "copies/    Backup copies of your records that are not part of the app, if there are any.",
    "files/     Images you attached to journal entries.",
    "manifest.json  What is in this file, how many records, and a checksum for each part.",
    "",
    "Records are read one kind after another, so avoid changing data while exporting.",
    "Backtest results are historical simulations under the recorded assumptions, not predictions.",
    "",
    "Not included:",
    ...Object.entries(manifest.notExported).map(([table, why]) => `- ${table}: ${why}`),
    `- ${NOT_ON_THE_SERVER}`,
    "",
  ].join("\r\n");
  return {
    manifest,
    entries: [
      { name: "README.txt", bytes: encoder.encode(readme) },
      { name: "manifest.json", bytes: encoder.encode(JSON.stringify(manifest, null, 2)) },
      ...entries,
    ],
  };
}
