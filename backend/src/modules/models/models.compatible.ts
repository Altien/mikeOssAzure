// Catalogs read from an OpenAI-style `GET /models` listing: xAI, and a user's
// own OpenAI-compatible endpoint. No keys leave the backend.

import { createHash } from "node:crypto";
import type { Db } from "../../lib/supabase";
import {
    CUSTOM_ENDPOINT_URL_LABEL,
    customEndpointCredentials,
} from "../../lib/llm/cloudProviders";
import { isBlockedDestinationError } from "../../lib/blockedDestination";
import { NETWORK_FAILURE_CODES } from "../../lib/llm/providerErrors";
import { guardedFetch } from "../../lib/mcp/client";
import { getEffectiveApiKeys, getOrganisationApiKeys } from "../../lib/providerCredentials/index";
import { currentTenant } from "../../lib/tenantContext";
import { flushConfigCache } from "../../lib/config";
import { getTenancyMode } from "../../lib/tenancyMode";
import { flushTenantSettingsCache, getTenantSettings } from "../../lib/tenantSettings";
import {
    ACCOUNT_MODEL_LABELS, builtInModelIds, DIRECT_CATALOG_PROVIDERS,
    isSafeAccountModelId, providerForModel, type DirectCatalogProvider,
} from "../../lib/llm/models";
import type { CatalogModel, CatalogResult } from "./models.types";
import {
    HOSTED_COMPATIBLE_PROVIDERS,
    type HostedCompatibleProvider,
} from "../../lib/llm/hostedCompatible";

const XAI_BASE_URL = "https://api.x.ai/v1";
// xAI lists its image, video and voice models next to the chat models.
const XAI_NON_CHAT_MODEL_RE = /imag|video|voice|tts|speech/i;
type KeyedCatalogProvider = DirectCatalogProvider | HostedCompatibleProvider | "xai";
export const KEYED_CATALOG_PROVIDERS = [...DIRECT_CATALOG_PROVIDERS, "xai", "zai", "deepseek", "cohere"] as const;
const CATALOG_CACHE_MS = 24 * 60 * 60 * 1000;
const catalogs = new Map<string, { expiresAt: number; models: Promise<CatalogModel[]> }>();

const CATALOGUE_SECRETS = [
    "anthropic-api-key", "openai-api-key", "gemini-api-key", "mistral-api-key", "moonshot-api-key",
    "xai-api-key", "zai-api-key", "deepseek-search-api-key", "cohere-api-key",
    "openrouter-api-key", "opencode-api-key", "ai-gateway-api-key", "vercel-ai-gateway-api-key",
];

export async function readSharedCatalogueKeys(refresh: boolean) {
    if (refresh) {
        const tenantId = currentTenant()?.tenantId;
        if (tenantId) flushTenantSettingsCache(tenantId);
        const settings = await getTenantSettings();
        const refs = Object.values(settings?.secret_refs ?? {});
        if (await getTenancyMode() === "single") refs.push(...CATALOGUE_SECRETS);
        flushConfigCache(refs);
    }
    return getOrganisationApiKeys();
}

const FIXED_CATALOGS = {
    zai: ["glm-5"],
    cohere: ["command-a-03-2025"],
} as const;

export function fixedModelsFor(provider: KeyedCatalogProvider): CatalogModel[] {
    const ids = provider === "zai" || provider === "cohere"
        ? FIXED_CATALOGS[provider]
        : builtInModelIds().filter((id) => providerForModel(id) === provider);
    return ids.map((id) => ({ id, label: id }));
}

/** The endpoint answered the list request with a non-2xx status. */
class ModelListRefusedError extends Error {
    constructor(readonly status: number) {
        super(`Model list request failed (${status})`);
    }
}

/**
 * Why a catalog request failed, for the server log. The loaders throw plain
 * Errors that carry only a status code or a fixed phrase, never a response
 * body; anything else (a network or DNS failure) is reduced to its error
 * name so a user-supplied URL or key cannot end up in the message.
 */
export function catalogFailureReason(error: unknown): string {
    if (
        error instanceof ModelListRefusedError ||
        (error instanceof Error && error.constructor === Error)
    ) {
        return error.message;
    }
    return error instanceof Error ? error.name : "unknown error";
}

/**
 * An endpoint failure whose ownership the caller must check: it refused the request,
 * did not resolve, could not be reached or answered too slowly, or the
 * egress guard refused its address. A 2xx answer we could not read, or any
 * other error, may be our own bug and stays reported.
 */
function isEndpointFault(error: unknown): boolean {
    if (error instanceof ModelListRefusedError) return true;
    if (isBlockedDestinationError(error)) return true;
    let current: unknown = error;
    for (let depth = 0; depth < 10 && current && typeof current === "object"; depth++) {
        const { name, code, cause } = current as { name?: unknown; code?: unknown; cause?: unknown };
        // AbortSignal.timeout rejects with a DOMException named TimeoutError.
        if (name === "TimeoutError") return true;
        if (typeof code === "string" && NETWORK_FAILURE_CODES.has(code)) return true;
        current = cause;
    }
    return false;
}

/**
 * The usable ids in a `{ data: [{ id }] }` payload. An id is stored verbatim
 * in user_router_models and prefixed with the provider slug to build the
 * app-level model id, so one with whitespace could never round-trip.
 */
function listedModels(payload: unknown): CatalogModel[] {
    const data =
        payload && typeof payload === "object"
            ? (payload as { data?: unknown }).data
            : undefined;
    if (!Array.isArray(data)) throw new Error("Invalid model list");
    const ids = new Set<string>();
    for (const model of data) {
        const id =
            model && typeof model === "object"
                ? (model as { id?: unknown }).id
                : undefined;
        if (typeof id !== "string") continue;
        const trimmed = id.trim();
        if (!trimmed || trimmed.length > 200 || /\s/.test(trimmed)) continue;
        ids.add(trimmed);
    }
    return [...ids]
        .sort((left, right) => left.localeCompare(right))
        .map((id) => ({ id, label: id }));
}

async function readModels(
    doFetch: typeof fetch,
    baseUrl: string,
    apiKey: string,
    headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` },
): Promise<CatalogModel[]> {
    const response = await doFetch(`${baseUrl}/models`, {
        headers,
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
    });
    // Do not retain response bodies: an arbitrary endpoint's error page is
    // not something to log or forward.
    if (!response.ok) {
        throw new ModelListRefusedError(response.status);
    }
    return listedModels(await response.json());
}

async function readGeminiModels(key: string): Promise<CatalogModel[]> {
    const models: unknown[] = [];
    const tokens = new Set<string>();
    const signal = AbortSignal.timeout(15_000);
    let pageToken: string | undefined;
    do {
        const url = new URL("https://generativelanguage.googleapis.com/v1beta/models");
        url.searchParams.set("pageSize", "1000");
        if (pageToken) url.searchParams.set("pageToken", pageToken);
        const response = await fetch(url, { headers: { "x-goog-api-key": key }, redirect: "error", signal });
        if (!response.ok) throw new ModelListRefusedError(response.status);
        const page = (await response.json()) as {
            models?: { name?: string; displayName?: string; supportedGenerationMethods?: string[] }[];
            nextPageToken?: string;
        };
        if (!Array.isArray(page?.models)) throw new Error("Invalid model list");
        models.push(...page.models.flatMap((model) =>
            typeof model?.name === "string" && model.name.startsWith("models/") &&
            Array.isArray(model.supportedGenerationMethods) && model.supportedGenerationMethods.includes("generateContent")
                ? [{ id: model.name.slice("models/".length) }] : []));
        pageToken = page.nextPageToken;
        if (pageToken && tokens.has(pageToken)) throw new Error("Invalid model list pagination");
        if (pageToken) tokens.add(pageToken);
    } while (pageToken);
    return listedModels({ data: models });
}

const DIRECT_CATALOG_LOADERS: Record<DirectCatalogProvider, (key: string) => Promise<CatalogModel[]>> = {
    claude: (key) => readModels(fetch, "https://api.anthropic.com/v1", key, {
        "x-api-key": key, "anthropic-version": "2023-06-01",
    }),
    openai: (key) => readModels(fetch, "https://api.openai.com/v1", key),
    gemini: readGeminiModels,
    mistral: (key) => readModels(fetch, "https://api.mistral.ai/v1", key),
    kimi: (key) => readModels(fetch, "https://api.moonshot.ai/v1", key),
};

async function readKeyedModels(provider: KeyedCatalogProvider, key: string): Promise<CatalogModel[]> {
    let models: CatalogModel[];
    if (provider === "xai") {
        models = (await readModels(fetch, XAI_BASE_URL, key)).filter((model) => !XAI_NON_CHAT_MODEL_RE.test(model.id));
    } else if (provider in DIRECT_CATALOG_LOADERS) {
        models = await DIRECT_CATALOG_LOADERS[provider as DirectCatalogProvider](key);
    } else {
        const { baseUrl, listUrl } = HOSTED_COMPATIBLE_PROVIDERS[provider as HostedCompatibleProvider];
        models = await (listUrl ? readCohereModels(listUrl, key) : readModels(fetch, baseUrl, key));
    }
    return models.filter(({ id }) => isSafeAccountModelId(provider, id) && !id.includes(key));
}

export function readCachedKeyedModels(provider: KeyedCatalogProvider, key: string, refresh: boolean): Promise<CatalogModel[]> {
    const digest = createHash("sha256").update(key).digest("hex");
    const cacheKey = JSON.stringify([currentTenant()?.tenantId, provider, digest]);
    const now = Date.now();
    const cached = catalogs.get(cacheKey);
    if (!refresh && cached && cached.expiresAt > now) return cached.models;
    for (const [id, value] of catalogs) {
        if (value.expiresAt <= now) catalogs.delete(id);
    }
    if (catalogs.size >= 1000) {
        const oldest = catalogs.keys().next().value;
        if (oldest !== undefined) catalogs.delete(oldest);
    }
    const models = readKeyedModels(provider, key);
    catalogs.set(cacheKey, { expiresAt: now + CATALOG_CACHE_MS, models });
    return models;
}

/** Cohere's native list: `{ models: [{ name }] }`, reshaped for listedModels. */
async function readCohereModels(listUrl: string, apiKey: string): Promise<CatalogModel[]> {
    const response = await fetch(listUrl, {
        headers: { Authorization: `Bearer ${apiKey}` },
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new ModelListRefusedError(response.status);
    const payload = (await response.json()) as { models?: unknown };
    if (!Array.isArray(payload?.models)) throw new Error("Invalid model list");
    return listedModels({
        data: payload.models.map((model) => ({
            id: model && typeof model === "object" ? (model as { name?: unknown }).name : undefined,
        })),
    });
}

/** A hosted provider's catalog, read with the key the caller's work runs on. */
async function listKeyedCatalog(
    provider: KeyedCatalogProvider,
    db: Db,
    userId: string,
    orgId?: string | null,
    refresh = false,
): Promise<CatalogResult> {
    const label = ACCOUNT_MODEL_LABELS[provider];
    const fallback = fixedModelsFor(provider);
    // Reading the user's keys is Mike's own work: a failure there is an
    // internal error to log, not a provider outage.
    let key: string | undefined;
    let userOwned = false;
    try {
        const keys = orgId ? await readSharedCatalogueKeys(refresh) : await getEffectiveApiKeys(userId, orgId, db);
        key = keys[provider]?.trim();
        userOwned = keys.keySources?.[provider] === "user";
    } catch (error) {
        return { ok: false, kind: "error", error };
    }
    if (!key) {
        if (fallback.length) return { ok: true, models: fallback };
        return {
            ok: false,
            kind: "missing_api_key",
            code: "missing_api_key",
            detail: `A ${label} API key is required to list models.`,
        };
    }
    try {
        const models = provider === "xai"
            ? await readKeyedModels(provider, key)
            : await readCachedKeyedModels(provider, key, refresh);
        return { ok: true, models };
    } catch (error) {
        if (fallback.length) return { ok: true, models: fallback };
        return {
            ok: false,
            kind: "upstream",
            error: new Error(
                `${label} model catalog could not be loaded: ${catalogFailureReason(error)}`,
                { cause: error },
            ),
            // Shared and unknown ownership remain actionable to the operator.
            report: !(userOwned && isEndpointFault(error)),
        };
    }
}

export function listXaiModels(db: Db, userId: string, orgId?: string | null, refresh = false): Promise<CatalogResult> {
    return listKeyedCatalog("xai", db, userId, orgId, refresh);
}

/** Z.ai, DeepSeek or Cohere (llm/hostedCompatible.ts). */
export function hostedCompatibleCatalog(provider: HostedCompatibleProvider) {
    return keyedCatalog(provider);
}

export function keyedCatalog(provider: KeyedCatalogProvider) {
    return async (db: Db, userId: string, orgId?: string | null, refresh = false): Promise<CatalogResult> => {
        const tenantId = currentTenant()?.tenantId;
        if (tenantId && orgId && !refresh) {
            const { data, error } = await db.from("tenant_model_catalog").select("model_id, label")
                .eq("tenant_id", tenantId).eq("provider", provider).order("model_id");
            if (error) return { ok: false, kind: "error", error };
            if (data?.length) {
                const prefix = `${provider}/`;
                return { ok: true, models: data.map(({ model_id, label }) => ({
                    id: model_id.startsWith(prefix) ? model_id.slice(prefix.length) : model_id,
                    label,
                })) };
            }
            return { ok: true, models: fixedModelsFor(provider) };
        }
        return listKeyedCatalog(provider, db, userId, orgId, refresh);
    };
}

/**
 * Models a user's own endpoint reports. The request goes through the guarded
 * fetch, like every other request to a user-supplied URL.
 */
export async function listCustomEndpointModels(
    db: Db,
    userId: string,
    orgId?: string | null,
): Promise<CatalogResult> {
    let credentials: Awaited<ReturnType<typeof customEndpointCredentials>>;
    let userOwned = false;
    try {
        const keys = await getEffectiveApiKeys(userId, orgId, db);
        credentials = await customEndpointCredentials(keys);
        userOwned = keys.keySources?.custom === "user";
    } catch (error) {
        return { ok: false, kind: "error", error };
    }
    if (!credentials) {
        return {
            ok: false,
            kind: "missing_api_key",
            code: "missing_api_key",
            detail: "An API key and base URL are required to list models.",
        };
    }
    try {
        return {
            ok: true,
            models: await readModels(
                (input, init) =>
                    guardedFetch(input, init, {
                        label: CUSTOM_ENDPOINT_URL_LABEL,
                    }),
                credentials.baseUrl,
                credentials.apiKey,
            ),
        };
    } catch (error) {
        return {
            ok: false,
            kind: "upstream",
            error: new Error(
                `The OpenAI-compatible endpoint's model list could not be loaded: ${catalogFailureReason(error)}`,
                { cause: error },
            ),
            // Shared and unknown ownership remain actionable to the operator.
            report: !(userOwned && isEndpointFault(error)),
        };
    }
}
