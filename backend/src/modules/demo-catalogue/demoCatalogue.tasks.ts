import type { DemoCatalogueDocument, DemoCatalogueTaskPage, DemoCatalogueTaskPreview } from "@mike/contracts";
import { reportError } from "../../lib/observability/sentry";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import type { Db } from "../../lib/supabase";
import { MAX_UPLOAD_SIZE_BYTES } from "../uploads/uploads.service";
import { CatalogueIslandError, type CatalogueIslandClient, type CatalogueListQuery } from "./demoCatalogue.island";
import { openCatalogue, type CatalogueActor } from "./demoCatalogue.settings";

export type TaskKey = { id: string; version: number };
export type CatalogueRequest = { actor: CatalogueActor; workspace: unknown };

function requestWasAborted(error: unknown, signal?: AbortSignal): boolean {
    if (!signal?.aborted) return false;
    const cause = error instanceof CatalogueIslandError ? error.cause : error;
    return cause === signal.reason || (cause instanceof Error && cause.name === "AbortError");
}

export async function withCatalogue<T>(
    db: Db, request: CatalogueRequest,
    run: (island: CatalogueIslandClient, orgId: string) => Promise<ServiceResult<T>>,
    signal?: AbortSignal,
): Promise<ServiceResult<T>> {
    try {
        const access = await openCatalogue(db, request.actor, request.workspace);
        if (!access.ok) return access;
        return await run(access.data.island, access.data.orgId);
    } catch (error) {
        if (requestWasAborted(error, signal)) return failure("unavailable", "The catalogue request was cancelled.");
        if (!(error instanceof CatalogueIslandError)) throw error;
        if (error.kind === "not_found") return failure("not_found", "Demo task or document not found.");
        reportError(error, { level: "warning", tags: { component: "demo_catalogue", stage: "island_request" } });
        return failure("unavailable", "The demo catalogue is temporarily unavailable.", "demo_catalogue_unavailable");
    }
}

async function latestStartedProjects(db: Db, userId: string, orgId: string, taskIds: string[]): Promise<Map<string, string>> {
    if (!taskIds.length) return new Map();
    const { data, error } = await db.rpc("latest_demo_projects", { p_org_id: orgId, p_user_id: userId, p_task_ids: taskIds });
    if (error) throw error;
    return new Map(((data ?? []) as { task_id: string; project_id: string }[]).map(row => [row.task_id, row.project_id]));
}

export function listCatalogueTasks(db: Db, request: CatalogueRequest, query: CatalogueListQuery): Promise<ServiceResult<DemoCatalogueTaskPage>> {
    return withCatalogue(db, request, async (island, orgId) => {
        const page = await island.list(query);
        const started = await latestStartedProjects(db, request.actor.userId, orgId, page.tasks.map(task => task.id));
        return ok({ ...page, tasks: page.tasks.map(task => ({ ...task, startedProjectId: started.get(task.id) ?? null })) });
    });
}

export function previewCatalogueTask(
    db: Db, request: CatalogueRequest, task: TaskKey, signal: AbortSignal,
): Promise<ServiceResult<DemoCatalogueTaskPreview>> {
    return withCatalogue(db, request, async (island, orgId) => {
        const version = await island.getVersion(task.id, task.version, signal);
        const started = await latestStartedProjects(db, request.actor.userId, orgId, [task.id]);
        return ok({ ...version, startedProjectId: started.get(task.id) ?? null });
    }, signal);
}

export type CatalogueDocumentStream = { document: DemoCatalogueDocument; body: ReadableStream<Uint8Array> };

export function openCatalogueDocument(
    db: Db, request: CatalogueRequest, task: TaskKey, documentId: string, signal: AbortSignal,
): Promise<ServiceResult<CatalogueDocumentStream>> {
    return withCatalogue(db, request, async island => {
        const version = await island.getVersion(task.id, task.version, signal);
        const document = version.documents.find(entry => entry.id === documentId);
        if (!document) return failure("not_found", "Demo document not found.");
        if (document.size > MAX_UPLOAD_SIZE_BYTES) return failure("validation", "This demo document exceeds the download size limit.");
        const response = await island.openDocument(task.id, task.version, document.id, signal);
        if (!response.body) return internalFailure(new Error("Catalogue document has no response body"));
        return ok({ document, body: response.body });
    }, signal);
}
