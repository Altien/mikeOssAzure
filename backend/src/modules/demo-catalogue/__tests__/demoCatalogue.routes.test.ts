import { once } from "node:events";
import http from "node:http";
import type { AddressInfo } from "node:net";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeFakeDb } from "../../../test/helpers/fakeDb";

const mocks = vi.hoisted(() => ({
    createServerSupabase: vi.fn(),
    islandFetch: vi.fn<(url: URL, init: RequestInit) => Promise<Response>>(),
    reportError: vi.fn(),
    reportMessage: vi.fn(),
}));

vi.mock("../../../lib/supabase", async importOriginal => ({
    ...(await importOriginal<typeof import("../../../lib/supabase")>()),
    createServerSupabase: mocks.createServerSupabase,
}));
vi.mock("../../../lib/mcp/client", async importOriginal => ({
    ...(await importOriginal<typeof import("../../../lib/mcp/client")>()),
    guardedFetch: mocks.islandFetch,
}));
vi.mock("../../../lib/observability/sentry", async importOriginal => ({
    ...(await importOriginal<typeof import("../../../lib/observability/sentry")>()),
    reportError: mocks.reportError,
    reportMessage: mocks.reportMessage,
}));
vi.mock("../../../lib/auth/providers/local", () => ({
    validateLocalToken: async () => ({
        ok: true,
        principal: { userId: "member", email: "member@example.test", provider: "local", roles: [], groups: [] },
    }),
}));
vi.mock("../../../lib/auth/profileAdmission", () => ({
    initializeAuthenticatedProfile: async () => undefined,
}));

import { makeApp } from "../../../test/helpers/buildTestApp";

const workspace = "185729fd-21b7-4b2a-82dd-26d1e83946a4";
const jobId = "11fe4496-7727-4d71-bb79-426e83603507";
const authorization = "Bearer catalogue-test-member";
const taskId = "harvey-labs/contracts/renewal";
const versionPath = `/tasks/${encodeURIComponent(taskId)}/versions/2`;
const documentPath = `${versionPath}/documents/lease`;
const route = (suffix: string) => `/api/demo-catalogue${suffix}?workspace=${workspace}`;
const encode = (value: string) => new TextEncoder().encode(value);
const document = {
    id: "lease", filename: "Lease.pdf", relativePath: "Contracts/Lease.pdf", contentType: "application/pdf",
    size: 6, sha256: "bef57ec7f53a6d40beb640a780a639c83bc29ac8a9816f1fc6c5c6dcd93c4721",
};
const version = {
    id: taskId, taskVersion: 2, title: "Review a lease renewal",
    catalogueSource: { id: "harvey-labs", name: "Harvey Labs" }, labels: [],
    documentCount: 1, totalDocumentBytes: document.size, criteriaCount: 1,
    prompt: { title: "Review a lease renewal", body: "Find the lease renewal date." },
    rubric: { criteria: [{ externalId: "C1", title: "Renewal date", passCondition: "State the renewal date." }] },
    licence: "MIT", attribution: "Harvey Labs", documents: [document],
};
const queued = { jobId, documentsDone: 0, documentsTotal: 1, status: "queued", result: null };

function catalogueDb() {
    return makeFakeDb(({ table }) => {
        switch (table) {
            case "org_members": return { data: { role: "member" } };
            case "organizations": return { data: { kind: "team" } };
            case "demo_catalogue_organizations": return { data: { enabled: true } };
            case "enqueue_demo_catalogue_start": return { data: jobId };
            case "demo_catalogue_start_status": return { data: queued };
            case "latest_demo_projects": return { data: [] };
            default: throw new Error(`Unexpected catalogue test query: ${table}`);
        }
    });
}

function serveDocument(manifest = document, body: BodyInit = encode("abcdef")) {
    mocks.islandFetch.mockImplementation(async (url, init) => {
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer fixture-catalogue-key");
        if (url.pathname === `/v1${versionPath}`) return Response.json({ ...version, documents: [manifest] });
        expect(url.pathname).toBe(`/v1${documentPath}`);
        return new Response(body, { headers: { "Content-Type": "text/html" } });
    });
}

async function withSocket<T>(run: (base: string) => Promise<T>): Promise<T> {
    const server = makeApp().listen(0, "127.0.0.1");
    try {
        await once(server, "listening");
        return await run(`http://127.0.0.1:${(server.address() as AddressInfo).port}`);
    } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
    }
}

describe("Demo catalogue HTTP routes", () => {
    let fake: ReturnType<typeof catalogueDb>;

    beforeEach(() => {
        vi.clearAllMocks();
        vi.stubEnv("AUTH_PROVIDER", "local");
        vi.stubEnv("TENANCY_MODE", "single");
        vi.stubEnv("TENANT_REQUESTS_PER_MINUTE", "0");
        vi.stubEnv("KEY_VAULT_NAME", "");
        vi.stubEnv("DB_JOBS_ENABLED", "true");
        vi.stubEnv("DEMO_CATALOGUE_URL", "https://catalogue.example.test/");
        vi.stubEnv("DEMO_CATALOGUE_READ_KEY", "fixture-catalogue-key");
        fake = catalogueDb();
        mocks.createServerSupabase.mockReturnValue(fake.db);
        serveDocument();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
    });

    it("refuses to change catalogue settings as a workspace member", async () => {
        const res = await request(makeApp()).patch(route("/settings"))
            .set("Authorization", authorization).send({ enabled: false }).expect(403);

        expect(res.body.detail).toBe("Organization admin access is required.");
        expect(fake.callsFor("save_demo_catalogue_settings", "rpc")).toHaveLength(0);
        expect(mocks.islandFetch).not.toHaveBeenCalled();
    });

    it.each([
        { filename: "Lease.pdf", contentType: "application/pdf", servedType: "application/pdf", disposition: "inline" },
        { filename: "Lease.html", contentType: "text/html", servedType: "application/octet-stream", disposition: "attachment" },
    ])("serves $filename with $disposition and sandboxed document headers", async ({ filename, contentType, servedType, disposition }) => {
        serveDocument({ ...document, filename, relativePath: `Contracts/${filename}`, contentType });

        const res = await request(makeApp()).get(route(documentPath))
            .set("Authorization", authorization).expect(200);

        expect(res.headers).toMatchObject({
            "content-type": servedType,
            "content-disposition": `${disposition}; filename="${filename}"; filename*=UTF-8''${filename}`,
            "content-length": "6",
            "x-content-type-options": "nosniff",
            "content-security-policy": "sandbox",
            "cache-control": "private, no-store",
        });
        expect(res.body).toEqual(Buffer.from("abcdef"));
    });

    it.each([
        { scenario: "short", second: "de", extra: "" },
        { scenario: "oversized", second: "def", extra: "!" },
    ])("terminates an incomplete download when the island body is $scenario", async ({ second, extra }) => {
        let finishBody!: () => void;
        serveDocument(document, new ReadableStream<Uint8Array>({
            start(controller) {
                controller.enqueue(encode("abc"));
                controller.enqueue(encode(second));
                finishBody = () => {
                    if (extra) controller.enqueue(encode(extra));
                    controller.close();
                };
            },
        }));

        const received = await withSocket(base => new Promise<{ status?: number; body: string; complete: boolean }>((resolve, reject) => {
            const req = http.get(base + route(documentPath), { headers: { authorization } }, res => {
                let body = "";
                res.setEncoding("utf8");
                // Let the client receive an initial chunk before the island exposes the mismatch.
                res.once("data", finishBody);
                res.on("data", (chunk: string) => { body += chunk; });
                res.once("error", () => undefined);
                res.once("close", () => resolve({ body, complete: res.complete, status: res.statusCode }));
            });
            req.once("error", reject);
            req.setTimeout(2_000, () => req.destroy(new Error("Catalogue download timed out")));
        }));

        expect(received).toEqual({ status: 200, body: "abc", complete: false });
        expect(mocks.reportError).toHaveBeenCalledExactlyOnceWith(expect.any(Error), {
            tags: { component: "demo_catalogue", stage: "document_stream" },
        });
    });

    it("returns 201 and queues Start for a task ID containing slashes", async () => {
        const app = makeApp();
        const res = await request(app).post(route(`${versionPath}/start`))
            .set("Authorization", authorization).expect(201);

        expect(res.body).toEqual(queued);
        expect(mocks.islandFetch).toHaveBeenCalledOnce();
        expect(mocks.islandFetch.mock.calls[0][0].pathname).toBe(`/v1${versionPath}`);
        expect(fake.callsFor("enqueue_demo_catalogue_start", "rpc")).toMatchObject([{ payload: {
            p_org_id: workspace, p_user_id: "member", p_task_id: taskId, p_task_version: 2, p_documents_total: 1,
        } }]);
        await request(app).get(route(`/start/${res.body.jobId}`)).set("Authorization", authorization).expect(200, queued);
    });

    it.each([
        { scenario: "encoded", path: versionPath },
        { scenario: "decoded by the ingress", path: `/tasks/${taskId}/versions/2` },
    ])("previews a task whose slashes arrive $scenario", async ({ path }) => {
        const res = await request(makeApp()).get(route(path)).set("Authorization", authorization).expect(200);

        expect(res.body).toMatchObject({ id: taskId, taskVersion: 2, startedProjectId: null });
        expect(mocks.islandFetch.mock.calls[0][0].pathname).toBe(`/v1${versionPath}`);
    });

    it.each(["fetch", "stream"] as const)("propagates a client disconnect during the island %s without reporting it", async phase => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
        await withSocket(base => new Promise<void>((resolve, reject) => {
            const deadline = setTimeout(() => reject(new Error("Catalogue abort was not propagated")), 2_000);
            const req = http.get(base + route(documentPath), { headers: { authorization } }, res => {
                if (phase === "stream" && res.statusCode === 200) {
                    res.once("error", () => undefined);
                    res.once("data", () => req.destroy());
                    return;
                }
                res.resume();
                clearTimeout(deadline);
                reject(new Error(`Unexpected catalogue response: ${res.statusCode}`));
            });
            req.once("error", error => {
                if ((error as NodeJS.ErrnoException).code === "ECONNRESET") return;
                clearTimeout(deadline);
                reject(error);
            });
            mocks.islandFetch.mockImplementation(async (url, init) => {
                if (url.pathname === `/v1${versionPath}`) return Response.json(version);
                expect(url.pathname).toBe(`/v1${documentPath}`);
                const signal = init.signal!;
                const onAbort = (stop: (reason: unknown) => void) => {
                    signal.addEventListener("abort", () => {
                        clearTimeout(deadline);
                        stop(signal.reason);
                        setImmediate(resolve);
                    }, { once: true });
                };
                if (phase === "stream") {
                    return new Response(new ReadableStream<Uint8Array>({
                        start(controller) {
                            controller.enqueue(encode("abc"));
                            controller.enqueue(encode("d"));
                            onAbort(reason => controller.error(reason));
                        },
                    }));
                }
                return new Promise((_resolve, rejectFetch) => {
                    onAbort(rejectFetch);
                    req.destroy();
                });
            });
        }));

        expect(mocks.reportError).not.toHaveBeenCalled();
        expect(mocks.reportMessage).not.toHaveBeenCalled();
        expect(consoleError).not.toHaveBeenCalled();
    });
});
