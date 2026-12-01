import { resetModelRegistryCache } from "../../../lib/llm/registry";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { getUserApiKeys, getOrgWorkKeys, memberOf, guardedFetch, tenant, reportError, readMemberModelCredential, memberModelsRpc } = vi.hoisted(
    () => ({
        getUserApiKeys: vi.fn(),
        // The keys an organization's work runs on, by organization id.
        getOrgWorkKeys: vi.fn(),
        // The organizations user-1 belongs to.
        memberOf: { ids: [] as string[] },
        guardedFetch: vi.fn(),
        tenant: { current: undefined as { tenantId: string } | undefined },
        reportError: vi.fn(),
        readMemberModelCredential: vi.fn(),
        memberModelsRpc: vi.fn(),
    }),
);

vi.mock("../../../lib/mcp/client", () => ({ guardedFetch }));

vi.mock("../../../lib/tenantContext", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../lib/tenantContext")>()),
    currentTenant: () => tenant.current,
}));

// No tenant model policy: every listed model stays.
vi.mock("../../../lib/tenantSettings", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../lib/tenantSettings")>()),
    filterTenantModels: async <T,>(models: readonly T[]) => [...models],
}));

vi.mock("../../../lib/observability/sentry", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../../lib/observability/sentry")>()),
    reportError,
}));

vi.mock("../../../middleware/auth", () => ({
    requireAuth: (
        _req: unknown,
        res: { locals: Record<string, unknown> },
        next: () => void,
    ) => {
        res.locals.userId = "user-1";
        next();
    },
}));

// Only the workspace check reads the database here: org_members, by id.
vi.mock("../../../lib/supabase", () => ({
    createServerSupabase: vi.fn(() => ({
        rpc: memberModelsRpc,
        from: vi.fn(() => {
            let orgId = "";
            const query = {
                select: () => query,
                is: () => query,
                eq: (column: string, value: string) => {
                    if (column === "org_id") orgId = value;
                    return query;
                },
                maybeSingle: async () => ({
                    data: memberOf.ids.includes(orgId)
                        ? { org_id: orgId }
                        : null,
                    error: null,
                }),
            };
            return query;
        }),
    })),
}));

vi.mock("../../../lib/providerCredentials/index", () => ({
    readMemberModelCredential,
    getOrganisationApiKeys: (...args: unknown[]) => getUserApiKeys(...args),
    getUserApiKeys: (...args: unknown[]) => getUserApiKeys(...args),
    // Personal work runs on the caller's own keys; an organization's on its.
    getEffectiveApiKeys: (userId: string, orgId: unknown, db: unknown) =>
        orgId ? getOrgWorkKeys(orgId) : getUserApiKeys(userId, db),
}));

import { modelsRouter } from "../models.routes";
import { listConfiguredModels } from "../models.service";
import type { Db } from "../../../lib/supabase";
import {
    INTERNAL_ERROR_CODE,
    INTERNAL_ERROR_MESSAGE,
} from "../../../lib/httpError";
import { BlockedDestinationError } from "../../../lib/blockedDestination";

const app = express();
app.use(express.json());
app.use("/api/models", modelsRouter);

describe("GET /api/models/openrouter", () => {
    // Dev drift: restore the configured-model environment after each case.
    const originalConfig = process.env.MIKE_MODEL_CONFIG_JSON;
    beforeEach(() => {
        getUserApiKeys.mockResolvedValue({ openai: "user-openai-key" });
        process.env.MIKE_MODEL_CONFIG_JSON = JSON.stringify({
            models: [
                {
                    id: "local-qwen",
                    label: "Local Qwen",
                    provider: "openai-compatible",
                    location: "local",
                    baseUrl: "http://localhost:8000/v1",
                },
                {
                    id: "cloud-user-key",
                    provider: "openai-compatible",
                    location: "cloud",
                    baseUrl: "https://models.example.test/v1",
                    apiKeyProvider: "openai",
                },
                {
                    id: "cloud-missing-env",
                    provider: "openai-compatible",
                    location: "cloud",
                    baseUrl: "https://missing.example.test/v1",
                    apiKeyEnv: "MISSING_CONFIGURED_MODEL_KEY",
                },
            ],
        });
        delete process.env.MISSING_CONFIGURED_MODEL_KEY;
        resetModelRegistryCache();
    });

    afterEach(() => {
        if (originalConfig === undefined) {
            delete process.env.MIKE_MODEL_CONFIG_JSON;
        } else {
            process.env.MIKE_MODEL_CONFIG_JSON = originalConfig;
        }
        resetModelRegistryCache();
        vi.clearAllMocks();
    });

    it("lists administrator-entered models for every picker, with no address or key", async () => {
        vi.stubEnv("KEY_VAULT_NAME", "");
        vi.stubEnv("META_BASE_URL", "");
        vi.stubEnv("META_API_KEY", "secret-meta-value");
        vi.stubEnv("META_MODELS", "muse-spark-1.1");
        try {
            const response = await request(app).get("/api/models/configured");
            expect(response.status).toBe(200);
            expect(response.body.models).toContainEqual({
                id: "meta/muse-spark-1.1",
                label: "muse-spark-1.1",
                group: "Meta (Muse)",
                location: "cloud",
                source: "Configured",
            });
            expect(response.text).not.toContain("secret-meta-value");
            expect(response.text).not.toContain("api.meta.ai");
        } finally {
            vi.unstubAllEnvs();
        }
    });

    it("returns only usable models without exposing endpoint credentials", async () => {
        const response = await request(app).get("/api/models/configured");

        expect(response.status).toBe(200);
        expect(response.body.models).toEqual([
            {
                id: "local-qwen",
                label: "Local Qwen",
                group: "Configured",
                location: "local",
                source: "Configured",
            },
            {
                id: "cloud-user-key",
                label: "cloud-user-key",
                group: "Configured",
                location: "cloud",
                source: "Configured",
            },
        ]);
        expect(response.text).not.toContain("baseUrl");
        expect(response.text).not.toContain("user-openai-key");
    });
});

describe("catalogs for an organization workspace", () => {
    const ORG = "0b1c2d3e-0000-4000-8000-000000000001";

    beforeEach(() => {
        memberOf.ids = [ORG];
        getUserApiKeys.mockResolvedValue({ openrouter: "or-user-key" });
        getOrgWorkKeys.mockResolvedValue({ openrouter: "or-org-key" });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
        memberOf.ids = [];
    });

    const stubCatalog = () => {
        // A fresh body per request: a Response can be read once.
        const fetchMock = vi.fn(
            async (..._args: unknown[]) =>
                new Response(JSON.stringify({ data: [] }), { status: 200 }),
        );
        vi.stubGlobal("fetch", fetchMock);
        return fetchMock;
    };
    const sentKey = (fetchMock: ReturnType<typeof stubCatalog>) =>
        JSON.stringify(fetchMock.mock.calls[0]?.[1] ?? {});

    it("lists with the organization's key, not the caller's own", async () => {
        const fetchMock = stubCatalog();

        const response = await request(app).get(
            `/api/models/openrouter?workspace=${ORG}`,
        );

        expect(response.status).toBe(200);
        expect(getOrgWorkKeys).toHaveBeenCalledWith(ORG);
        expect(sentKey(fetchMock)).toContain("or-org-key");
        expect(sentKey(fetchMock)).not.toContain("or-user-key");
    });

    it("lists with the caller's own key for personal work", async () => {
        const fetchMock = stubCatalog();

        for (const query of ["", "?workspace=personal"]) {
            fetchMock.mockClear();
            const response = await request(app).get(
                `/api/models/openrouter${query}`,
            );
            expect(response.status).toBe(200);
            expect(sentKey(fetchMock)).toContain("or-user-key");
        }
        expect(getOrgWorkKeys).not.toHaveBeenCalled();
    });

    it("hides an organization the caller does not belong to", async () => {
        const fetchMock = stubCatalog();
        memberOf.ids = [];

        const response = await request(app).get(
            `/api/models/openrouter?workspace=${ORG}`,
        );

        expect(response.status).toBe(404);
        expect(response.body.code).toBe("workspace_not_found");
        expect(getOrgWorkKeys).not.toHaveBeenCalled();
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("rejects a workspace that is not an organization id", async () => {
        const fetchMock = stubCatalog();

        const response = await request(app).get(
            "/api/models/openrouter?workspace=not-an-id",
        );

        expect(response.status).toBe(400);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe("GET /models/openrouter", () => {
    beforeEach(() => {
        getUserApiKeys.mockResolvedValue({ openrouter: "or-user-key" });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
        delete process.env.OPENROUTER_BASE_URL;
    });

    it("honors OPENROUTER_BASE_URL like the chat adapter", async () => {
        process.env.OPENROUTER_BASE_URL = "http://localhost:4141/api/v1/";
        const fetchMock = vi
            .fn()
            .mockResolvedValue(
                new Response(JSON.stringify({ data: [] }), { status: 200 }),
            );
        vi.stubGlobal("fetch", fetchMock);

        const response = await request(app).get("/api/models/openrouter");

        expect(response.status).toBe(200);
        expect(String(fetchMock.mock.calls[0]?.[0])).toMatch(
            /^http:\/\/localhost:4141\/api\/v1\/models\?/,
        );
    });

    it("requires a configured OpenRouter key", async () => {
        getUserApiKeys.mockResolvedValue({});
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        const response = await request(app).get("/api/models/openrouter");

        expect(response.status).toBe(422);
        expect(response.body.code).toBe("missing_api_key");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns the authenticated OpenRouter catalog in selector shape", async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            new Response(
                JSON.stringify({
                    data: [
                        {
                            id: "anthropic/claude-sonnet-4.5",
                            name: "Claude Sonnet 4.5",
                            pricing: {
                                prompt: "0.000003",
                                completion: "0.000015",
                            },
                        },
                        { id: "openai/gpt-5.4" },
                        { id: null, name: "Invalid" },
                    ],
                }),
                {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                },
            ),
        );
        vi.stubGlobal("fetch", fetchMock);

        const response = await request(app).get("/api/models/openrouter");

        expect(response.status).toBe(200);
        expect(response.body.models).toEqual([
            {
                id: "anthropic/claude-sonnet-4.5",
                label: "Claude Sonnet 4.5",
                pricing: { input: "0.000003", output: "0.000015" },
            },
            { id: "openai/gpt-5.4", label: "openai/gpt-5.4" },
        ]);
        expect(fetchMock).toHaveBeenCalledWith(
            expect.stringContaining("https://openrouter.ai/api/v1/models?"),
            expect.objectContaining({
                headers: { Authorization: "Bearer or-user-key" },
                signal: expect.any(AbortSignal),
            }),
        );
    });

    it("gives up on a catalog endpoint that never answers after 15 seconds", async () => {
        // A provider that accepts the connection and then stalls used to hold
        // the request handler forever; the catalog fetch now carries a
        // 15-second abort signal, like the Bedrock and compatible adapters.
        const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
        vi.stubGlobal(
            "fetch",
            vi.fn().mockRejectedValue(
                new DOMException("The operation was aborted due to timeout", "TimeoutError"),
            ),
        );
        const response = await request(app).get("/api/models/openrouter");
        expect(timeoutSpy).toHaveBeenCalledWith(15_000);
        // The abort rejects the fetch, which the route renders as the generic
        // internal error (a thrown fetch, not an upstream status).
        expect(response.status).toBe(500);
        expect(response.body).toEqual({
            reporting_owner: "backend",
            code: INTERNAL_ERROR_CODE,
            detail: INTERNAL_ERROR_MESSAGE,
        });
        timeoutSpy.mockRestore();
    });

    it("does not expose upstream authentication failures as a success", async () => {
        vi.stubGlobal(
            "fetch",
            vi
                .fn()
                .mockResolvedValue(
                    new Response("invalid key", { status: 401 }),
                ),
        );

        const response = await request(app).get("/api/models/openrouter");

        expect(response.status).toBe(502);
        expect(response.body).toEqual({
            reporting_owner: "backend",
            code: INTERNAL_ERROR_CODE,
            detail: INTERNAL_ERROR_MESSAGE,
        });
        expect(response.text).not.toContain("invalid key");
    });
});

describe("GET /api/models/vercel", () => {
    beforeEach(() => {
        getUserApiKeys.mockResolvedValue({ vercel: "vercel-user-key" });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
    });

    it("requires a configured Vercel AI Gateway key", async () => {
        getUserApiKeys.mockResolvedValue({});
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        const response = await request(app).get("/api/models/vercel");

        expect(response.status).toBe(422);
        expect(response.body.code).toBe("missing_api_key");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns text, tool-capable models from Vercel's public catalog", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(
                new Response(
                    JSON.stringify({
                        data: [
                            {
                                id: "anthropic/claude-sonnet-4.5",
                                name: "Claude Sonnet 4.5",
                                type: "language",
                                tags: ["tool-use"],
                                modalities: { output: ["text"] },
                                pricing: {
                                    input: "0.000003",
                                    output: "0.000015",
                                    varies_by_provider: true,
                                },
                            },
                            {
                                id: "openai/gpt-5.4",
                                type: "language",
                                supported_parameters: ["tools"],
                                pricing: {
                                    input: "0.00000125",
                                    output: "0.00001",
                                    input_tiers: [
                                        { cost: "0.00000125", min: 0 },
                                    ],
                                },
                            },
                            {
                                id: "image/model",
                                type: "image",
                                modalities: { output: ["image"] },
                            },
                            {
                                id: "text/no-tools",
                                type: "language",
                                modalities: { output: ["text"] },
                            },
                        ],
                    }),
                    {
                        status: 200,
                        headers: { "Content-Type": "application/json" },
                    },
                ),
            ),
        );

        const response = await request(app).get("/api/models/vercel");

        expect(response.status).toBe(200);
        expect(response.body.models).toEqual([
            {
                id: "anthropic/claude-sonnet-4.5",
                label: "Claude Sonnet 4.5",
                pricing: {
                    input: "0.000003",
                    output: "0.000015",
                    variesByProvider: true,
                },
            },
            {
                id: "openai/gpt-5.4",
                label: "openai/gpt-5.4",
                pricing: {
                    input: "0.00000125",
                    output: "0.00001",
                    tiered: true,
                },
            },
        ]);
        expect(fetch).toHaveBeenCalledWith(
            "https://ai-gateway.vercel.sh/v1/models",
            expect.objectContaining({ signal: expect.any(AbortSignal) }),
        );
    });
});

describe("GET /models/opencode-go", () => {
    beforeEach(() => {
        getUserApiKeys.mockResolvedValue({ "opencode-go": "oc-user-key" });
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.clearAllMocks();
        delete process.env.OPENCODE_GO_BASE_URL;
    });

    it("requires a configured OpenCode Go key", async () => {
        getUserApiKeys.mockResolvedValue({});
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);

        const response = await request(app).get("/api/models/opencode-go");

        expect(response.status).toBe(422);
        expect(response.body.code).toBe("missing_api_key");
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns supported Chat Completions and Messages models with the key server-side", async () => {
        const fetchMock = vi.fn().mockResolvedValue(
            new Response(
                JSON.stringify({
                    data: [
                        // Qwen and MiniMax use Anthropic Messages; GPT uses the
                        // unsupported Responses protocol.
                        { id: "qwen3.8-max", name: "Qwen3.8 Max" },
                        { id: "gpt-5.6-luna", name: "GPT-5.6 Luna" },
                        { id: "minimax-m3", name: "MiniMax M3" },
                        { id: "glm-5.3", name: "GLM-5.3" },
                        { id: "qwen3.8-max", name: "Qwen3.8 Max (updated)" },
                        { id: "kimi-k3" },
                        // The upstream response has no protocol metadata, so
                        // unknown future models must fail closed too.
                        { id: "future-model", name: "Future Model" },
                        { id: "bad id" },
                        { id: "   " },
                        null,
                    ],
                }),
                {
                    status: 200,
                    headers: { "Content-Type": "application/json" },
                },
            ),
        );
        vi.stubGlobal("fetch", fetchMock);

        const response = await request(app).get("/api/models/opencode-go");

        expect(response.status).toBe(200);
        expect(response.body.models).toEqual([
            { id: "glm-5.3", label: "GLM-5.3" },
            { id: "kimi-k3", label: "kimi-k3" },
            { id: "minimax-m3", label: "MiniMax M3" },
            { id: "qwen3.8-max", label: "Qwen3.8 Max (updated)" },
        ]);
        expect(fetchMock).toHaveBeenCalledWith(
            "https://opencode.ai/zen/go/v1/models",
            expect.objectContaining({
                headers: { Authorization: "Bearer oc-user-key" },
                signal: expect.any(AbortSignal),
            }),
        );
        // The user's key must never reach the browser.
        expect(JSON.stringify(response.body)).not.toContain("oc-user-key");
    });

    it("honors OPENCODE_GO_BASE_URL like the chat adapter", async () => {
        process.env.OPENCODE_GO_BASE_URL = "http://localhost:4242/v1/";
        const fetchMock = vi
            .fn()
            .mockResolvedValue(
                new Response(JSON.stringify({ data: [] }), { status: 200 }),
            );
        vi.stubGlobal("fetch", fetchMock);

        const response = await request(app).get("/api/models/opencode-go");

        expect(response.status).toBe(200);
        expect(fetchMock.mock.calls[0]?.[0]).toBe(
            "http://localhost:4242/v1/models",
        );
    });

    it("reports an upstream failure as a bad gateway", async () => {
        const consoleError = vi
            .spyOn(console, "error")
            .mockImplementation(() => {});
        vi.stubGlobal(
            "fetch",
            vi.fn().mockResolvedValue(new Response("nope", { status: 401 })),
        );

        const response = await request(app).get("/api/models/opencode-go");

        expect(response.status).toBe(502);
        expect(response.body).toEqual({
            reporting_owner: "backend",
            code: INTERNAL_ERROR_CODE,
            detail: INTERNAL_ERROR_MESSAGE,
        });
        expect(response.text).not.toContain("nope");
        expect(consoleError).toHaveBeenCalledOnce();
        consoleError.mockRestore();
    });
});

describe("GET /models/bedrock", () => {
    const fetchMock = vi.fn();
    const arn = "arn:aws:bedrock:us-east-1::foundation-model/test.chat-v1";
    beforeEach(() => {
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
        getUserApiKeys.mockResolvedValue({ bedrock: "private-key", providerSettings: { bedrock: { region: "us-east-1" } } });
    });
    afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

    it("matches inference profiles to text models without rescanning the catalog per profile", async () => {
        const summaries = Array.from({ length: 300 }, (_, i) => ({
            modelId: `test.chat-v${i}`, modelArn: arn.replace("chat-v1", `chat-v${i}`), modelName: `Chat ${i}`,
            outputModalities: ["TEXT"], inferenceTypesSupported: ["PROVISIONED"],
        }));
        const profiles = Array.from({ length: 300 }, (_, i) => ({
            inferenceProfileId: `us.chat-${i}`, inferenceProfileName: `Chat ${i}`, status: "ACTIVE",
            models: [{ modelArn: arn.replace("us-east-1", "us-west-2").replace("chat-v1", `chat-v${i}`) }],
        }));
        fetchMock
            .mockResolvedValueOnce(Response.json({ modelSummaries: summaries }))
            .mockResolvedValueOnce(Response.json({ inferenceProfileSummaries: profiles }));
        const split = vi.spyOn(String.prototype, "split");
        let response;
        let splits: number;
        try {
            response = await request(app).get("/api/models/bedrock");
        } finally {
            // Read before restoring: mockRestore also clears the recorded calls.
            splits = split.mock.calls.length;
            split.mockRestore();
        }
        expect(response.body.models).toHaveLength(300);
        // Linear in models + profiles (the old scan split ~2 ARNs per model
        // per profile: tens of thousands here).
        expect(splits).toBeLessThan(5_000);
    });

    it("uses the user's key and region, filters non-text models and paginates profiles", async () => {
        fetchMock.mockResolvedValueOnce(Response.json({ modelSummaries: [
            { modelId: "test.chat-v1", modelArn: arn, modelName: "Chat", outputModalities: ["TEXT"], inferenceTypesSupported: ["ON_DEMAND"] },
            { modelId: "image", outputModalities: ["IMAGE"], inferenceTypesSupported: ["ON_DEMAND"] },
            { modelId: "bad id", outputModalities: ["TEXT"], inferenceTypesSupported: ["ON_DEMAND"] },
        ] })).mockResolvedValueOnce(Response.json({ inferenceProfileSummaries: [
            { inferenceProfileId: "us.chat", inferenceProfileName: "Cross-region Chat", status: "ACTIVE", models: [{ modelArn: arn.replace("us-east-1", "us-west-2") }] },
            { inferenceProfileId: "inactive", status: "INACTIVE", models: [{ modelArn: arn }] },
        ], nextToken: "next+page" })).mockResolvedValueOnce(Response.json({ inferenceProfileSummaries: [
            { inferenceProfileId: "us.chat", inferenceProfileName: "Cross-region Chat", status: "ACTIVE", models: [{ modelArn: arn }] },
        ] }));
        const response = await request(app).get("/api/models/bedrock");
        expect(response.status).toBe(200);
        expect(response.body.models).toEqual([{ id: "test.chat-v1", label: "Chat" }, { id: "us.chat", label: "Cross-region Chat" }]);
        expect(fetchMock.mock.calls[0][0]).toBe("https://bedrock.us-east-1.amazonaws.com/foundation-models?byOutputModality=TEXT");
        expect(fetchMock.mock.calls[0][1]).toMatchObject({ headers: { Authorization: "Bearer private-key" }, redirect: "error" });
        expect(fetchMock.mock.calls[2][0]).toContain("nextToken=next%2Bpage");
        expect(getUserApiKeys).toHaveBeenCalledWith("user-1", expect.anything());
        expect(JSON.stringify(response.body)).not.toContain("private-key");
    });

    it("requires a saved region and never sends an invalid region upstream", async () => {
        getUserApiKeys.mockResolvedValue({ bedrock: "private-key", providerSettings: { bedrock: { region: "evil.example/path" } } });
        const response = await request(app).get("/api/models/bedrock");
        expect(response.status).toBe(422);
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("returns a safe failure for provider permission errors", async () => {
        fetchMock.mockResolvedValue(new Response("private-key internal detail", { status: 403 }));
        const response = await request(app).get("/api/models/bedrock");
        expect(response.status).toBe(502);
        expect(JSON.stringify(response.body)).not.toContain("private-key");
    });

    // PR #608 regression: with no key of their own, every user lists models
    // on the DEPLOYMENT's AWS account — including its application inference
    // profiles, whose ids/ARNs carry the operator's account id and names.
    it("lists only foundation models and system profiles on the deployment's key", async () => {
        vi.stubEnv("AWS_BEARER_TOKEN_BEDROCK", "operator-key");
        vi.stubEnv("BEDROCK_AWS_REGION", "us-east-1");
        getUserApiKeys.mockResolvedValue({ bedrock: "operator-key", providerSettings: { bedrock: { region: "us-east-1" } } });
        const operatorArn = "arn:aws:bedrock:us-east-1:123456789012:application-inference-profile/a1b2c3d4e5f6";
        fetchMock.mockResolvedValueOnce(Response.json({ modelSummaries: [
            { modelId: "test.chat-v1", modelArn: arn, modelName: "Chat", outputModalities: ["TEXT"], inferenceTypesSupported: ["ON_DEMAND"] },
        ] })).mockResolvedValueOnce(Response.json({ inferenceProfileSummaries: [
            { inferenceProfileId: "us.chat", inferenceProfileName: "Cross-region Chat", type: "SYSTEM_DEFINED", status: "ACTIVE", models: [{ modelArn: arn }] },
            { inferenceProfileId: "a1b2c3d4e5f6", inferenceProfileArn: operatorArn, inferenceProfileName: "Acme litigation team", type: "APPLICATION", status: "ACTIVE", models: [{ modelArn: arn }] },
            { inferenceProfileId: operatorArn, inferenceProfileName: "Acme by ARN", status: "ACTIVE", models: [{ modelArn: arn }] },
        ] }));
        const response = await request(app).get("/api/models/bedrock");
        vi.unstubAllEnvs();
        expect(response.status).toBe(200);
        expect(response.body.models).toEqual([{ id: "test.chat-v1", label: "Chat" }, { id: "us.chat", label: "Cross-region Chat" }]);
        expect(JSON.stringify(response.body)).not.toMatch(/123456789012|a1b2c3d4e5f6|Acme/);
    });

    it("still lists a user's own application profiles on their own key", async () => {
        const ownArn = "arn:aws:bedrock:us-east-1:210987654321:application-inference-profile/own";
        fetchMock.mockResolvedValueOnce(Response.json({ modelSummaries: [
            { modelId: "test.chat-v1", modelArn: arn, modelName: "Chat", outputModalities: ["TEXT"], inferenceTypesSupported: ["ON_DEMAND"] },
        ] })).mockResolvedValueOnce(Response.json({ inferenceProfileSummaries: [
            { inferenceProfileId: "own", inferenceProfileArn: ownArn, inferenceProfileName: "My profile", type: "APPLICATION", status: "ACTIVE", models: [{ modelArn: arn }] },
        ] }));
        const response = await request(app).get("/api/models/bedrock");
        expect(response.body.models).toContainEqual({ id: "own", label: "My profile" });
    });

    it("rejects repeated pagination tokens instead of hanging", async () => {
        fetchMock.mockResolvedValueOnce(Response.json({ modelSummaries: [] }))
            .mockResolvedValue(Response.json({ inferenceProfileSummaries: [], nextToken: "repeat" }));
        const response = await request(app).get("/api/models/bedrock");
        expect(response.status).toBe(502);
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });
});

describe("keyed model catalogues", () => {
    afterEach(() => vi.unstubAllGlobals());

    it("reuses the OpenAI list and fetches a fresh one when requested", async () => {
        const key = "openai-catalogue-test-key";
        getUserApiKeys.mockResolvedValue({ openai: key });
        const fetchMock = vi.fn()
            .mockResolvedValueOnce(Response.json({ data: [{ id: "gpt-first" }, { id: key }] }))
            .mockResolvedValueOnce(Response.json({ data: [{ id: "gpt-latest" }] }));
        vi.stubGlobal("fetch", fetchMock);
        const endpoint = "/api/models/openai";
        const first = await request(app).get(endpoint);
        expect(first.body.models).toEqual([{ id: "gpt-first", label: "gpt-first" }]);
        expect((await request(app).get(endpoint)).body).toEqual(first.body);
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect((await request(app).get(`${endpoint}?refresh=true`)).body.models[0].id).toBe("gpt-latest");
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("offers only Gemini models supporting generateContent", async () => {
        getUserApiKeys.mockResolvedValue({ gemini: "gemini-catalogue-test-key" });
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ models: [
            { name: "models/gemini-account-model", supportedGenerationMethods: ["generateContent"] },
            { name: "models/embedding-model", supportedGenerationMethods: ["embedContent"] },
        ] })));
        const response = await request(app).get("/api/models/gemini");
        expect(response.body.models).toEqual([{ id: "gemini-account-model", label: "gemini-account-model" }]);
    });

    it.each([
        ["claude", "claude-sonnet-5-5"],
        ["mistral", "mistral-large-4"],
        ["kimi", "kimi-k3"],
        ["zai", "glm-5"],
        ["cohere", "command-a-03-2025"],
    ])("returns fixed %s models when the provider list fails", async (provider, model) => {
        getUserApiKeys.mockResolvedValue({ [provider]: "catalogue-fallback-test-key" });
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("private provider response", { status: 401 })));
        const response = await request(app).get(`/api/models/${provider}?refresh=true`);
        expect(response.status).toBe(200);
        expect(response.body.models).toContainEqual({ id: model, label: model });
        expect(JSON.stringify(response.body)).not.toContain("private provider response");
    });
});

describe("member models", () => {
    afterEach(() => vi.unstubAllGlobals());

    it.each(["listed", "any"] as const)("lists and saves only the member's allowed models in %s mode", async (mode) => {
        const key = `member-private-key-${mode}`;
        readMemberModelCredential.mockResolvedValue({
            provider: "openai", key, version: "encrypted-key-version",
            settings: { member_key_policies: { openai: mode }, member_key_models: ["openai/test-listed"] },
        });
        const fetchMock = vi.fn().mockResolvedValue(Response.json({ data: [
            { id: "test-listed" }, { id: "test-other" }, { id: key },
        ] }));
        vi.stubGlobal("fetch", fetchMock);
        memberModelsRpc.mockResolvedValue({ data: true, error: null });

        const result = await request(app).get("/api/models/openai/member-catalogue");
        expect(result.status).toBe(200);
        expect(result.body.models.map(({ id }: { id: string }) => id))
            .toEqual(mode === "listed" ? ["test-listed"] : ["test-listed", "test-other"]);
        expect(result.text).not.toContain(key);
        expect(result.text).not.toContain("encrypted-key-version");
        expect(fetchMock).toHaveBeenCalledWith("https://api.openai.com/v1/models", expect.objectContaining({
            headers: { Authorization: `Bearer ${key}` },
        }));
        expect(readMemberModelCredential).toHaveBeenCalledWith("user-1", "openai", expect.any(Object));

        const endpoint = "/api/models/openai/member-models";
        const denied = await request(app).put(endpoint).send({ model_ids: ["not-listed-by-provider"] });
        expect(denied.status).toBe(400);
        expect(memberModelsRpc).not.toHaveBeenCalled();
        if (mode === "listed") {
            expect((await request(app).put(endpoint).send({ model_ids: ["test-other"] })).status).toBe(400);
        }
        const allowed = mode === "listed" ? "test-listed" : "test-other";
        const saved = await request(app).put(endpoint).send({ model_ids: [allowed] });
        expect(saved.body).toEqual({ models: [allowed] });
        expect(memberModelsRpc).toHaveBeenCalledWith("replace_member_router_models", {
            p_user_id: "user-1", p_router: "openai", p_model_ids: [allowed], p_key_iv: "encrypted-key-version",
        });
    });

    it("does not use the shared key when the member key is unavailable", async () => {
        readMemberModelCredential.mockResolvedValue(null);
        const fetchMock = vi.fn();
        vi.stubGlobal("fetch", fetchMock);
        const response = await request(app).get("/api/models/openai/member-catalogue");
        expect(response.status).toBe(403);
        expect(fetchMock).not.toHaveBeenCalled();
    });
});

describe("GET /models/xai", () => {
    const fetchMock = vi.fn();
    beforeEach(() => {
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
        getUserApiKeys.mockResolvedValue({ xai: "private-key", keySources: { xai: "user" } });
    });
    afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

    it("lists chat models with the user's key and drops media models and unusable ids", async () => {
        fetchMock.mockResolvedValue(Response.json({ data: [
            { id: "grok-4.3" },
            { id: "grok-4.20-0309-reasoning" },
            { id: "grok-imagine-image" },
            { id: "grok-imagine-video" },
            { id: "bad id" },
            { id: 7 },
            { id: "grok-4.3" },
        ] }));
        const response = await request(app).get("/api/models/xai");
        expect(response.status).toBe(200);
        expect(response.body.models).toEqual([
            { id: "grok-4.20-0309-reasoning", label: "grok-4.20-0309-reasoning" },
            { id: "grok-4.3", label: "grok-4.3" },
        ]);
        expect(fetchMock.mock.calls[0][0]).toBe("https://api.x.ai/v1/models");
        expect(fetchMock.mock.calls[0][1]).toMatchObject({ headers: { Authorization: "Bearer private-key" } });
        expect(JSON.stringify(response.body)).not.toContain("private-key");
    });

    it("answers 422 without a key and a safe 502 when xAI fails", async () => {
        getUserApiKeys.mockResolvedValueOnce({});
        expect((await request(app).get("/api/models/xai")).status).toBe(422);
        expect(fetchMock).not.toHaveBeenCalled();

        fetchMock.mockResolvedValue(new Response("private-key internal detail", { status: 401 }));
        const failed = await request(app).get("/api/models/xai");
        expect(failed.status).toBe(502);
        expect(JSON.stringify(failed.body)).not.toContain("private-key");
    });

    it("does not report xAI refusing the user's key (MIKE-BACKEND-CF)", async () => {
        const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
        fetchMock.mockResolvedValue(new Response("bad key", { status: 401 }));
        expect((await request(app).get("/api/models/xai")).status).toBe(502);
        expect(reportError).not.toHaveBeenCalled();
        consoleWarn.mockRestore();
    });
});

describe("GET /models/custom", () => {
    const fetchMock = vi.fn();
    const apiKeys = { custom: "private-key", keySources: { custom: "user" }, providerSettings: { custom: { baseUrl: "https://llm.example.com/v1" } } };
    beforeEach(() => {
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
        guardedFetch.mockReset();
        getUserApiKeys.mockResolvedValue(apiKeys);
    });
    afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

    it("reads the endpoint's model list through the guarded fetch only", async () => {
        guardedFetch.mockResolvedValue(Response.json({ data: [{ id: "llama-4-70b" }, { id: "deepseek/deepseek-v4" }] }));
        const response = await request(app).get("/api/models/custom");
        expect(response.status).toBe(200);
        expect(response.body.models).toEqual([
            { id: "deepseek/deepseek-v4", label: "deepseek/deepseek-v4" },
            { id: "llama-4-70b", label: "llama-4-70b" },
        ]);
        expect(guardedFetch.mock.calls[0][0]).toBe("https://llm.example.com/v1/models");
        expect(guardedFetch.mock.calls[0][1]).toMatchObject({ headers: { Authorization: "Bearer private-key" } });
        expect(fetchMock).not.toHaveBeenCalled();
    });

    it("never calls a saved base URL that is not public https", async () => {
        getUserApiKeys.mockResolvedValue({ custom: "private-key", providerSettings: { custom: { baseUrl: "https://169.254.169.254/latest" } } });
        const response = await request(app).get("/api/models/custom");
        expect(response.status).toBe(422);
        expect(guardedFetch).not.toHaveBeenCalled();
    });

    it("returns a safe failure when the endpoint has no model list or is blocked", async () => {
        guardedFetch.mockResolvedValueOnce(new Response("private-key <html>not found</html>", { status: 404 }));
        const missing = await request(app).get("/api/models/custom");
        expect(missing.status).toBe(502);
        expect(JSON.stringify(missing.body)).not.toContain("private-key");

        guardedFetch.mockRejectedValueOnce(new Error("MCP server URL resolves to a blocked network address."));
        const blocked = await request(app).get("/api/models/custom");
        expect(blocked.status).toBe(502);
        expect(JSON.stringify(blocked.body)).not.toContain("blocked network");
    });

    // The user's endpoint or key is at fault and nothing in Mike can fix it,
    // so the 502 is logged but not filed (MIKE-BACKEND-DE).
    it.each([
        ["answers 401", () => guardedFetch.mockResolvedValueOnce(new Response("denied", { status: 401 }))],
        ["cannot be reached", () => guardedFetch.mockRejectedValueOnce(
            new TypeError("fetch failed", { cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }) }),
        )],
        ["does not resolve", () => guardedFetch.mockRejectedValueOnce(
            Object.assign(new Error("getaddrinfo ENOTFOUND llm.example.com"), { code: "ENOTFOUND" }),
        )],
        ["times out", () => guardedFetch.mockRejectedValueOnce(new DOMException("The operation was aborted due to timeout", "TimeoutError"))],
        ["is refused by the egress guard", () => guardedFetch.mockRejectedValueOnce(
            new BlockedDestinationError("Custom endpoint URL resolves to a blocked network address."),
        )],
    ])("answers 502 without a report when the endpoint %s", async (_case, arrange) => {
        const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => {});
        arrange();
        const response = await request(app).get("/api/models/custom");
        expect(response.status).toBe(502);
        expect(response.body).toMatchObject({ code: INTERNAL_ERROR_CODE, detail: INTERNAL_ERROR_MESSAGE });
        expect(reportError).not.toHaveBeenCalled();
        expect(consoleWarn).toHaveBeenCalledOnce();
        consoleWarn.mockRestore();
    });

    it.each([
        ["a body that is not JSON", () => new Response("<html>ok</html>", { status: 200 })],
        ["JSON that is not a model list", () => Response.json({ models: [] })],
    ])("still reports a 2xx answer with %s", async (_case, body) => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        guardedFetch.mockResolvedValueOnce(body());
        const response = await request(app).get("/api/models/custom");
        expect(response.status).toBe(502);
        expect(reportError).toHaveBeenCalledOnce();
        consoleError.mockRestore();
    });
});

describe("catalog loaders separate Mike's own failures from the provider's", () => {
    const fetchMock = vi.fn();
    beforeEach(() => {
        vi.stubGlobal("fetch", fetchMock);
        fetchMock.mockReset();
    });
    afterEach(() => { vi.unstubAllGlobals(); vi.clearAllMocks(); });

    it.each(["bedrock", "xai", "custom"])("answers 500, not 502, when reading the %s key fails", async (provider) => {
        const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
        getUserApiKeys.mockRejectedValue(new Error("database unavailable"));
        const response = await request(app).get(`/api/models/${provider}`);
        expect(response.status).toBe(500);
        expect(fetchMock).not.toHaveBeenCalled();
        expect(guardedFetch).not.toHaveBeenCalled();
        consoleError.mockRestore();
    });

    it("lists Bedrock models from the region's own partition host", async () => {
        getUserApiKeys.mockResolvedValue({ bedrock: "private-key", providerSettings: { bedrock: { region: "us-iso-east-1" } } });
        fetchMock.mockResolvedValueOnce(Response.json({ modelSummaries: [] }))
            .mockResolvedValueOnce(Response.json({ inferenceProfileSummaries: [] }));
        const response = await request(app).get("/api/models/bedrock");
        expect(response.status).toBe(200);
        expect(fetchMock.mock.calls[0][0]).toBe("https://bedrock.us-iso-east-1.c2s.ic.gov/foundation-models?byOutputModality=TEXT");
    });
});

describe("configured managed models carry the tenant's free price", () => {
    const rpc = vi.fn();
    const db = { rpc } as unknown as Db;
    beforeEach(() => {
        getUserApiKeys.mockResolvedValue({});
        vi.stubEnv("KEY_VAULT_NAME", "");
        vi.stubEnv("META_BASE_URL", "");
        vi.stubEnv("META_API_KEY", "secret-meta-value");
        vi.stubEnv("META_MODELS", "free-one,paid-one");
        tenant.current = { tenantId: "tenant-a" };
    });
    afterEach(() => {
        tenant.current = undefined;
        vi.unstubAllEnvs();
        vi.clearAllMocks();
    });
    const managed = async () =>
        (await listConfiguredModels(db, "user-1")).filter((model) => model.id.startsWith("meta/"));
    const freeIds = async () =>
        (await managed()).filter((model) => model.free).map((model) => model.id);

    it("flags only the model whose price row is zero on the tenant's version", async () => {
        // tenant_free_models() returns only all-zero rows on the tenant's version.
        rpc.mockResolvedValue({ data: [{ provider: "meta", model: "meta/free-one" }], error: null });
        const models = await managed();
        expect(rpc).toHaveBeenCalledWith("tenant_free_models");
        expect(models.find((model) => model.id === "meta/free-one")).toMatchObject({ free: true });
        expect(models.find((model) => model.id === "meta/paid-one")).not.toHaveProperty("free");
    });

    it("flags nothing when the tenant has no price version or no zero-price row", async () => {
        rpc.mockResolvedValue({ data: [], error: null });
        expect(await freeIds()).toEqual([]);
    });

    it("flags nothing and skips the lookup when there is no tenant", async () => {
        tenant.current = undefined;
        expect(await freeIds()).toEqual([]);
        expect(rpc).not.toHaveBeenCalled();
    });

    it("still lists every model, unflagged, when the lookup fails", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
        rpc.mockResolvedValue({ data: null, error: { message: "permission denied" } });
        const models = await managed();
        expect(models.map((model) => model.id)).toEqual(["meta/free-one", "meta/paid-one"]);
        expect(models.some((model) => model.free)).toBe(false);
        expect(warn).toHaveBeenCalled();

        rpc.mockRejectedValue(new Error("network down"));
        expect(await freeIds()).toEqual([]);
        warn.mockRestore();
    });
});

// Exercise the reporting decision through the real SDK and final privacy transport.
describe("catalog reporting envelopes", () => {
    let Sentry: typeof import("@sentry/node");
    let reporting: typeof import("../../../lib/observability/sentry");
    let events: import("@sentry/node").Event[];
    beforeEach(async () => {
        Sentry = await import("@sentry/node");
        reporting = await vi.importActual("../../../lib/observability/sentry");
        const { privacyBoundaryIntegration } = await import("../../../lib/observability/sentryPrivacy.js");
        events = [];
        reporting.resetSentryForTests("official", { initialized: true });
        reportError.mockImplementation(reporting.reportError);
        Sentry.init({
            dsn: "https://test@sentry.invalid/1", defaultIntegrations: false,
            integrations: [Sentry.linkedErrorsIntegration(), privacyBoundaryIntegration()], beforeSend: reporting.scrubEvent,
            transport: () => ({ send: async envelope => {
                for (const [header, payload] of envelope[1]) if (header.type === "event") events.push(payload as import("@sentry/node").Event);
                return { statusCode: 200 };
            }, flush: async () => true }),
        });
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});
    });
    afterEach(async () => {
        await Sentry.close(); reporting.resetSentryForTests(); reportError.mockReset();
        vi.unstubAllGlobals(); vi.restoreAllMocks();
    });
    it.each(["user", "org", "env", undefined] as const)("only silences a proven personal xAI key (%s)", async source => {
        getUserApiKeys.mockResolvedValue({ xai: "PRIVATE_KEY", keySources: { xai: source } });
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("PRIVATE_UPSTREAM_BODY", { status: 401 })));
        const response = await request(app).get("/api/models/xai");
        expect(response.status).toBe(502);
        expect(response.body.reporting_owner).toBe("backend");
        await Sentry.flush(2000);
        expect(events).toHaveLength(source === "user" ? 0 : 1);
        if (source !== "user") expect(events[0].tags).toMatchObject({ http_status: 502, dependency_status: 401 });
        expect(JSON.stringify(events)).not.toContain("PRIVATE_");
    });
    it.each(["user", "org", undefined] as const)("only silences a proven personal custom endpoint (%s)", async source => {
        getUserApiKeys.mockResolvedValue({
            custom: "PRIVATE_KEY", keySources: { custom: source },
            providerSettings: { custom: { baseUrl: "https://private-endpoint.example/v1" } },
        });
        guardedFetch.mockRejectedValueOnce(new TypeError("PRIVATE_FAILURE", {
            cause: Object.assign(new Error("PRIVATE_HOST"), { code: "ECONNREFUSED" }),
        }));
        expect((await request(app).get("/api/models/custom")).status).toBe(502);
        await Sentry.flush(2000);
        expect(events).toHaveLength(source === "user" ? 0 : 1);
        if (source !== "user") {
            expect(events[0].tags).toMatchObject({ failure_code: "ECONNREFUSED", http_status: 502 });
            expect(events[0].exception?.values?.some(value => value.type === "TypeError" && value.stacktrace?.frames?.length)).toBe(true);
        }
        expect(JSON.stringify(events)).not.toMatch(/PRIVATE_|private-endpoint/);
    });
});
