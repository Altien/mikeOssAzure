import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseRubricCriteria, parseTaskJson } from "../judge.taskImport";

describe("Harvey LAB task import", () => {
    it("imports the real antitrust task in its original criterion order", () => {
        const task = JSON.parse(readFileSync(path.join(__dirname, "fixtures/harvey-labs-task.json"), "utf8"));
        const result = parseTaskJson(task);
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.data.prompt).toEqual({ title: task.title.trim(), body: task.instructions });
        expect(result.data.criteria).toHaveLength(69);
        expect(result.data.criteria.map(criterion => criterion.externalId))
            .toEqual(task.criteria.map((criterion: { id: string }) => criterion.id));
        expect(result.data.criteria[0]).toMatchObject({
            title: task.criteria[0].title.trim(), passCondition: task.criteria[0].match_criteria,
            deliverables: task.criteria[0].deliverables,
        });
    });

    it("rejects a malformed criterion without importing part of the task", () => {
        expect(parseTaskJson({
            title: "Task", instructions: "Review a lease", criteria: [
                { title: "Valid", match_criteria: "Pass if accurate" },
                { title: "Missing requirements", deliverables: [32] },
            ],
        })).toMatchObject({ ok: false, kind: "validation", detail: expect.stringContaining("criterion 2") });
    });

    it("allows an editor to save an empty version while requiring criteria on import", () => {
        expect(parseRubricCriteria([])).toEqual({ ok: true, data: [] });
        expect(parseTaskJson({ title: "Task", instructions: "Review a lease", criteria: [] }))
            .toMatchObject({ ok: false, kind: "validation" });
    });
});
