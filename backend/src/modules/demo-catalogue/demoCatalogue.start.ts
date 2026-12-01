import { createHash, randomUUID } from "node:crypto";
import type { DemoCatalogueStart, DemoCatalogueStartStatus } from "@mike/contracts";
import { dbJobsEnabled, NonRetryableJobError } from "../../lib/dbq/runner";
import { DbJobDeferredError, type DbJob } from "../../lib/dbq/types";
import { withClaimCancellation } from "../../lib/extraction/claimCancellation";
import { documentSuffix } from "../../lib/documentTypes";
import { reportError } from "../../lib/observability/sentry";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import type { Db } from "../../lib/supabase";
import { publishLinkedDemoDocument } from "../documents/documents.service";
import { importProjectTask, parseTaskJson } from "../judge/judge.service";
import { createProject, deleteProjectsByIds, discardFailedDemoCatalogueProject, normalizeProjectLabels, PROJECT_LABEL_DIMENSION_KEYS, resolveProjectFolderPath, updateProject } from "../projects/projects.service";
import { uploadCatalogueSource } from "../uploads/uploads.service";
import { CatalogueIslandError, type CatalogueTaskVersion } from "./demoCatalogue.island";
import { withCatalogue, type CatalogueRequest, type TaskKey } from "./demoCatalogue.tasks";
import { openCatalogue, readCatalogueWorkspace } from "./demoCatalogue.settings";

const KNOWN_LABEL_DIMENSIONS: ReadonlySet<string> = new Set(PROJECT_LABEL_DIMENSION_KEYS);
export const DEMO_CATALOGUE_START_JOB = "demo_catalogue.start";
const DELIVERY_WORK_MS = 25 * 60_000;

function manifest(version: CatalogueTaskVersion) {
    return { ...version, documents: [...version.documents].sort((a, b) => a.id < b.id ? -1 : Number(a.id > b.id)) };
}

function manifestHash(version: CatalogueTaskVersion) {
    const { catalogueSource: _source, ...taskVersion } = version;
    return createHash("sha256").update(JSON.stringify(taskVersion)).digest("hex");
}

function parseProjectTask(version: CatalogueTaskVersion) {
    return parseTaskJson({
        title: version.prompt.title,
        instructions: version.prompt.body,
        criteria: version.rubric.criteria.map(criterion => ({
            id: criterion.externalId, title: criterion.title, match_criteria: criterion.passCondition, deliverables: criterion.deliverables,
        })),
    });
}

async function resolveDemoFolder(
    db: Db, actor: { projectId: string; userId: string; userEmail?: string },
    path: string, cache: Map<string, string>,
): Promise<string | undefined> {
    const segments = path.split("/").slice(0, -1);
    if (!segments.length) return undefined;
    const key = segments.join("/");
    const existing = cache.get(key);
    if (existing) return existing;
    const resolved = await resolveProjectFolderPath(db, {
        ...actor, body: { segments, conflict_resolution: "reuse" },
    });
    const folder = resolved.ok ? resolved.data as { folder_id?: unknown } : null;
    if (typeof folder?.folder_id !== "string") throw new Error("The demo folder could not be prepared.");
    cache.set(key, folder.folder_id);
    return folder.folder_id;
}

export function startCatalogueDemo(
    db: Db, request: CatalogueRequest, task: TaskKey, signal: AbortSignal,
): Promise<ServiceResult<DemoCatalogueStartStatus>> {
    return withCatalogue(db, request, async (island, orgId) => {
        if (!dbJobsEnabled()) return failure("unavailable", "Demo preparation is temporarily unavailable.");
        const version = manifest(await island.getVersion(task.id, task.version, signal));
        if (!parseProjectTask(version).ok) return failure("validation", "This demo has a prompt or rubric Mike cannot import.");
        const labels = normalizeProjectLabels(version.labels.filter(label => KNOWN_LABEL_DIMENSIONS.has(label.dimension)));
        if (!labels.ok) return failure("validation", labels.detail);
        signal.throwIfAborted();
        const { data, error } = await db.rpc("enqueue_demo_catalogue_start", {
            p_org_id: orgId, p_user_id: request.actor.userId, p_user_email: request.actor.userEmail ?? null,
            p_task_id: task.id, p_task_version: task.version, p_manifest_sha256: manifestHash(version),
            p_documents_total: version.documents.length,
        });
        if (error) return internalFailure(error);
        if (typeof data !== "string") return failure("not_found", "Harvey Labs examples are disabled.");
        return ok({ jobId: data, documentsDone: 0, documentsTotal: version.documents.length, status: "queued", result: null });
    }, signal);
}

export async function catalogueDemoStartStatus(db: Db, request: CatalogueRequest, jobId: string): Promise<ServiceResult<DemoCatalogueStartStatus>> {
    const member = await readCatalogueWorkspace(db, request.actor, request.workspace);
    if (!member.ok) return member;
    if (!member.data.orgId) return failure("not_found", "Demo preparation not found.");
    const { data, error } = await db.rpc("demo_catalogue_start_status", {
        p_job_id: jobId, p_org_id: member.data.orgId, p_user_id: request.actor.userId,
    });
    if (error) return internalFailure(error);
    return data ? ok(data as DemoCatalogueStartStatus) : failure("not_found", "Demo preparation not found.");
}

type StartWork = {
    org_id: string; user_id: string; task_id: string; task_version: number; manifest_sha256: string;
    documents_done: number; completed_at: string | null; project_id: string | null; result: DemoCatalogueStart | null;
    content_mode?: "linked" | null;
};

function jobIdentity(job: DbJob) {
    return { p_job_id: job.id, p_attempt: job.attempts, p_token: job.claim_token };
}

async function advance(db: Db, job: DbJob, patch: { p_prepared?: DemoCatalogueStart; p_finish?: boolean } = {}) {
    const { data, error } = await db.rpc("advance_demo_catalogue_start", { ...jobIdentity(job), ...patch });
    if (error) throw error;
    if (!data) throw new NonRetryableJobError("The demo project or its workspace is no longer available.", { reportLevel: null });
    return data as StartWork;
}

async function prepareProject(db: Db, version: CatalogueTaskVersion, orgId: string, userId: string, userEmail?: string) {
    const parsed = parseProjectTask(version);
    if (!parsed.ok) throw new NonRetryableJobError("This demo has a prompt or rubric Mike cannot import.");
    const created = await createProject(db, { userId, name: version.title, org_id: orgId, visibility: "private" });
    if (!created.ok) {
        if (created.kind === "db_error") throw created.error;
        throw new NonRetryableJobError("Mike could not create this demo project.");
    }
    const projectId = created.project.id as string;
    try {
        const labels = version.labels.filter(label => KNOWN_LABEL_DIMENSIONS.has(label.dimension));
        const actor = { projectId, userId, userEmail };
        const labeled = await updateProject(db, { ...actor, body: { labels } });
        if (!labeled.ok) {
            if (labeled.kind === "db_error") throw labeled.error;
            throw new NonRetryableJobError("Mike could not save the demo grouping labels.");
        }
        const imported = await importProjectTask(db, actor, parsed.data);
        if (!imported.ok) {
            if (imported.kind === "error") throw imported.error;
            throw new NonRetryableJobError("Mike could not save the demo prompt and rubric.");
        }
        const { id, title, body, updatedAt } = imported.data.prompt;
        return { projectId, promptId: id, prompt: { id, title, body, updatedAt } };
    } catch (error) {
        try { await deleteProjectsByIds(db, [projectId]); }
        catch (cleanupError) { reportError(cleanupError, { tags: { component: "demo_catalogue", stage: "project_rollback" } }); }
        throw error;
    }
}

export async function handleDemoCatalogueStart(db: Db, job: DbJob): Promise<void> {
    const deadline = Date.now() + DELIVERY_WORK_MS;
    await withClaimCancellation(db, job, async (signal, assertCurrent) => {
        const work = await advance(db, job);
        if (work.completed_at) return;
        const userId = work.user_id;
        const userEmail = typeof job.payload.userEmail === "string" ? job.payload.userEmail : undefined;
        const access = await openCatalogue(db, { userId, userEmail }, work.org_id);
        if (!access.ok) {
            if (access.kind === "error") throw access.error;
            if (access.kind === "unavailable") throw new CatalogueIslandError("unavailable");
            throw new NonRetryableJobError("The catalogue is no longer available in this workspace.", { reportLevel: null });
        }
        const { island, orgId } = access.data;
        const version = manifest(await island.getVersion(work.task_id, work.task_version, signal));
        if (manifestHash(version) !== work.manifest_sha256) throw new NonRetryableJobError("The catalogue task version changed during demo preparation.");
        let current = work;
        if (!current.project_id) {
            await assertCurrent();
            const prepared = await prepareProject(db, version, orgId, userId, userEmail);
            current = await advance(db, job, { p_prepared: prepared });
        }
        const projectId = current.project_id!;
        const folders = new Map<string, string>();
        for (let index = current.documents_done; index < version.documents.length; index++) {
            if (Date.now() >= deadline) throw new DbJobDeferredError(new Date().toISOString(), "demo_catalogue_delivery_budget");
            signal.throwIfAborted();
            const document = version.documents[index];
            const folderId = await resolveDemoFolder(db, { projectId, userId, userEmail }, document.relativePath, folders);
            let published: boolean;
            if (current.content_mode === "linked") {
                published = await publishLinkedDemoDocument(db, {
                    claim: { ...jobIdentity(job), p_document_index: index }, folderId,
                    version: { id: randomUUID(), document_id: randomUUID(), filename: document.filename,
                        file_type: documentSuffix(document.filename) || null, size_bytes: document.size },
                    demoSource: { taskId: version.id, taskVersion: version.taskVersion, documentId: document.id,
                        sha256: document.sha256, textFormatVersion: document.text?.formatVersion ?? null,
                        textSha256: document.text?.sha256 ?? null, textSize: document.text?.size ?? null },
                });
            } else {
                // Jobs queued before 0260 may already have copied versions and must finish in that mode.
                const source = await island.getDocumentSource(version.id, version.taskVersion, document, signal);
                published = await uploadCatalogueSource(db, { projectId, userId, userEmail, folderId, signal, job, index,
                    source: { ...document, ...source } });
            }
            if (!published) {
                await assertCurrent();
                throw new NonRetryableJobError("The demo project or its workspace is no longer available.", { reportLevel: null });
            }
        }
        if (current.content_mode === "linked") {
            const { data, error } = await db.rpc("finish_linked_demo_start", jobIdentity(job));
            if (error) throw error;
            if (!data) throw new NonRetryableJobError("The demo project or its workspace is no longer available.", { reportLevel: null });
        } else {
            await advance(db, job, { p_finish: true });
        }
    });
}

export async function cleanupFailedDemoCatalogueStart(db: Db, job: DbJob): Promise<void> {
    // The runner invokes this hook only after its own fenced failure transition.
    await discardFailedDemoCatalogueProject(db, job.id);
}
