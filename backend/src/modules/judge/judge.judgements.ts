import type { Judgement, JudgementDetail, JudgementEligibility, JudgementPreview, JudgementResultPage, RubricCriterion, StartJudgementResult } from "@mike/contracts";
import { estimateTokens } from "../../lib/llm/contextBudget";
import { reportError } from "../../lib/observability/sentry";
import { enqueueAppJobDelivery } from "../../lib/queue/appJobsQueue";
import { redisEnabled } from "../../lib/dbq/driver";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import type { Db } from "../../lib/supabase";
import { isUuid } from "../../lib/uuid";
import { authorizeJudgeProject, type JudgeActor } from "./judge.access";
import { estimateJudgeSeconds, estimateJudgeUsage, judgeInputFits, judgeModelFor } from "./judge.model";

function validId(value: unknown): value is string {
    return typeof value === "string" && isUuid(value);
}

function previewNotFound() {
    return failure("not_found", "This reply does not have an active rubric.");
}

export async function judgeEligibility(db: Db, actor: JudgeActor, chatId: unknown): Promise<ServiceResult<{ replies: JudgementEligibility[] }>> {
    if (!validId(chatId)) return failure("validation", "Choose a chat.");
    const access = await authorizeJudgeProject(db, actor);
    if (!access.ok) return access;
    const { data, error } = await db.rpc("list_judge_eligibility", { p_project_id: actor.projectId, p_chat_id: chatId });
    if (error) return internalFailure(error);
    return ok({ replies: data as JudgementEligibility[] });
}

type PreviewRow = Omit<JudgementPreview, "judgeModel" | "estimatedSeconds" | "estimatedCost" | "estimatedTokens"> & {
    replyText: string;
    criteria: RubricCriterion[];
    documentCharacterCount: number;
};

export async function previewJudgement(db: Db, actor: JudgeActor, chatId: unknown, messageId: unknown): Promise<ServiceResult<JudgementPreview>> {
    if (!validId(chatId) || !validId(messageId)) return failure("validation", "Choose a chat reply.");
    const access = await authorizeJudgeProject(db, actor);
    if (!access.ok) return access;
    const { data, error } = await db.rpc("preview_judgement", {
        p_project_id: actor.projectId, p_chat_id: chatId, p_message_id: messageId,
    });
    if (error) return internalFailure(error);
    if (!data) return previewNotFound();
    const { replyText, criteria, documentCharacterCount, ...preview } = data as PreviewRow;
    const judgeModel = await judgeModelFor(db, preview.answerModel);
    if (!judgeModel) return failure("unavailable", "A judge model has not been configured.", "judge_model_unconfigured");
    if (!judgeInputFits(judgeModel, estimateTokens(replyText) + Math.ceil(documentCharacterCount / 4), criteria)) {
        return failure("validation", "The reply and its generated documents are too large for the judge model’s context window.", "judge_context_too_large");
    }
    const usage = await estimateJudgeUsage(db, {
        judgeModel, criteriaTotal: preview.criteriaTotal, replyText, criteria, documentCharacterCount,
        userId: actor.userId, orgId: access.data.orgId,
    });
    return ok({ ...preview, judgeModel, ...usage, estimatedSeconds: estimateJudgeSeconds(preview.criteriaTotal) });
}

export async function startJudgement(db: Db, actor: JudgeActor, body: unknown): Promise<ServiceResult<StartJudgementResult>> {
    const { chatId, messageId, rubricVersion, documentSetToken } = (body ?? {}) as Record<string, unknown>;
    if (!validId(chatId) || !validId(messageId) || typeof rubricVersion !== "number"
        || !Number.isInteger(rubricVersion) || rubricVersion < 1 || rubricVersion > 2_147_483_647) {
        return failure("validation", "Choose a chat reply and rubric version.");
    }
    if (typeof documentSetToken !== "string" || !/^[0-9a-f]{64}$/.test(documentSetToken)) {
        return failure("validation", "Preview the judgement before starting it.");
    }
    const access = await authorizeJudgeProject(db, actor, true);
    if (!access.ok) return access;
    if (process.env.DB_JOBS_ENABLED === "false") {
        return failure("unavailable", "Background judging is unavailable.", "judge_worker_unavailable");
    }
    const { data: reply, error: replyError } = await db.from("chat_messages").select("answer_model")
        .eq("id", messageId).eq("chat_id", chatId).maybeSingle();
    if (replyError) return internalFailure(replyError);
    const judgeModel = await judgeModelFor(db, (reply as { answer_model?: string | null } | null)?.answer_model);
    if (!judgeModel) return failure("unavailable", "A judge model has not been configured.", "judge_model_unconfigured");
    const { data, error } = await db.rpc("start_judgement", {
        p_project_id: actor.projectId, p_chat_id: chatId, p_message_id: messageId, p_actor_id: actor.userId,
        p_actor_email: actor.userEmail ?? null, p_rubric_version: rubricVersion, p_judge_model: judgeModel,
        p_document_set_token: documentSetToken,
    });
    if (error?.code === "22023") return failure("conflict", "The rubric changed. Check the new estimate and try again.", "rubric_changed");
    if (error) return internalFailure(error);
    if (!data) return previewNotFound();
    const result = data as { judgement: Judgement; jobId?: string } | { documentSetChanged: true };
    if ("documentSetChanged" in result) {
        const preview = await previewJudgement(db, actor, chatId, messageId);
        return preview.ok ? ok({ preview: preview.data }) : preview;
    }
    const { judgement, jobId } = result;
    if (jobId && redisEnabled()) {
        try { await enqueueAppJobDelivery(jobId); }
        catch (error) { reportError(error, { level: "warning", tags: { component: "judge", stage: "queue_delivery" } }); }
    }
    return ok({ judgement });
}

export async function listJudgements(db: Db, actor: JudgeActor, promptId: unknown): Promise<ServiceResult<{ judgements: Judgement[] }>> {
    if (!validId(promptId)) return failure("validation", "Choose a project prompt.");
    const access = await authorizeJudgeProject(db, actor);
    if (!access.ok) return access;
    const { data, error } = await db.rpc("list_judgements", { p_project_id: actor.projectId, p_prompt_id: promptId });
    if (error) return internalFailure(error);
    return ok({ judgements: data as Judgement[] });
}

export async function getJudgement<S extends boolean>(
    db: Db, actor: JudgeActor, judgementId: string, summary: S,
): Promise<ServiceResult<S extends true ? { judgement: Judgement } : JudgementDetail>> {
    if (!validId(judgementId)) return failure("not_found", "Judgement not found");
    const access = await authorizeJudgeProject(db, actor);
    if (!access.ok) return access;
    const { data, error } = await db.rpc("get_judgement", { p_project_id: actor.projectId, p_judgement_id: judgementId, p_summary: summary });
    if (error) return internalFailure(error);
    if (!data) return failure("not_found", "Judgement not found");
    return ok(data as S extends true ? { judgement: Judgement } : JudgementDetail);
}

export async function getJudgementResults(
    db: Db, actor: JudgeActor, judgementId: string, after: unknown, includeRubric: boolean,
): Promise<ServiceResult<JudgementResultPage>> {
    if (!validId(judgementId)) return failure("not_found", "Judgement not found");
    if (typeof after !== "string" || !/^\d{1,19}$/.test(after) || BigInt(after) > 9223372036854775807n) {
        return failure("validation", "Choose a valid result cursor.");
    }
    const access = await authorizeJudgeProject(db, actor);
    if (!access.ok) return access;
    const { data, error } = await db.rpc("get_judgement_results", {
        p_project_id: actor.projectId, p_judgement_id: judgementId, p_after: after, p_include_rubric: includeRubric,
    });
    if (error) return internalFailure(error);
    if (!data) return failure("not_found", "Judgement not found");
    return ok(data as JudgementResultPage);
}

export async function controlJudgement(
    db: Db, actor: JudgeActor, judgementId: string, action: "cancel" | "delete", summary = false,
): Promise<ServiceResult<JudgementDetail | { judgement: Judgement } | null>> {
    if (!validId(judgementId)) return failure("not_found", "Judgement not found");
    const access = await authorizeJudgeProject(db, actor, true);
    if (!access.ok) return access;
    const { data, error } = await db.rpc("control_judgement", {
        p_project_id: actor.projectId, p_judgement_id: judgementId, p_actor_id: actor.userId, p_action: action, p_summary: summary,
    });
    if (error) return internalFailure(error);
    if (!data) return failure("not_found", "Judgement not found");
    return ok(action === "delete" ? null : data as JudgementDetail);
}
