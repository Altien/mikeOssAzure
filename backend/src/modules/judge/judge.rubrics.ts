import type { ProjectPrompt, PromptRubric, PromptRubricSummary } from "@mike/contracts";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import type { Db } from "../../lib/supabase";
import { isUuid } from "../../lib/uuid";
import { authorizeJudgeProject, type JudgeActor } from "./judge.access";
import { parseRubricCriteria, parseTaskJson, type ImportedPromptRubric } from "./judge.taskImport";

export async function listPromptRubrics(db: Db, actor: JudgeActor): Promise<ServiceResult<{ rubrics: PromptRubricSummary[] }>> {
    const access = await authorizeJudgeProject(db, actor);
    if (!access.ok) return access;
    const { data, error } = await db.rpc("list_prompt_rubrics", { p_project_id: actor.projectId });
    if (error) return internalFailure(error);
    return ok({ rubrics: data as PromptRubricSummary[] });
}

export async function readPromptRubric(db: Db, actor: JudgeActor, promptId: string): Promise<ServiceResult<{ rubric: PromptRubric | null }>> {
    if (!isUuid(promptId)) return failure("not_found", "Prompt not found");
    const access = await authorizeJudgeProject(db, actor);
    if (!access.ok) return access;
    const { data, error } = await db.rpc("get_prompt_rubric", { p_project_id: actor.projectId, p_prompt_id: promptId });
    if (error) return internalFailure(error);
    return ok({ rubric: data as PromptRubric | null });
}

export async function savePromptRubric(db: Db, actor: JudgeActor, promptId: string, body: unknown): Promise<ServiceResult<{ rubric: PromptRubric }>> {
    if (!isUuid(promptId)) return failure("not_found", "Prompt not found");
    const access = await authorizeJudgeProject(db, actor, true);
    if (!access.ok) return access;
    const { baseVersion, criteria } = (body ?? {}) as Record<string, unknown>;
    if (baseVersion !== null && (typeof baseVersion !== "number"
        || !Number.isInteger(baseVersion) || baseVersion < 1 || baseVersion > 2_147_483_647)) {
        return failure("validation", "Choose a rubric version.");
    }
    const parsed = parseRubricCriteria(criteria);
    if (!parsed.ok) return parsed;
    const { data, error } = await db.rpc("save_prompt_rubric", {
        p_project_id: actor.projectId, p_prompt_id: promptId, p_actor_id: actor.userId,
        p_base_version: baseVersion, p_criteria: parsed.data,
    });
    if (error?.code === "22023") return failure("conflict", "The rubric changed. Reload it and try again.", "rubric_changed");
    if (error) return internalFailure(error);
    if (!data) return failure("not_found", "Prompt not found");
    return ok({ rubric: data as PromptRubric });
}

type PromptRpcRow = {
    id: string; project_id: string; title: string; body: string; position: number;
    created_by: string | null; created_at: string; updated_at: string;
};

export async function importProjectTask(
    db: Db, actor: JudgeActor, input: ImportedPromptRubric,
): Promise<ServiceResult<{ prompt: ProjectPrompt; rubric: PromptRubric }>> {
    const access = await authorizeJudgeProject(db, actor, true);
    if (!access.ok) return access;
    const { data, error } = await db.rpc("import_prompt_rubric", {
        p_project_id: actor.projectId, p_actor_id: actor.userId,
        p_title: input.prompt.title, p_body: input.prompt.body, p_criteria: input.criteria,
    });
    if (error) return internalFailure(error);
    if (!data) return failure("not_found", "Project not found");
    const { prompt, rubric } = data as { prompt: PromptRpcRow; rubric: PromptRubric };
    return ok({
        prompt: {
            id: prompt.id, projectId: prompt.project_id, title: prompt.title, body: prompt.body, position: prompt.position,
            createdBy: prompt.created_by, createdAt: new Date(prompt.created_at).toISOString(), updatedAt: new Date(prompt.updated_at).toISOString(),
        },
        rubric,
    });
}

export async function importTaskJson(db: Db, actor: JudgeActor, body: unknown) {
    const parsed = parseTaskJson(body);
    if (!parsed.ok) return parsed;
    return importProjectTask(db, actor, parsed.data);
}
