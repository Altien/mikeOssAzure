import type {
    CatalogPricing,
    CatalogModel,
    ConfiguredCatalogModel,
    CatalogFailure,
    CatalogResult,
} from "./models.types";
export type {
    CatalogPricing,
    CatalogModel,
    ConfiguredCatalogModel,
    CatalogFailure,
    CatalogResult,
} from "./models.types";
// Business logic + data-access for the models module.
//
// Service layer behind models.routes.ts. Each function takes an explicit
// Supabase client (`db`) plus request-derived primitives, talks to the
// provider catalog APIs, and RETURNS a typed result. It never touches
// req/res — the route maps the result onto status codes and JSON.
//
// The failure union is provider-catalog specific rather than the shared
// `ServiceResult`: a missing key answers 422 (the frontend keys off that to
// prompt for credentials) and an upstream catalog failure answers 502, and
// neither status exists in the shared vocabulary.

import type { Db } from "../../lib/supabase";
import { filterTenantModels } from "../../lib/tenantSettings";
import { catalogAppModelId, isSupportedOpenCodeGoModel } from "../../lib/llm/models";
import { configuredEndpointSummaries } from "../../lib/llm/registry";
import { managedProviderCatalog, managedProviderForModel } from "../../lib/llm/managedProviders";
import { currentTenant, installTenantId, runWithTenant } from "../../lib/tenantContext";
import { createPlatformSupabase } from "../../lib/supabase";
import { fixedModelsFor, KEYED_CATALOG_PROVIDERS, readCachedKeyedModels, readSharedCatalogueKeys } from "./models.compatible";
import { getEffectiveApiKeys, getOrganisationApiKeys, readMemberModelCredential } from "../../lib/providerCredentials/index";
import { allowedMemberCatalogIds, type MemberKeyProvider } from "../../lib/llm/memberKeys";
import { normalizeRouterModels } from "../../lib/routerModelValidation";
import { failure, ok, type ServiceResult } from "../../lib/serviceResult";

// Upstream divergence (sync-log: 972cf22): no local Ollama runtime;
// authenticated organization router catalogs remain fully supported.
function catalogPrice(value: unknown): string | undefined {
    if (typeof value !== "string" && typeof value !== "number") {
        return undefined;
    }
    const normalized = String(value).trim();
    const amount = Number(normalized);
    return normalized && Number.isFinite(amount) && amount >= 0
        ? normalized
        : undefined;
}

function catalogPricing(
    input: unknown,
    output: unknown,
    options?: { variesByProvider?: boolean; tiered?: boolean },
): CatalogPricing | undefined {
    const normalizedInput = catalogPrice(input);
    const normalizedOutput = catalogPrice(output);
    if (!normalizedInput && !normalizedOutput) return undefined;
    return {
        ...(normalizedInput ? { input: normalizedInput } : {}),
        ...(normalizedOutput ? { output: normalizedOutput } : {}),
        ...(options?.variesByProvider ? { variesByProvider: true as const } : {}),
        ...(options?.tiered ? { tiered: true as const } : {}),
    };
}

function missingApiKey(detail: string): CatalogFailure {
    return { ok: false, kind: "missing_api_key", code: "missing_api_key", detail };
}

async function upstreamFailure(
    provider: string,
    response: Response,
): Promise<CatalogFailure> {
    const detail = await response.text().catch(() => "");
    return {
        ok: false,
        kind: "upstream",
        error: new Error(
            `${provider} model catalog request failed (${response.status})${detail ? `: ${detail}` : ""}`,
        ),
    };
}

/**
 * Secret-free configured endpoint catalog, filtered to available models.
 * Credentials are deployment-owned; the user id and db are retained for the
 * module service interface but never used to read a personal key row.
 */
export async function listConfiguredModels(
    db: Db,
    _userId: string,
): Promise<ConfiguredCatalogModel[]> {
    const apiKeys = await getOrganisationApiKeys();
    const configured = (await configuredEndpointSummaries(apiKeys)).flatMap((model) =>
        model.available
            ? [
                  {
                      id: model.id,
                      label: model.label,
                      group: "Configured",
                      location: model.location,
                      source: "Configured" as const,
                  },
              ]
            : [],
    );
    // This is the list every picker already reads with no per-user setup, so
    // administrator-entered providers join it rather than the router lists.
    const managed = await filterTenantModels(await managedProviderCatalog(), (model) => model.id);
    const free = managed.length > 0 ? await freeManagedModels(db) : new Set<string>();
    return [
        ...configured,
        ...managed.map((model) => ({
            ...model,
            location: "cloud" as const,
            source: "Configured" as const,
            ...(free.has(model.id) ? { free: true as const } : {}),
        })),
    ];
}

/**
 * Model ids priced at zero on the current tenant's price version, read
 * through the tenant-scoped tenant_free_models() definer function. No tenant
 * or no price version yields none; a failed lookup is logged and yields none
 * so the picker still lists every model.
 */
async function freeManagedModels(db: Db): Promise<Set<string>> {
    if (!currentTenant()) return new Set();
    try {
        const { data, error } = await db.rpc("tenant_free_models");
        if (error) throw error;
        const rows = (data ?? []) as Array<{ provider?: unknown; model?: unknown }>;
        return new Set(
            rows.flatMap((row) =>
                typeof row.model === "string" &&
                managedProviderForModel(row.model) === row.provider
                    ? [row.model]
                    : [],
            ),
        );
    } catch (error) {
        console.warn("[models] free model lookup failed", error);
        return new Set();
    }
}

/**
 * OpenRouter's authenticated catalog, limited to text models that support
 * tool calling because Mike supplies tools on interactive chat requests.
 */
export async function listOpenRouterModels(
    db: Db,
    userId: string,
    orgId?: string | null,
    sharedKeys?: Awaited<ReturnType<typeof getOrganisationApiKeys>>,
): Promise<CatalogResult> {
    try {
        const apiKeys = sharedKeys ?? await getEffectiveApiKeys(userId, orgId, db);
        const key = apiKeys.openrouter?.trim();
        if (!key) {
            return missingApiKey(
                "An OpenRouter API key is required to list models.",
            );
        }

        // Honor the same base-URL override as the chat adapter so a proxy or
        // test double sees the catalog request too (read per request, like
        // the Vercel catalog below, so tests and re-configuration work).
        const baseUrl = (
            (apiKeys.keySources?.openrouter !== "user" && process.env.OPENROUTER_BASE_URL?.trim()) ||
            "https://openrouter.ai/api/v1"
        ).replace(/\/+$/, "");
        const response = await fetch(
            `${baseUrl}/models?output_modalities=text&supported_parameters=tools&sort=most-popular&limit=1000`,
            {
                headers: { Authorization: `Bearer ${key}` },
                redirect: "error",
                signal: AbortSignal.timeout(15_000),
            },
        );
        if (!response.ok) return await upstreamFailure("OpenRouter", response);

        const payload = (await response.json()) as {
            data?: Array<{
                id?: unknown;
                name?: unknown;
                pricing?: {
                    prompt?: unknown;
                    completion?: unknown;
                };
            }>;
        };
        const models = (payload.data ?? []).flatMap((model) => {
            if (typeof model.id !== "string" || !model.id.trim() || model.id.includes(key)) return [];
            const pricing = catalogPricing(
                model.pricing?.prompt,
                model.pricing?.completion,
            );
            return [
                {
                    id: model.id.trim(),
                    label:
                        typeof model.name === "string" && model.name.trim() && !model.name.includes(key)
                            ? model.name.trim()
                            : model.id.trim(),
                    ...(pricing ? { pricing } : {}),
                },
            ];
        });
        return { ok: true, models: await filterTenantModels(models, (model) => `openrouter/${model.id}`) };
    } catch (error) {
        return { ok: false, kind: "error", error };
    }
}

/**
 * Vercel AI Gateway's public catalog, limited to text models that support tool
 * calling because Mike supplies tools on interactive chat requests. A key must
 * still be configured before the catalog is exposed in the user's settings.
 */
export async function listVercelModels(
    db: Db,
    userId: string,
    orgId?: string | null,
    sharedKeys?: Awaited<ReturnType<typeof getOrganisationApiKeys>>,
): Promise<CatalogResult> {
    try {
        const apiKeys = sharedKeys ?? await getEffectiveApiKeys(userId, orgId, db);
        const key = apiKeys.vercel?.trim();
        if (!key) {
            return missingApiKey(
                "A Vercel AI Gateway API key is required to list models.",
            );
        }

        const baseUrl = (
            (apiKeys.keySources?.vercel !== "user" && process.env.VERCEL_AI_GATEWAY_BASE_URL?.trim()) ||
            "https://ai-gateway.vercel.sh/v1"
        ).replace(/\/+$/, "");
        const response = await fetch(`${baseUrl}/models`, {
            ...(apiKeys.keySources?.vercel === "user" ? { headers: { Authorization: `Bearer ${key}` } } : {}),
            redirect: "error",
            signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) {
            return await upstreamFailure("Vercel AI Gateway", response);
        }

        const payload = (await response.json()) as {
            data?: Array<{
                id?: unknown;
                name?: unknown;
                type?: unknown;
                tags?: unknown;
                modalities?: { output?: unknown };
                supported_parameters?: unknown;
                pricing?: {
                    input?: unknown;
                    output?: unknown;
                    input_tiers?: unknown;
                    output_tiers?: unknown;
                    varies_by_provider?: unknown;
                };
            }>;
        };
        const models = (payload.data ?? []).flatMap((model) => {
            const outputs = Array.isArray(model.modalities?.output)
                ? model.modalities.output
                : [];
            const tags = Array.isArray(model.tags) ? model.tags : [];
            const parameters = Array.isArray(model.supported_parameters)
                ? model.supported_parameters
                : [];
            const supportsText =
                model.type === "language" || outputs.includes("text");
            const supportsTools =
                tags.includes("tool-use") || parameters.includes("tools");
            if (
                !supportsText ||
                !supportsTools ||
                typeof model.id !== "string" ||
                !model.id.trim() || model.id.includes(key)
            ) {
                return [];
            }
            const pricing = catalogPricing(
                model.pricing?.input,
                model.pricing?.output,
                {
                    variesByProvider:
                        model.pricing?.varies_by_provider === true,
                    tiered:
                        (Array.isArray(model.pricing?.input_tiers) &&
                            model.pricing.input_tiers.length > 0) ||
                        (Array.isArray(model.pricing?.output_tiers) &&
                            model.pricing.output_tiers.length > 0),
                },
            );
            return [
                {
                    id: model.id.trim(),
                    label:
                        typeof model.name === "string" && model.name.trim() && !model.name.includes(key)
                            ? model.name.trim()
                            : model.id.trim(),
                    ...(pricing ? { pricing } : {}),
                },
            ];
        });
        return { ok: true, models: await filterTenantModels(models, (model) => `vercel/${model.id}`) };
    } catch (error) {
        return { ok: false, kind: "error", error };
    }
}

/**
 * OpenCode Go's catalog spans Chat Completions, Anthropic Messages, and
 * Responses models, but unlike OpenRouter and Vercel it publishes no protocol
 * metadata to filter on. Fail closed against the compatibility lists in
 * lib/llm/models instead of offering Responses models Mike cannot yet use.
 */
export async function listOpenCodeGoModels(
    db: Db,
    userId: string,
    orgId?: string | null,
    sharedKeys?: Awaited<ReturnType<typeof getOrganisationApiKeys>>,
): Promise<CatalogResult> {
    try {
        const apiKeys = sharedKeys ?? await getEffectiveApiKeys(userId, orgId, db);
        const key = apiKeys["opencode-go"]?.trim();
        if (!key) {
            return missingApiKey(
                "An OpenCode Go API key is required to list models.",
            );
        }

        // Read per request, like the catalogs above, so a proxy override or a
        // test double is picked up without a restart.
        const baseUrl = (
            (apiKeys.keySources?.["opencode-go"] !== "user" && process.env.OPENCODE_GO_BASE_URL?.trim()) ||
            "https://opencode.ai/zen/go/v1"
        ).replace(/\/+$/, "");
        const response = await fetch(`${baseUrl}/models`, {
            headers: { Authorization: `Bearer ${key}` },
            redirect: "error",
            signal: AbortSignal.timeout(15_000),
        });
        if (!response.ok) return await upstreamFailure("OpenCode Go", response);

        const payload = (await response.json()) as {
            data?: Array<{ id?: unknown; name?: unknown }>;
        };
        const byId = new Map<string, CatalogModel>();
        for (const model of payload.data ?? []) {
            if (typeof model?.id !== "string" || !model.id.trim() || model.id.includes(key)) continue;
            const id = model.id.trim();
            if (!isSupportedOpenCodeGoModel(id)) continue;
            // The id is stored verbatim in user_router_models and prefixed
            // with the router slug to build the app-level model id, so an id
            // containing whitespace could never round-trip.
            if (/\s/.test(id) || id.length > 200) continue;
            const name =
                typeof model.name === "string" && !model.name.includes(key) ? model.name.trim() : "";
            byId.set(id, { id, label: name || id });
        }
        const models = [...byId.values()].sort((left, right) =>
            left.label.localeCompare(right.label),
        );
        return { ok: true, models: await filterTenantModels(models, (model) => `opencode-go/${model.id}`) };
    } catch (error) {
        return { ok: false, kind: "error", error };
    }
}

export { listBedrockModels } from "./models.bedrock";
export { hostedCompatibleCatalog, keyedCatalog, KEYED_CATALOG_PROVIDERS, listCustomEndpointModels, listXaiModels } from "./models.compatible";

async function readMemberCatalogue(
    db: Db, userId: string, provider: MemberKeyProvider, refresh: boolean,
): Promise<ServiceResult<{ models: CatalogModel[]; version: string }>> {
    const credential = await readMemberModelCredential(userId, provider, db);
    if (!credential) return failure("forbidden", "Your organisation must allow personal keys for this provider and you must save a key before choosing models.");
    const { key, version, settings } = credential;
    const keys = { [provider]: key, keySources: { [provider]: "user" as const } };
    const routerLoaders = {
        openrouter: listOpenRouterModels,
        vercel: listVercelModels,
        "opencode-go": listOpenCodeGoModels,
    };
    const models = await (provider === "openrouter" || provider === "vercel" || provider === "opencode-go"
        ? routerLoaders[provider](db, userId, null, keys).then((result) => result.ok ? result.models : null)
        : readCachedKeyedModels(provider, key, refresh).catch(() => null));
    if (!models) return failure("unavailable", "Your model list could not be loaded. Check your key and try again.");
    const eligible = allowedMemberCatalogIds(provider, models, ({ id }) => id, settings);
    return ok({ models: await filterTenantModels(eligible, ({ id }) => catalogAppModelId(provider, id)), version });
}

export async function listMemberProviderModels(
    db: Db, userId: string, provider: MemberKeyProvider, refresh: boolean,
): Promise<ServiceResult<{ models: CatalogModel[] }>> {
    const result = await readMemberCatalogue(db, userId, provider, refresh);
    return result.ok ? ok({ models: result.data.models }) : result;
}

export async function saveMemberProviderModels(
    db: Db, userId: string, provider: MemberKeyProvider, input: unknown,
): Promise<ServiceResult<{ models: string[] }>> {
    const models = normalizeRouterModels(input, provider);
    if (!Array.isArray(input) || input.length !== models.length) {
        return failure("validation", "Choose up to 50 distinct models from your key’s model list.");
    }
    const access = models.length
        ? await readMemberCatalogue(db, userId, provider, false)
        : await readMemberModelCredential(userId, provider, db).then((credential) =>
            credential ? ok({ models: [], version: credential.version }) : failure("forbidden", "Save an allowed personal key before choosing models."));
    if (!access.ok) return access;
    const available = new Set(access.data.models.map(({ id }) => id));
    if (models.some((id) => !available.has(id))) {
        return failure("validation", "Choose models from the list available to your key.");
    }
    const { data, error } = await db.rpc("replace_member_router_models", {
        p_user_id: userId, p_router: provider, p_model_ids: models, p_key_iv: access.data.version,
    });
    if (error) throw error;
    if (!data) return failure("conflict", "The key or your organisation’s policy changed. Reload your settings and try again.");
    return ok({ models });
}

export async function requestModelRefresh(tenantId?: string): Promise<void> {
    const scope = tenantId ?? await installTenantId();
    if (!scope) return;
    const { error } = await createPlatformSupabase().rpc("cp_request_model_refresh", { p_tenant_id: scope });
    if (error) throw error;
}

/** Only the shared key's catalogue is published to the control plane. */
export async function refreshTenantModels(db: Db, tenantId: string): Promise<void> {
    const { data: attemptedAt, error } = await db.rpc("claim_tenant_model_refresh", { p_tenant_id: tenantId });
    if (error) throw error;
    if (typeof attemptedAt !== "string") return;
    let models: { provider: string; model_id: string; label: string }[] | null = null;
    try {
        models = await runWithTenant({ tenantId }, async () => {
            const keys = await readSharedCatalogueKeys(true);
            const toRows = (provider: string, catalogue: CatalogModel[]) =>
                catalogue.filter(({ id }) => /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,216}$/.test(id))
                    .map(({ id, label }) => ({ provider, model_id: catalogAppModelId(provider, id), label }));
            const keyed = KEYED_CATALOG_PROVIDERS.map(async (provider) => {
                const key = keys[provider]?.trim();
                const catalogue = key
                    ? await readCachedKeyedModels(provider, key, true).catch(() => fixedModelsFor(provider))
                    : fixedModelsFor(provider);
                return toRows(provider, catalogue);
            });
            const routers = ([
                ["openrouter", listOpenRouterModels], ["vercel", listVercelModels], ["opencode-go", listOpenCodeGoModels],
            ] as const).map(async ([provider, read]) => {
                const result = await read(db, "", null, keys);
                return result.ok ? toRows(provider, result.models) : [];
            });
            const groups = await Promise.all([...keyed, ...routers]);
            return groups.flat();
        });
    } finally {
        const { error: finishError } = await db.rpc("finish_tenant_model_refresh", {
            p_tenant_id: tenantId, p_attempted_at: attemptedAt, p_models: models,
        });
        if (finishError) throw finishError;
    }
}
