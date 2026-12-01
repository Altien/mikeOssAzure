import { checkProjectAccess, checkProjectMemberAccess } from "../../lib/access";
import { failure, ok, type ServiceResult } from "../../lib/serviceResult";
import type { Db } from "../../lib/supabase";
import { isUuid } from "../../lib/uuid";

export type JudgeActor = { projectId: string; userId: string; userEmail?: string };

export async function authorizeJudgeProject(db: Db, actor: JudgeActor, write = false): Promise<ServiceResult<{ orgId: string | null }>> {
    const check = write ? checkProjectMemberAccess : checkProjectAccess;
    if (!isUuid(actor.projectId)) return failure("not_found", "Project not found");
    const access = await check(actor.projectId, actor.userId, actor.userEmail, db);
    if (!access.ok) return failure("not_found", "Project not found");
    return ok({ orgId: access.project.org_id ?? null });
}
