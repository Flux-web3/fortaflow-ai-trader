/** SPR-08 (FFB-016): the picker's copy of the database attribution rule, and error text. */
import { describe, expect, test } from "bun:test";
import {
  attributionProblem,
  explainRowReason,
  explainWriteError,
} from "../../src/lib/journalAttribution/attribution";

const confirmed = {
  id: "v1",
  version: "1.0",
  definitionMd5: "abc",
  confirmation: { confirmedAt: "2024-01-10T12:00:00Z", definitionMd5: "abc" },
};

describe("attributionProblem mirrors journal_attribution_problem", () => {
  test("eligible at or after confirmation", () => {
    expect(attributionProblem(confirmed, "2024-01-10T12:00:00.000Z")).toBeUndefined();
    expect(attributionProblem(confirmed, "2024-01-11T00:00:00Z")).toBeUndefined();
  });
  test("each refusal", () => {
    expect(attributionProblem(confirmed, "2024-01-10T11:59:59Z")).toBe("confirmed-after-entry");
    expect(attributionProblem(confirmed, null)).toBe("no-entry-time");
    expect(attributionProblem({ id: "v2", version: "1.1" }, "2024-02-01T00:00:00Z")).toBe(
      "version-not-confirmed",
    );
    expect(
      attributionProblem(
        { ...confirmed, confirmation: { ...confirmed.confirmation, definitionMd5: "zzz" } },
        "2024-02-01T00:00:00Z",
      ),
    ).toBe("confirmation-definition-mismatch");
    expect(attributionProblem({ version: "1.0" }, "2024-02-01T00:00:00Z")).toBe(
      "version-not-found",
    );
  });
});

describe("database refusals become sentences", () => {
  test("hint codes from the 0027 triggers", () => {
    expect(explainWriteError({ hint: "confirmed-after-entry", code: "55000" })).toContain(
      "confirmed after",
    );
    expect(
      explainWriteError({
        hint: "local-time-ambiguous",
        message: "entry time 2024-11-03 01:30: local-time-ambiguous",
      }),
    ).toMatch(/^The entry time happens twice/);
    expect(explainWriteError({ hint: "local-time-nonexistent", message: "exit time ..." })).toMatch(
      /^The exit time never happened/,
    );
    expect(
      explainWriteError({
        code: "23514",
        message: 'violates check constraint "journal_entries_stop_side_check"',
      }),
    ).toContain("loss side");
    expect(explainWriteError({ message: "something else" })).toBe("something else");
  });
  test("row reasons from import_journal_batch", () => {
    expect(explainRowReason("entry-local-time-nonexistent")).toMatch(
      /^The open time never happened/,
    );
    expect(explainRowReason("duplicate-ticket-in-file")).toContain("same ticket");
    expect(explainRowReason("confirmed-after-entry")).toContain("confirmed after");
  });
});
