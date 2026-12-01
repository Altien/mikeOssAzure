import type { ProjectPrompt, ProjectPromptInput } from "@mike/contracts";
import { checkProjectAccess, checkProjectMemberAccess } from "../../lib/access";
import { selectAllByKey } from "../../lib/batchedQuery";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import type { Db } from "../../lib/supabase";
import { isUuid } from "../../lib/uuid";

type ProjectActor = {
    projectId: string;
    userId: string;
    userEmail?: string;
};

type PromptRow = {
    id: string;
    project_id: string;
    title: string;
    body: string;
    position: number;
    created_by: string | null;
    created_at: string;
    updated_at: string;
};

function toProjectPrompt(row: PromptRow): ProjectPrompt {
    return {
        id: row.id,
        projectId: row.project_id,
        title: row.title,
        body: row.body,
        position: row.position,
        createdBy: row.created_by,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
    };
}

/** Ordered library for callers that already authorized project access. */
export async function listProjectPrompts(db: Db, projectId: string): Promise<ProjectPrompt[]> {
    const rows = await selectAllByKey<PromptRow>("list project prompts", () =>
        db.from("project_prompts")
            .select("id, project_id, title, body, position, created_by, created_at, updated_at")
            .eq("project_id", projectId));
    return rows.map(toProjectPrompt).sort((a, b) => a.position - b.position || a.id.localeCompare(b.id));
}

export async function readProjectPrompts(db: Db, actor: ProjectActor): Promise<ServiceResult<{ prompts: ProjectPrompt[] }>> {
    const { projectId, userId, userEmail } = actor;
    if (!isUuid(projectId) || !(await checkProjectAccess(projectId, userId, userEmail, db)).ok) {
        return failure("not_found", "Project not found");
    }
    return ok({ prompts: await listProjectPrompts(db, projectId) });
}

type PromptMutation =
    | { action: "create"; input: ProjectPromptInput }
    | { action: "update"; promptId: string; input: ProjectPromptInput }
    | { action: "delete"; promptId: string }
    | { action: "reorder"; promptIds: string[] };

type PromptMutationResult = { prompt: ProjectPrompt } | { prompts: ProjectPrompt[] } | null;

export async function mutateProjectPrompts(
    db: Db,
    actor: ProjectActor,
    mutation: PromptMutation,
): Promise<ServiceResult<PromptMutationResult>> {
    const { projectId, userId, userEmail } = actor;
    // Every project member can write, including a viewer. Audited openings
    // by organization and tenant administrators are read-only inspections.
    if (!isUuid(projectId) || !(await checkProjectMemberAccess(projectId, userId, userEmail, db)).ok) {
        return failure("not_found", "Project not found");
    }
    const { data, error } = await db.rpc("mutate_project_prompts", {
        p_project_id: projectId,
        p_action: mutation.action,
        p_actor_id: userId,
        ...("promptId" in mutation && { p_prompt_id: mutation.promptId }),
        ...("input" in mutation && { p_title: mutation.input.title, p_body: mutation.input.body }),
        ...(mutation.action === "reorder" && { p_order: mutation.promptIds }),
    });
    if (mutation.action === "reorder" && error?.code === "22023") {
        return failure("conflict", "The project's prompts changed. Reload the prompts and try again.", "project_prompts_changed");
    }
    if (error) return internalFailure(error);
    if (data === null) {
        return failure("not_found", "promptId" in mutation ? "Prompt not found" : "Project not found");
    }
    if (mutation.action === "delete") return ok(null);
    if (mutation.action === "reorder") return ok({ prompts: (data as PromptRow[]).map(toProjectPrompt) });
    return ok({ prompt: toProjectPrompt(data as PromptRow) });
}

/** Resolve a selected prompt only inside an already-authorized project. */
export async function resolveProjectPromptProvenance(
    db: Db,
    projectId: string,
    selection: { promptId: string; promptUpdatedAt?: string },
): Promise<ServiceResult<{ prompt_id: string; prompt_updated_at: string | null } | null>> {
    const { data, error } = await db.from("project_prompts")
        .select("id, updated_at")
        .eq("project_id", projectId)
        .eq("id", selection.promptId)
        .maybeSingle();
    if (error) return internalFailure(error);
    if (!data) return ok(null);

    const latestStamp = new Date(data.updated_at).toISOString();
    return ok({
        prompt_id: data.id,
        prompt_updated_at: selection.promptUpdatedAt === latestStamp ? latestStamp : null,
    });
}
