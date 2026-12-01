import { Router, type Response } from "express";
import type { AuthPrincipal } from "../../lib/auth/types";
import { setOperation } from "../../lib/observability/sentry";
import { sendServiceFailure, type ServiceResult } from "../../lib/serviceResult";
import { createServerSupabase } from "../../lib/supabase";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { requireAuth } from "../../middleware/auth";
import {
    controlJudgement, getJudgement, getJudgementResults, importTaskJson, judgeEligibility, listJudgements, listPromptRubrics, previewJudgement,
    readJudgeSettings, readPromptRubric, savePromptRubric, startJudgement, updateJudgeSettings,
} from "./judge.service";

export const projectJudgeRouter = Router({ mergeParams: true });
export const judgeSettingsRouter = Router();

function actor(projectId: string, res: Response) {
    return { projectId, userId: res.locals.userId as string, userEmail: res.locals.userEmail as string | undefined };
}

function respond(res: Response, result: ServiceResult<unknown>, status = 200): Response {
    if (!result.ok) return sendServiceFailure(res, result);
    if (status === 204) return res.status(status).end();
    return res.status(status).json(result.data);
}

projectJudgeRouter.get("/prompts/rubrics", requireAuth, asyncRoute(async (req, res) => {
    setOperation("judge.rubric.list");
    return respond(res, await listPromptRubrics(createServerSupabase(), actor(req.params.projectId, res)));
}));

projectJudgeRouter.get("/prompts/:promptId/rubric", requireAuth, asyncRoute(async (req, res) => {
    setOperation("judge.rubric.read");
    return respond(res, await readPromptRubric(createServerSupabase(), actor(req.params.projectId, res), req.params.promptId));
}));

projectJudgeRouter.put("/prompts/:promptId/rubric", requireAuth, asyncRoute(async (req, res) => {
    setOperation("judge.rubric.save");
    return respond(res, await savePromptRubric(createServerSupabase(), actor(req.params.projectId, res), req.params.promptId, req.body));
}));

projectJudgeRouter.post("/prompts/import-task", requireAuth, asyncRoute(async (req, res) => {
    setOperation("judge.task.import");
    return respond(res, await importTaskJson(createServerSupabase(), actor(req.params.projectId, res), req.body), 201);
}));

projectJudgeRouter.get("/judgements/eligibility", requireAuth, asyncRoute(async (req, res) => {
    setOperation("judge.eligibility");
    return respond(res, await judgeEligibility(createServerSupabase(), actor(req.params.projectId, res), req.query.chatId));
}));

projectJudgeRouter.get("/judgements/preview", requireAuth, asyncRoute(async (req, res) => {
    setOperation("judge.preview");
    return respond(res, await previewJudgement(createServerSupabase(), actor(req.params.projectId, res), req.query.chatId, req.query.messageId));
}));

projectJudgeRouter.get("/judgements", requireAuth, asyncRoute(async (req, res) => {
    setOperation("judge.list");
    return respond(res, await listJudgements(createServerSupabase(), actor(req.params.projectId, res), req.query.promptId));
}));

projectJudgeRouter.post("/judgements", requireAuth, asyncRoute(async (req, res) => {
    setOperation("judge.start");
    const result = await startJudgement(createServerSupabase(), actor(req.params.projectId, res), req.body);
    return respond(res, result, result.ok && "preview" in result.data ? 200 : 202);
}));

projectJudgeRouter.get("/judgements/:judgementId/status", requireAuth, asyncRoute(async (req, res) => {
    setOperation("judge.status");
    return respond(res, await getJudgement(createServerSupabase(), actor(req.params.projectId, res), req.params.judgementId, true));
}));

projectJudgeRouter.get("/judgements/:judgementId", requireAuth, asyncRoute(async (req, res) => {
    setOperation("judge.detail");
    return respond(res, await getJudgement(createServerSupabase(), actor(req.params.projectId, res), req.params.judgementId, false));
}));

projectJudgeRouter.get("/judgements/:judgementId/results", requireAuth, asyncRoute(async (req, res) => {
    setOperation("judge.results");
    return respond(res, await getJudgementResults(createServerSupabase(), actor(req.params.projectId, res),
        req.params.judgementId, req.query.after ?? "0", req.query.includeRubric === "true"));
}));

projectJudgeRouter.post("/judgements/:judgementId/cancel", requireAuth, asyncRoute(async (req, res) => {
    setOperation("judge.cancel");
    return respond(res, await controlJudgement(createServerSupabase(), actor(req.params.projectId, res),
        req.params.judgementId, "cancel", req.query.summary === "true"));
}));

projectJudgeRouter.delete("/judgements/:judgementId", requireAuth, asyncRoute(async (req, res) => {
    setOperation("judge.delete");
    return respond(res, await controlJudgement(createServerSupabase(), actor(req.params.projectId, res), req.params.judgementId, "delete"), 204);
}));

judgeSettingsRouter.get("/settings", requireAuth, asyncRoute(async (_req, res) => {
    setOperation("judge.settings.read");
    return respond(res, await readJudgeSettings(createServerSupabase(), res.locals.principal as AuthPrincipal));
}));

judgeSettingsRouter.patch("/settings", requireAuth, asyncRoute(async (req, res) => {
    setOperation("judge.settings.update");
    return respond(res, await updateJudgeSettings(createServerSupabase(), res.locals.principal as AuthPrincipal, req.body?.judgeModel));
}));

projectJudgeRouter.use(routerErrorHandler("[project-judge]"));
judgeSettingsRouter.use(routerErrorHandler("[judge-settings]"));
