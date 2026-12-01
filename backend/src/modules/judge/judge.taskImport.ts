import type { ProjectPromptInput, RubricCriterionInput } from "@mike/contracts";
import { failure, ok, type ServiceResult } from "../../lib/serviceResult";

export const MAX_RUBRIC_CRITERIA = 5_000;

function record(value: unknown): Record<string, unknown> | null {
    return value && typeof value === "object" && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function text(value: unknown, maxLength: number): value is string {
    return typeof value === "string" && value.length <= maxLength && !!value.trim() && !value.includes("\0");
}

function parseCriterion(value: unknown, source: "editor" | "task"): RubricCriterionInput | null {
    const row = record(value);
    if (!row) return null;
    const externalId = source === "task" ? row.id : row.externalId;
    const passCondition = source === "task" ? row.match_criteria : row.passCondition;
    if (!text(row.title, 200) || !text(passCondition, 30_000)
        || (externalId != null && !text(externalId, 200))) return null;
    if (row.deliverables != null && (!Array.isArray(row.deliverables)
        || row.deliverables.length > 100 || !row.deliverables.every(item => text(item, 1_000)))) return null;
    return {
        title: row.title.trim(),
        passCondition,
        externalId: externalId ?? null,
        deliverables: row.deliverables == null ? null : row.deliverables,
    };
}

export function parseRubricCriteria(value: unknown, source: "editor" | "task" = "editor"): ServiceResult<RubricCriterionInput[]> {
    if (!Array.isArray(value) || value.length > MAX_RUBRIC_CRITERIA || (source === "task" && value.length === 0)) {
        return failure("validation", `Provide up to ${MAX_RUBRIC_CRITERIA.toLocaleString("en")} rubric criteria.`);
    }
    const criteria: RubricCriterionInput[] = [];
    for (const [index, valueAtIndex] of value.entries()) {
        const criterion = parseCriterion(valueAtIndex, source);
        if (!criterion) return failure("validation", `Check the title, pass condition and deliverables for criterion ${index + 1}.`);
        criteria.push(criterion);
    }
    return ok(criteria);
}

export type ImportedPromptRubric = {
    prompt: ProjectPromptInput;
    criteria: RubricCriterionInput[];
};

/** Accept the Harvey LAB task.json content and preserve order and criterion identifiers. */
export function parseTaskJson(value: unknown): ServiceResult<ImportedPromptRubric> {
    const task = record(value);
    if (!task || !text(task.title, 200) || !text(task.instructions, 100_000)) {
        return failure("validation", "The task must have a title and instructions.");
    }
    const parsed = parseRubricCriteria(task.criteria, "task");
    if (!parsed.ok) return parsed;
    return ok({ prompt: { title: task.title.trim(), body: task.instructions }, criteria: parsed.data });
}
