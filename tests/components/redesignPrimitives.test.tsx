/**
 * Primitives added for the Phase 3 form redesign, and the import page's step logic.
 *
 * - Segmented is a radio group: one tab stop, arrow keys move and select, aria-checked
 *   carries the state.
 * - FormSection labels its region by its heading; Field ties the label to the control.
 * - StepProgress marks the current step with aria-current and says each state in words.
 * - The import stepper and "still needed" list read the importer's own field lists.
 */
import { describe, expect, test } from "bun:test";
import { useState } from "react";
import { withDom } from "./dom";
import {
  importStepStatus,
  missingImportFields,
} from "../../src/components/journal/importProgress.ts";
import { mappingIsComplete, type ColumnMapping } from "../../src/lib/import/index.ts";

const { render, screen, fireEvent } = await withDom();
const { Segmented } = await import("../../src/components/ui/segmented.tsx");
const { FormSection, Field, StepProgress } =
  await import("../../src/components/ui/form-section.tsx");

function Direction() {
  const [value, setValue] = useState<"long" | "short">("long");
  return (
    <Segmented
      label="Direction"
      value={value}
      onChange={setValue}
      options={[
        { value: "long", label: "Long" },
        { value: "short", label: "Short" },
      ]}
    />
  );
}

describe("Segmented", () => {
  test("is a named radio group with one tab stop on the selected option", () => {
    render(<Direction />);
    expect(screen.getByRole("radiogroup", { name: "Direction" })).toBeTruthy();
    const long = screen.getByRole("radio", { name: "Long" });
    const short = screen.getByRole("radio", { name: "Short" });
    expect(long.getAttribute("aria-checked")).toBe("true");
    expect(long.getAttribute("tabindex")).toBe("0");
    expect(short.getAttribute("tabindex")).toBe("-1");
  });

  test("arrow keys move the selection and wrap", () => {
    render(<Direction />);
    const long = screen.getByRole("radio", { name: "Long" });
    fireEvent.keyDown(long, { key: "ArrowRight" });
    expect(screen.getByRole("radio", { name: "Short" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(screen.getByRole("radio", { name: "Short" }), { key: "ArrowRight" });
    expect(screen.getByRole("radio", { name: "Long" }).getAttribute("aria-checked")).toBe("true");
    fireEvent.keyDown(screen.getByRole("radio", { name: "Long" }), { key: "ArrowLeft" });
    expect(screen.getByRole("radio", { name: "Short" }).getAttribute("aria-checked")).toBe("true");
  });

  test("click selects", () => {
    render(<Direction />);
    fireEvent.click(screen.getByRole("radio", { name: "Short" }));
    expect(screen.getByRole("radio", { name: "Short" }).getAttribute("aria-checked")).toBe("true");
  });
});

describe("FormSection and Field", () => {
  test("the section is a region named by its heading, the step is decorative", () => {
    render(
      <FormSection id="trade" step={1} title="The trade" description="What you traded.">
        <Field label="Entry price" htmlFor="entry" required>
          <input id="entry" />
        </Field>
      </FormSection>,
    );
    expect(screen.getByRole("region", { name: "The trade" })).toBeTruthy();
    expect(screen.getByText("01").getAttribute("aria-hidden")).toBe("true");
    expect(screen.getByLabelText(/Entry price/)).toBeTruthy();
  });
});

describe("import progress", () => {
  const complete: ColumnMapping = {
    symbol: 0,
    direction: 1,
    entryPrice: 2,
    exitPrice: 3,
    profit: 4,
    closeTime: 5,
  };

  test("step status follows the file and the mapping", () => {
    const none = { hasTable: false, mappingComplete: false };
    const table = { hasTable: true, mappingComplete: false };
    const ready = { hasTable: true, mappingComplete: true };
    expect(importStepStatus("upload", none)).toBe("current");
    expect(importStepStatus("match", none)).toBe("upcoming");
    expect(importStepStatus("upload", table)).toBe("done");
    expect(importStepStatus("match", table)).toBe("current");
    expect(importStepStatus("review", ready)).toBe("current");
    expect(importStepStatus("match", ready)).toBe("done");
  });

  test("nothing is listed as missing exactly when the importer calls the mapping complete", () => {
    expect(mappingIsComplete(complete)).toBe(true);
    expect(missingImportFields(complete)).toEqual([]);
    const withOpenTime: ColumnMapping = { ...complete, openTime: 5 };
    delete withOpenTime.closeTime;
    expect(mappingIsComplete(withOpenTime)).toBe(true);
    expect(missingImportFields(withOpenTime)).toEqual([]);
  });

  test("names each missing required column, and the time pair as one need", () => {
    const partial: ColumnMapping = { symbol: 0, direction: 1, entryPrice: 2 };
    expect(mappingIsComplete(partial)).toBe(false);
    expect(missingImportFields(partial)).toEqual([
      "exit price",
      "profit",
      "a close time or open time",
    ]);
  });

  test("size is never demanded: it is optional in the importer", () => {
    expect(missingImportFields({}).join(" ")).not.toContain("volume");
  });
});

describe("StepProgress", () => {
  test("names the list, marks the current step, and says each state in words", () => {
    render(
      <StepProgress
        label="Connection progress"
        steps={[
          { id: "a", label: "Provider", status: "done" },
          { id: "b", label: "Credentials", status: "current" },
          { id: "c", label: "Accounts", status: "upcoming" },
        ]}
      />,
    );
    const list = screen.getByRole("list", { name: "Connection progress" });
    const items = list.querySelectorAll("li");
    expect(items.length).toBe(3);
    expect(items[0]!.getAttribute("aria-current")).toBeNull();
    expect(items[1]!.getAttribute("aria-current")).toBe("step");
    expect(items[0]!.textContent).toContain("(done)");
    expect(items[1]!.textContent).toContain("(current)");
    expect(items[2]!.textContent).not.toContain("(");
  });
});
