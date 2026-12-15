import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Db } from "../../../lib/supabase";
import { type DbJob } from "../../../lib/dbq/types";
import { contentTypeForDocumentType } from "../../../lib/documentTypes";
import { makeFakeDb } from "../../../test/helpers/fakeDb";
import { catalogueSettings, cleanupFailedDemoCatalogueStart, handleDemoCatalogueStart, listCatalogueTasks, openCatalogueDocument, previewCatalogueTask, startCatalogueDemo, updateCatalogueSettings } from "../demoCatalogue.service";

const mocks = vi.hoisted(() => ({
    fetch: vi.fn(),
    copy: vi.fn(),
}));

vi.mock("../../../lib/mcp/client", () => ({
    guardedFetch: mocks.fetch,
    decryptString: vi.fn(),
    encryptString: vi.fn(),
}));
vi.mock("../../../lib/storage", async importOriginal => ({
    ...await importOriginal<typeof import("../../../lib/storage")>(),
    assertStorageConfigured: () => {},
    copyFileFromTrustedUrl: mocks.copy,
}));

const orgId = "00000000-0000-4000-8000-000000000001";
const projectId = "00000000-0000-4000-8000-000000000002";
const nextProjectId = "00000000-0000-4000-8000-000000000003";
const jobId = "00000000-0000-4000-8000-000000000004";
const otherJobId = "00000000-0000-4000-8000-000000000005";
const claimToken = "00000000-0000-4000-8000-000000000006";
const folderId = "00000000-0000-4000-8000-000000000007";
const cleanupId = "00000000-0000-4000-8000-000000000008";
const claim = { status: "running", attempts: 1, claim_token: claimToken, lease_expires_at: "2100-01-01" } as const;
const task = { id: "harvey-labs/contracts/renewal", version: 2 };
const request = { actor: { userId: "member", userEmail: "member@example.test" }, workspace: orgId };
const labels = [{ dimension: "practice_area", value: "Contracts" }];
const knownText = { sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855", size: 0, formatVersion: "mike-extracted-text-v1" };
const criterion = { externalId: "C-001", title: "Renewal date", passCondition: "Pass if the reply includes the date.", deliverables: null };
const draft = { title: "Review the renewal", body: "Identify the renewal period and notice date." };
const version = {
    id: task.id, taskVersion: task.version, title: "Review a renewal clause", catalogueSource: { id: "harvey-labs", name: "Harvey Labs" },
    labels: [...labels, { dimension: "new_island_label", value: "Future filter" }],
    documentCount: 1, totalDocumentBytes: 3, criteriaCount: 1, prompt: draft, rubric: { criteria: [criterion] },
    documents: [{ id: "file-a", filename: "Lease.pdf", relativePath: "Contracts/Leases/Lease.pdf", size: 3,
        contentType: "application/pdf", sha256: "a".repeat(64), text: knownText }],
    licence: "MIT", attribution: "Harvey Labs",
};
const savedPrompt = { id: "prompt-1", ...draft, updatedAt: "2026-11-28T10:00:00.000Z" };

function database(options: { enabled?: boolean; member?: boolean; publish?: boolean; legacyCopy?: boolean } = {}) {
    const jobs = new Map<string, Record<string, unknown>>();
    const projects = new Map<string, Record<string, unknown>>();
    const fake = makeFakeDb(call => {
        const input = call.payload as Record<string, unknown>;
        if (call.table === "org_members") return { data: options.member === false ? null : { role: "member" } };
        if (call.table === "organizations") return { data: { kind: "team" } };
        if (call.table === "demo_catalogue_organizations") return { data: { enabled: options.enabled !== false } };
        if (call.table === "latest_demo_projects") return { data: [{ task_id: task.id, project_id: projectId }] };
        if (call.table === "db_jobs") return { data: claim };
        if (call.table === "user_profiles") return { data: { project_memory_default: true } };
        if (["documents", "project_subfolders", "memory_files", "audit_events"].includes(call.table)) return { data: [] };
        if (call.table === "projects") return { data: projects.get(String(call.filters.find(([, column]) => column === "id")?.[2])) };
        if (call.table === "create_project_with_memory") {
            const id = projects.size ? nextProjectId : projectId;
            const project = { id, user_id: input.p_user_id, org_id: input.p_org_id, name: input.p_name, visibility: "private" };
            projects.set(id, project);
            return { data: project };
        }
        if (call.table === "set_project_labels") return { data: { project_data: projects.get(String(input.p_project_id)), labels: input.p_labels } };
        if (call.table === "import_prompt_rubric") return { data: { prompt: {
            id: savedPrompt.id, title: input.p_title, body: input.p_body, project_id: input.p_project_id,
            created_at: savedPrompt.updatedAt, updated_at: savedPrompt.updatedAt,
        }, rubric: { criteria: input.p_criteria } } };
        if (call.table === "resolve_project_folder_path") return { data: { folder_id: folderId } };
        if (call.table === "reserve_demo_catalogue_document") return { data: cleanupId };
        if (["publish_demo_catalogue_document", "publish_linked_demo_document"].includes(call.table)) {
            if (options.publish === false) return { data: false };
            jobs.get(String(input.p_job_id))!.documents_done = Number(input.p_document_index) + 1;
            return { data: true };
        }
        if (call.table === "enqueue_demo_catalogue_start") {
            const id = jobs.size ? otherJobId : jobId;
            jobs.set(id, {
                org_id: input.p_org_id, user_id: input.p_user_id, task_id: input.p_task_id, task_version: input.p_task_version,
                manifest_sha256: input.p_manifest_sha256, documents_done: 0, completed_at: null, project_id: null,
                content_mode: options.legacyCopy ? null : "linked",
            });
            return { data: id };
        }
        if (["advance_demo_catalogue_start", "finish_linked_demo_start"].includes(call.table)) {
            const input = call.payload as { p_job_id: string; p_prepared?: { projectId: string }; p_finish?: boolean };
            const state = jobs.get(input.p_job_id)!;
            if (input.p_prepared) Object.assign(state, { project_id: input.p_prepared.projectId, result: input.p_prepared });
            if (input.p_finish || call.table === "finish_linked_demo_start") state.completed_at = "2026-11-28";
            return { data: { ...state } };
        }
        if (call.table === "discard_failed_demo_catalogue_project") {
            projects.delete(String(jobs.get(String(input.p_job_id))?.project_id));
            return { data: null };
        }
        throw new Error(`Unexpected test query: ${call.table}`);
    });
    return { ...fake, db: fake.db as unknown as Db, jobs, projects };
}

function job(id: string): DbJob {
    return { ...claim, kind: "demo_catalogue.start", id, payload: { userId: request.actor.userId, userEmail: request.actor.userEmail },
        max_attempts: 3, run_at: "2026-11-28", claimed_at: "2026-11-28", created_at: "2026-11-28",
        finished_at: null, last_error: null, dedupe_key: null, result: null };
}

describe("starting demo projects with a fake catalogue island", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("KEY_VAULT_NAME", "");
        vi.stubEnv("DB_JOBS_ENABLED", "true");
        vi.stubEnv("DEMO_CATALOGUE_URL", "https://catalogue.example.test/");
        vi.stubEnv("DEMO_CATALOGUE_READ_KEY", "fake-installation-key");
        mocks.fetch.mockImplementation(async (url: URL, init: RequestInit) => {
            if (url.hostname.endsWith(".blob.core.windows.net")) {
                expect(new Headers(init.headers).has("authorization")).toBe(false);
                expect(init.redirect).toBe("error");
                if (url.pathname.includes("/text/")) return new Response("");
                return new Response(Uint8Array.of(1, 2, 3));
            }
            expect(new Headers(init.headers).get("authorization")).toBe("Bearer fake-installation-key");
            if (url.pathname.endsWith("/documents/file-a/links")) return Response.json({
                fileUrl: `https://fixtures.blob.core.windows.net/documents/sha256/${"a".repeat(64)}?sp=r&sr=b&sig=fixture`,
                textUrl: `https://fixtures.blob.core.windows.net/documents/sha256/${"a".repeat(64)}/text/${knownText.formatVersion}/${knownText.sha256}?sp=r&sr=b&sig=fixture`,
                textFormatVersion: knownText.formatVersion, expiresAt: "2099-01-01T00:00:00Z",
            });
            if (url.pathname.endsWith("/documents/file-a")) return new Response(Uint8Array.of(1, 2, 3));
            if (url.pathname === "/v1/tasks") return Response.json({
                tasks: [version], total: 1, facets: { practice_area: ["Contracts"], jurisdiction: [], work_type: [] },
            });
            return Response.json(version);
        });
        mocks.copy.mockImplementation(async (url: URL, _key, args) => {
            expect(url.hostname).toBe("fixtures.blob.core.windows.net");
            for await (const bytes of await args.open(args.signal)) expect([...bytes]).toEqual([1, 2, 3]);
        });
    });
    afterEach(() => vi.unstubAllEnvs());

    it("links immutable version metadata without reading source bytes and repeats Start independently", async () => {
        const fake = database();
        const signal = new AbortController().signal;

        expect(await startCatalogueDemo(fake.db, request, task, signal))
            .toMatchObject({ ok: true, data: { jobId, status: "queued", documentsDone: 0, documentsTotal: 1 } });
        expect(fake.callsFor("create_project_with_memory", "rpc")).toHaveLength(0);
        await handleDemoCatalogueStart(fake.db, job(jobId));
        expect(await startCatalogueDemo(fake.db, request, task, signal))
            .toMatchObject({ ok: true, data: { jobId: otherJobId } });
        await handleDemoCatalogueStart(fake.db, job(otherJobId));
        expect(fake.jobs.get(jobId)).toMatchObject({ project_id: projectId, documents_done: 1, result: { prompt: savedPrompt } });
        expect(fake.jobs.get(otherJobId)).toMatchObject({ project_id: nextProjectId, documents_done: 1 });

        expect(fake.callsFor("set_project_labels", "rpc")[0].payload).toMatchObject({ p_project_id: projectId, p_labels: labels });
        expect(fake.callsFor("import_prompt_rubric", "rpc")[0].payload).toMatchObject({
            p_project_id: projectId, p_title: draft.title, p_body: draft.body, p_criteria: [criterion],
        });
        expect(fake.callsFor("resolve_project_folder_path", "rpc")[0].payload).toMatchObject({
            target_project_id: projectId, path_segments: ["Contracts", "Leases"], conflict_resolution: "reuse",
        });
        const published = fake.callsFor("publish_linked_demo_document", "rpc");
        expect(published[0].payload).toMatchObject({
            p_folder_id: folderId, p_token: claimToken,
            p_version: { filename: "Lease.pdf", file_type: "pdf", size_bytes: 3 },
            p_demo_source: { taskId: task.id, taskVersion: 2, documentId: "file-a", sha256: "a".repeat(64),
                textSha256: knownText.sha256, textFormatVersion: knownText.formatVersion, textSize: 0 },
        });
        expect(published[0].payload).not.toHaveProperty("p_text");
        expect(published[0].payload).not.toHaveProperty("p_version.storage_path");
        expect(mocks.fetch.mock.calls.map(([url]) => url.pathname)).toEqual(
            Array(4).fill(`/v1/tasks/${encodeURIComponent(task.id)}/versions/2`),
        );
        expect(mocks.copy).not.toHaveBeenCalled();
        expect(fake.callsFor("reserve_demo_catalogue_document", "rpc")).toHaveLength(0);
        expect(fake.callsFor("finish_linked_demo_start", "rpc")).toHaveLength(2);
    });

    it("lets a job queued before linked metadata keep its copy lifecycle", async () => {
        const fake = database({ legacyCopy: true });
        await startCatalogueDemo(fake.db, request, task, new AbortController().signal);
        await handleDemoCatalogueStart(fake.db, job(jobId));
        expect(fake.callsFor("publish_demo_catalogue_document", "rpc")[0].payload).toMatchObject({
            p_cleanup_id: cleanupId, p_text: "", p_conversion: null,
        });
        expect(mocks.copy).toHaveBeenCalledOnce();
    });

    it.each([
        ["docx", false],
        ["xlsx", false],
        ["pptx", false],
        ["doc", true],
        ["ppt", true],
    ])("publishes a copied %s with the expected conversion policy", async (fileType, converts) => {
        const fake = database({ legacyCopy: true });
        const filename = `Lease.${fileType}`;
        const manifest = {
            ...version,
            documents: version.documents.map(document => ({
                ...document, filename, relativePath: `Contracts/Leases/${filename}`,
                contentType: contentTypeForDocumentType(fileType),
            })),
        };
        const fetchFixture = mocks.fetch.getMockImplementation()!;
        mocks.fetch.mockImplementation((url: URL, init: RequestInit) =>
            url.pathname.endsWith("/versions/2") ? Promise.resolve(Response.json(manifest)) : fetchFixture(url, init),
        );

        await startCatalogueDemo(fake.db, request, task, new AbortController().signal);
        await handleDemoCatalogueStart(fake.db, job(jobId));

        expect(mocks.copy).toHaveBeenCalledOnce();
        expect(fake.callsFor("publish_demo_catalogue_document", "rpc")[0].payload).toMatchObject({
            p_version: { filename, file_type: fileType, pdf_storage_path: null },
            p_conversion: converts ? { fileType, finalizeDocumentStatus: false } : null,
        });
    });

    it("deletes the private project after the runner records terminal failure", async () => {
        const fake = database({ publish: false });
        await startCatalogueDemo(fake.db, request, task, new AbortController().signal);
        await expect(handleDemoCatalogueStart(fake.db, job(jobId))).rejects.toThrow("The demo project or its workspace is no longer available.");
        await cleanupFailedDemoCatalogueStart(fake.db, job(jobId));
        expect(fake.callsFor("discard_failed_demo_catalogue_project", "rpc")[0].payload).toEqual({ p_job_id: jobId });
        expect(fake.projects.has(projectId)).toBe(false);
        expect(fake.jobs.get(jobId)?.completed_at).toBeNull();
    });

    it.each([
        { documentCount: 5001 },
        { totalDocumentBytes: 1024 ** 3 + 1 },
        { totalDocumentBytes: 4 },
    ])("refuses an out-of-bounds manifest before enqueue or project creation", async change => {
        const fake = database();
        mocks.fetch.mockResolvedValueOnce(Response.json({ ...version, ...change }));
        await expect(startCatalogueDemo(fake.db, request, task, new AbortController().signal)).resolves.toMatchObject({
            ok: false, kind: "unavailable",
        });
        expect(fake.callsFor("enqueue_demo_catalogue_start", "rpc")).toHaveLength(0);
        expect(fake.callsFor("create_project_with_memory", "rpc")).toHaveLength(0);
    });

    it("returns a known grouping label validation failure before enqueue", async () => {
        const fake = database();
        mocks.fetch.mockResolvedValueOnce(Response.json({ ...version, labels: [{ dimension: "practice_area", value: " " }] }));
        await expect(startCatalogueDemo(fake.db, request, task, new AbortController().signal)).resolves.toMatchObject({ ok: false, kind: "validation" });
        expect(fake.callsFor("enqueue_demo_catalogue_start", "rpc")).toHaveLength(0);
    });

    it("refuses a disabled or inaccessible workspace before reaching the island", async () => {
        const disabled = database({ enabled: false });
        const inaccessible = database({ member: false });
        expect(await listCatalogueTasks(disabled.db, request, {})).toMatchObject({ ok: false, kind: "not_found" });
        expect(await listCatalogueTasks(inaccessible.db, request, {})).toMatchObject({ ok: false, kind: "not_found" });
        expect(mocks.fetch).not.toHaveBeenCalled();
        expect(disabled.callsFor("create_project_with_memory", "rpc")).toHaveLength(0);
    });

    it("lists public catalogue metadata and only associates the caller's recent project", async () => {
        const fake = database();
        const page = await listCatalogueTasks(fake.db, request, { search: "renewal" });
        expect(page).toMatchObject({ ok: true, data: { tasks: [{ id: task.id, startedProjectId: projectId }], total: 1 } });
        const preview = await previewCatalogueTask(fake.db, request, task, new AbortController().signal);
        expect(preview).toMatchObject({ ok: true, data: { licence: "MIT", attribution: "Harvey Labs", documents: version.documents } });
        expect(fake.callsFor("latest_demo_projects", "rpc")).toMatchObject([
            { payload: { p_org_id: orgId, p_user_id: "member", p_task_ids: [task.id] } },
            { payload: { p_org_id: orgId, p_user_id: "member", p_task_ids: [task.id] } },
        ]);
    });

    it("lets members see connector status while withholding installation configuration", async () => {
        const fake = database();
        expect(await catalogueSettings(fake.db, request.actor, orgId)).toEqual({
            ok: true, data: { enabled: true, canManage: false, canConfigure: false, configured: true, managed: true, baseUrl: null },
        });
        expect(await updateCatalogueSettings(fake.db, request.actor, orgId, { enabled: false }))
            .toMatchObject({ ok: false, kind: "forbidden" });
        expect(fake.callsFor("save_demo_catalogue_settings")).toHaveLength(0);
    });

    it("opens only document IDs declared by the selected task version", async () => {
        const fake = database();
        const signal = new AbortController().signal;
        expect(await openCatalogueDocument(fake.db, request, task, "unlisted", signal))
            .toMatchObject({ ok: false, kind: "not_found" });
        expect(mocks.fetch).toHaveBeenCalledTimes(1);

        const result = await openCatalogueDocument(fake.db, request, task, "file-a", signal);
        expect(result).toMatchObject({ ok: true, data: { document: version.documents[0] } });
        if (result.ok) expect([...new Uint8Array(await new Response(result.data.body).arrayBuffer())]).toEqual([1, 2, 3]);
    });
});
