import { describe, expect, it } from "vitest";
import { makeFakeDb } from "../../../test/helpers/fakeDb";
import { loadProjectLabels, normalizeProjectLabels } from "../projects.labels";
import type { Db } from "../projects.shared";

describe("project grouping labels", () => {
  it("trims and deduplicates label values while allowing multiple values and dimensions", () => {
    expect(normalizeProjectLabels([
      { dimension: "jurisdiction", value: " UK " },
      { dimension: "jurisdiction", value: "UK" },
      { dimension: "jurisdiction", value: "EU" },
      { dimension: "future_dimension", value: "UK" },
    ])).toEqual({
      ok: true,
      labels: [
        { dimension: "jurisdiction", value: "UK" },
        { dimension: "jurisdiction", value: "EU" },
        { dimension: "future_dimension", value: "UK" },
      ],
    });
  });

  it.each([
    { description: "a non-array", input: null },
    { description: "a missing dimension", input: [{}] },
    { description: "an invalid dimension", input: [{ dimension: "Work type", value: "Review" }] },
    { description: "a blank value", input: [{ dimension: "work_type", value: "  " }] },
    { description: "an overly long value", input: [{ dimension: "work_type", value: "a".repeat(121) }] },
    { description: "too many labels", input: Array.from({ length: 101 }, () => ({ dimension: "work_type", value: "Review" })) },
  ])("rejects $description", ({ input }) => {
    expect(normalizeProjectLabels(input)).toMatchObject({ ok: false, kind: "validation" });
  });

  it("reads only the labels for the authorized project", async () => {
    const labels = [{ dimension: "practice_area", value: "Employment" }];
    const fake = makeFakeDb(() => ({ data: labels }));

    expect(await loadProjectLabels(fake.db as unknown as Db, "project-id")).toEqual({ labels, error: null });
    expect(fake.calls).toMatchObject([{
      table: "project_labels",
      columns: "dimension,value",
      filters: [["eq", "project_id", "project-id"]],
    }]);
  });
});
