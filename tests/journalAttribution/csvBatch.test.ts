/**
 * SPR-08 (FFB-015): the CSV -> import_journal_batch payload. Every source line is sent (no
 * client-side dedupe), times are wall-clock text read with the declared order, and a stop
 * on the wrong side of entry is not stored.
 */
import { describe, expect, test } from "bun:test";
import { readCsv } from "../../src/lib/import/csv";
import { detectMapping } from "../../src/lib/import/brokers";
import { buildBatchRows, timeColumnsDateOrder } from "../../src/lib/journalAttribution/csvBatch";

const csv = [
  "Ticket,Open Time,Type,Symbol,Volume,Open Price,S/L,Close Time,Close Price,Profit",
  "1001,01.03.2024 10:00,buy,EURUSD,0.10,1.10000,1.09800,01.03.2024 12:00,1.10100,10.00",
  "1002,01.03.2024 10:00,buy,EURUSD,0.10,1.10000,1.09800,01.03.2024 12:00,1.10100,10.00",
  ",01.03.2024 11:00,balance,,,,,,,500",
  "1003,13.03.2024 09:00,sell,GBPUSD,0.10,1.30000,1.29000,13.03.2024 10:00,1.29900,10.00",
  "1004,14.03.2024 09:00,buy,EURUSD,0.10,1.10000,,14.03.24 10:00,1.10100,10.00",
].join("\n");

function build() {
  const read = readCsv(csv);
  if (!read.ok) throw new Error(read.error);
  const { mapping } = detectMapping(read.table.columns);
  return { table: read.table, mapping };
}

describe("buildBatchRows", () => {
  test("the column proves day-first from 13.03.2024", () => {
    const { table, mapping } = build();
    expect(timeColumnsDateOrder(table, mapping)).toMatchObject({ kind: "proved", order: "dmy" });
  });
  test("every line is sent; identical trades are both kept for the server to number", () => {
    const { table, mapping } = build();
    const { rows } = buildBatchRows({
      table,
      mapping,
      dateOrder: "dmy",
      timeZoneKind: "iana",
      timeZone: "Europe/Athens",
      fileName: "h.csv",
    });
    expect(rows).toHaveLength(5);
    expect(rows.filter((r) => r.entry).length).toBe(3);
    expect(rows[0]!.entry).toMatchObject({
      entered_local: "2024-03-01 10:00:00",
      exited_local: "2024-03-01 12:00:00",
      stop_price: 1.098,
      pnl: 10,
    });
    expect(rows[1]!.entry).toBeDefined();
    expect(rows[2]!.skip).toEqual({
      reason: "Not a trade: the balance line in your statement.",
      benign: true,
    });
    expect(rows[0]!.cells).toEqual([
      "1001",
      "01.03.2024 10:00",
      "buy",
      "EURUSD",
      "0.10",
      "1.10000",
      "1.09800",
      "01.03.2024 12:00",
      "1.10100",
      "10.00",
    ]);
  });
  test("a stop on the profit side is not stored; a two-digit year is refused, not guessed", () => {
    const { table, mapping } = build();
    const { rows, notes } = buildBatchRows({
      table,
      mapping,
      dateOrder: "dmy",
      timeZoneKind: "utc",
      timeZone: "UTC",
      fileName: "h.csv",
    });
    // GBPUSD sell with S/L below entry: wrong side for a short.
    expect(rows[3]!.entry!.stop_price).toBeNull();
    expect(notes.find((n) => n.rowNumber === rows[3]!.row_number)?.warnings[0]).toContain(
      "not on the loss side",
    );
    expect(rows[4]!.skip?.reason).toContain("two-digit year");
  });
  test("the session label comes from the open time in the declared zone", () => {
    const { table, mapping } = build();
    const athens = buildBatchRows({
      table,
      mapping,
      dateOrder: "dmy",
      timeZoneKind: "iana",
      timeZone: "Europe/Athens",
      fileName: "h.csv",
    });
    // 10:00 Athens = 08:00 UTC -> London
    expect(athens.rows[0]!.entry!.session).toBe("London");
  });
});
