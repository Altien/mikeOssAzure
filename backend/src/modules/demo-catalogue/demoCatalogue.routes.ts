import { Router, type Response } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { z } from "zod";
import { reportError, setOperation } from "../../lib/observability/sentry";
import { sendServiceFailure, type ServiceResult } from "../../lib/serviceResult";
import { buildContentDisposition } from "../../lib/storage";
import { createServerSupabase } from "../../lib/supabase";
import { isUuid } from "../../lib/uuid";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { requireAuth } from "../../middleware/auth";
import {
    catalogueDemoStartStatus, catalogueSettings, catalogueStatus, listCatalogueTasks, openCatalogueDocument,
    previewCatalogueTask, startCatalogueDemo, updateCatalogueSettings,
} from "./demoCatalogue.service";

export const demoCatalogueRouter = Router();
demoCatalogueRouter.use(requireAuth);

const querySchema = z.object({
    search: z.string().trim().max(300).optional(),
    practice_area: z.string().trim().max(120).optional(),
    jurisdiction: z.string().trim().max(120).optional(),
    work_type: z.string().trim().max(120).optional(),
    offset: z.coerce.number().int().min(0).max(50_000).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
});

function actor(res: Response) {
    return { userId: res.locals.userId as string, userEmail: res.locals.userEmail as string | undefined, principal: res.locals.principal };
}

function respond(res: Response, result: ServiceResult<unknown>, status = 200) {
    if (!result.ok) return sendServiceFailure(res, result);
    return res.status(status).json(result.data);
}

// Task IDs contain slashes. They are sent encoded as %2F, but the ingress may
// decode them before Express sees the path, so the ID matches across segments.
const TASK_PATH = String.raw`^\/tasks\/(.+?)\/versions\/([^/]+)`;
const taskRoute = (suffix = "") => new RegExp(`${TASK_PATH}${suffix}$`);

function taskOf(params: Record<string, string>) {
    const versionText = params[1];
    const version = Number(versionText);
    return /^\d+$/.test(versionText) && Number.isInteger(version) && version > 0 && version <= 2_147_483_647
        ? { id: params[0], version }
        : null;
}

async function withRequestSignal(res: Response, run: (signal: AbortSignal) => Promise<unknown>) {
    const controller = new AbortController();
    const abort = () => { if (!res.writableEnded) controller.abort(); };
    res.once("close", abort);
    try { return await run(controller.signal); }
    finally { res.off("close", abort); }
}

async function* boundedDocument(body: ReadableStream<Uint8Array>, size: number, signal: AbortSignal) {
    const reader = body.getReader();
    let remaining = size;
    let last: Uint8Array | undefined;
    try {
        for (;;) {
            const { value, done } = await reader.read();
            signal.throwIfAborted();
            if (done) break;
            if (!value.byteLength) continue;
            remaining -= value.byteLength;
            if (remaining < 0) throw new CatalogueDocumentSizeError();
            if (last) yield last;
            last = value;
        }
        if (remaining !== 0) throw new CatalogueDocumentSizeError();
        // A browser can accept a file once it receives Content-Length bytes.
        // Wait for EOF before sending the bytes that would satisfy the length.
        if (last) yield last;
    } catch (error) {
        // Classify source failures before pipeline destroys its output and
        // Express emits close on the response.
        if (error instanceof CatalogueDocumentSizeError)
            reportError(error, { tags: { component: "demo_catalogue", stage: "document_stream" } });
        throw error;
    } finally {
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}

class CatalogueDocumentSizeError extends Error {
    constructor() { super("Catalogue document does not match its declared size"); }
}

demoCatalogueRouter.get("/status", asyncRoute(async (req, res) => {
    setOperation("demo_catalogue.status");
    return respond(res, await catalogueStatus(createServerSupabase(), actor(res), req.query.workspace));
}));

demoCatalogueRouter.get("/settings", asyncRoute(async (req, res) => {
    setOperation("demo_catalogue.settings.read");
    return respond(res, await catalogueSettings(createServerSupabase(), actor(res), req.query.workspace));
}));

demoCatalogueRouter.patch("/settings", asyncRoute(async (req, res) => {
    setOperation("demo_catalogue.settings.update");
    return respond(res, await updateCatalogueSettings(createServerSupabase(), actor(res), req.query.workspace, req.body));
}));

demoCatalogueRouter.get("/tasks", asyncRoute(async (req, res) => {
    setOperation("demo_catalogue.list");
    const query = querySchema.safeParse(req.query);
    if (!query.success) return res.status(400).json({ detail: "Choose valid catalogue filters." });
    return respond(res, await listCatalogueTasks(createServerSupabase(), { actor: actor(res), workspace: req.query.workspace }, query.data));
}));

demoCatalogueRouter.get(taskRoute(), asyncRoute(async (req, res) => {
    setOperation("demo_catalogue.preview");
    const task = taskOf(req.params);
    if (!task) return res.status(404).json({ detail: "Demo task not found." });
    return withRequestSignal(res, async signal => {
        const result = await previewCatalogueTask(createServerSupabase(), { actor: actor(res), workspace: req.query.workspace }, task, signal);
        if (!signal.aborted) return respond(res, result);
    });
}));

demoCatalogueRouter.get(taskRoute(String.raw`\/documents\/([^/]+)`), asyncRoute(async (req, res) => {
    setOperation("demo_catalogue.document");
    const task = taskOf(req.params);
    if (!task) return res.status(404).json({ detail: "Demo task not found." });
    return withRequestSignal(res, async signal => {
        const result = await openCatalogueDocument(
            createServerSupabase(), { actor: actor(res), workspace: req.query.workspace }, task, req.params[2], signal,
        );
        if (signal.aborted) {
            if (result.ok) await result.data.body.cancel().catch(() => undefined);
            return;
        }
        if (!result.ok) return sendServiceFailure(res, result);
        const { document, body } = result.data;
        const pdf = document.contentType === "application/pdf" && /\.pdf$/i.test(document.filename);
        res.set({
            "Content-Type": pdf ? "application/pdf" : "application/octet-stream",
            "Content-Disposition": buildContentDisposition(pdf ? "inline" : "attachment", document.filename),
            "Content-Length": String(document.size),
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": "sandbox",
            "Cache-Control": "private, no-store",
        });
        try {
            await pipeline(Readable.from(boundedDocument(body, document.size, signal)), res, { signal });
        } catch (error) {
            if (error instanceof CatalogueDocumentSizeError) return;
            if (!signal.aborted || !(error instanceof Error) ||
                (error.name !== "AbortError" && (error as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE")) throw error;
        }
    });
}));

demoCatalogueRouter.post(taskRoute(String.raw`\/start`), asyncRoute(async (req, res) => {
    setOperation("demo_catalogue.start");
    const task = taskOf(req.params);
    if (!task) return res.status(404).json({ detail: "Demo task not found." });
    return withRequestSignal(res, async signal => {
        const result = await startCatalogueDemo(createServerSupabase(), { actor: actor(res), workspace: req.query.workspace }, task, signal);
        if (!signal.aborted) return respond(res, result, 201);
    });
}));

demoCatalogueRouter.get("/start/:jobId", asyncRoute(async (req, res) => {
    setOperation("demo_catalogue.start_status");
    if (!isUuid(req.params.jobId)) return res.status(404).json({ detail: "Demo preparation not found." });
    return respond(res, await catalogueDemoStartStatus(createServerSupabase(), { actor: actor(res), workspace: req.query.workspace }, req.params.jobId));
}));

demoCatalogueRouter.use(routerErrorHandler("[demo-catalogue]"));
