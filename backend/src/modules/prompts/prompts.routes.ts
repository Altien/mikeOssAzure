import type { ProjectPromptInput } from "@mike/contracts";
import { Router, type Response } from "express";
import { setOperation } from "../../lib/observability/sentry";
import { sendServiceFailure } from "../../lib/serviceResult";
import { createServerSupabase } from "../../lib/supabase";
import { isUuid } from "../../lib/uuid";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { requireAuth } from "../../middleware/auth";
import { mutateProjectPrompts, readProjectPrompts } from "./prompts.service";

export const promptsRouter = Router({ mergeParams: true });
promptsRouter.use(requireAuth);

function actorFor(projectId: string, res: Response) {
    return { projectId, userId: res.locals.userId as string, userEmail: res.locals.userEmail as string | undefined };
}

function parsePromptInput(body: unknown): ProjectPromptInput | null {
    if (!body || typeof body !== "object" || !("title" in body) || !("body" in body)) return null;
    if (typeof body.title !== "string" || typeof body.body !== "string") return null;
    const title = body.title.trim();
    if (!title || title.length > 200 || title.includes("\0")) return null;
    if (!body.body.trim() || body.body.length > 100_000 || body.body.includes("\0")) return null;
    return { title, body: body.body };
}

const INVALID_PROMPT_INPUT = "Enter a title of up to 200 characters and prompt text of up to 100,000 characters.";

promptsRouter.get("/", asyncRoute(async (req, res) => {
    setOperation("project_prompts.list");
    const result = await readProjectPrompts(createServerSupabase(), actorFor(req.params.projectId, res));
    if (!result.ok) return sendServiceFailure(res, result);
    return res.json(result.data);
}));

promptsRouter.post("/", asyncRoute(async (req, res) => {
    setOperation("project_prompts.create");
    const input = parsePromptInput(req.body);
    if (!input) return res.status(400).json({ detail: INVALID_PROMPT_INPUT });
    const result = await mutateProjectPrompts(createServerSupabase(), actorFor(req.params.projectId, res), {
        action: "create", input,
    });
    if (!result.ok) return sendServiceFailure(res, result);
    return res.status(201).json(result.data);
}));

promptsRouter.put("/reorder", asyncRoute(async (req, res) => {
    setOperation("project_prompts.reorder");
    const promptIds: unknown = req.body?.promptIds;
    if (!Array.isArray(promptIds) || !promptIds.every((id) => typeof id === "string" && isUuid(id))) {
        return res.status(400).json({ detail: "Provide an ordered list of prompt IDs." });
    }
    const normalizedIds: string[] = promptIds.map((id: string) => id.toLowerCase());
    if (new Set(normalizedIds).size !== normalizedIds.length) {
        return res.status(400).json({ detail: "Each prompt must occur once in the requested order." });
    }
    const result = await mutateProjectPrompts(createServerSupabase(), actorFor(req.params.projectId, res), {
        action: "reorder", promptIds: normalizedIds,
    });
    if (!result.ok) return sendServiceFailure(res, result);
    return res.json(result.data);
}));

promptsRouter.patch("/:promptId", asyncRoute(async (req, res) => {
    setOperation("project_prompts.update");
    const { projectId, promptId } = req.params;
    if (!isUuid(promptId)) return res.status(404).json({ detail: "Prompt not found" });
    const input = parsePromptInput(req.body);
    if (!input) return res.status(400).json({ detail: INVALID_PROMPT_INPUT });
    const result = await mutateProjectPrompts(createServerSupabase(), actorFor(projectId, res), {
        action: "update", promptId, input,
    });
    if (!result.ok) return sendServiceFailure(res, result);
    return res.json(result.data);
}));

promptsRouter.delete("/:promptId", asyncRoute(async (req, res) => {
    setOperation("project_prompts.delete");
    const { projectId, promptId } = req.params;
    if (!isUuid(promptId)) return res.status(404).json({ detail: "Prompt not found" });
    const result = await mutateProjectPrompts(createServerSupabase(), actorFor(projectId, res), {
        action: "delete", promptId,
    });
    if (!result.ok) return sendServiceFailure(res, result);
    return res.status(204).end();
}));

promptsRouter.use(routerErrorHandler("[project-prompts]"));
