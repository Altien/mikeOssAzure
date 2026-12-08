import { createServerSupabase } from "./supabase";
import { UserFacingError } from "./safeError";
import { ProviderConfigurationError } from "./llm/providerErrors";
import type { Db } from "./supabase";
import { ACCOUNT_MODEL_LABELS, builtInModelIds, providerForModel, resolveModel, type DirectCatalogProvider } from "./llm/models";
import { getConfiguredModel } from "./llm/registry";
import { log, tpl } from "./log";
import { getTenantSettings, type TenantSettings } from "./tenantSettings";
import { currentTenant } from "./tenantContext";
import { allowedMemberCatalogIds, isMemberKeyProvider, MEMBER_KEY_PROVIDERS, memberKeyPolicy } from "./llm/memberKeys";
import { isProviderOffered, notOfferedOnDesktopMessage } from "./desktop";

export type RouterSlug =
    | DirectCatalogProvider
    | "openrouter"
    | "vercel"
    | "opencode-go"
    | "bedrock"
    | "azure"
    | "azure-foundry"
    | "vertex"
    | "xai"
    | "zai"
    | "deepseek"
    | "cohere"
    | "custom";

/**
 * Every router, in the order the settings UI lists them. A router's slug is
 * also its model-id prefix and its API-key provider name — keeping those one
 * string is what lets the selection, gating and key lookups stay generic.
 */
export const ROUTER_SLUGS: readonly RouterSlug[] = [
    "claude",
    "openai",
    "gemini",
    "mistral",
    "kimi",
    "openrouter",
    "vercel",
    "opencode-go",
    "bedrock",
    "azure",
    "azure-foundry",
    "vertex",
    "xai",
    "zai",
    "deepseek",
    "cohere",
    "custom",
];

/** One saved model selection per router. */
export type RouterModelSelections = Record<RouterSlug, string[]>;

const directBuiltInRouters = new Map(builtInModelIds().map((id) => [id, providerForModel(id) as DirectCatalogProvider]));

/** The router a namespaced app-level model id routes through, if any. */
export function routerForModelId(model: string): RouterSlug | null {
    // Deployment-declared models win over the prefix rules, exactly as in
    // providerForModel: an operator's MIKE_MODEL_CONFIG_JSON model named
    // "azure/gpt-internal" is an openai-compatible endpoint, not an Azure
    // OpenAI deployment, and is not gated by the user's router selection.
    if (getConfiguredModel(model)) return null;
    // "azure-foundry/" does not start with "azure/", so no slug shadows
    // another; the trailing slash is what keeps that true.
    return ROUTER_SLUGS.find((slug) => model.startsWith(`${slug}/`)) ?? directBuiltInRouters.get(model) ?? null;
}

export function routerCatalogId(router: RouterSlug, model: string): string {
    return model.startsWith(`${router}/`) ? model.slice(router.length + 1) : model;
}

/**
 * True when a router-prefixed model id is in the user's saved selection for
 * that router (selections store the raw catalog id, without the slug prefix).
 * Non-router models are always allowed here — their gating happens elsewhere.
 */
export function isRouterModelSelected(
    model: string,
    selections: Partial<RouterModelSelections>,
): boolean {
    const router = routerForModelId(model);
    if (!router) return true;
    return selections[router]?.includes(routerCatalogId(router, model)) ?? false;
}

/** Router labels as the settings UI names them, for user-facing messages. */
const ROUTER_LABELS: Record<RouterSlug, string> = {
    openrouter: "OpenRouter",
    vercel: "Vercel AI Gateway",
    "opencode-go": "OpenCode Go",
    ...ACCOUNT_MODEL_LABELS,
};

/**
 * Request-time model resolution for chat-style requests. Router-prefixed ids
 * are accepted by SHAPE in resolveModel, so on their own they would let any
 * authenticated user hand-craft a request that runs an arbitrary, arbitrarily
 * expensive gateway model on the operator's env key. This choke point
 * additionally requires a router model to be in the saved selection that
 * governs the key it would run on. In an organisation workspace this can
 * be the shared selection or the member's approved, credential-bound list.
 *
 * `onOutsideSelection` picks what "not in the selection" means to the caller:
 * - "throw" (the request path): the user named this model in THIS request, so
 *   quietly answering with a different one is a lie about which model wrote
 *   the response. Fail loudly with an actionable message instead.
 * - "fallback" (the default, for stored preferences): a preference the user
 *   set long ago must not brick every request; degrade to the caller's
 *   default exactly like an invalid model id, with a warning for operators.
 */
export async function resolveRequestedModel(
    requested: string | null | undefined,
    fallback: string,
    userId: string,
    db: Db = createServerSupabase(),
    onOutsideSelection: "throw" | "fallback" = "fallback",
    orgId?: string | null,
): Promise<string> {
    const resolved = resolveModel(requested, fallback);
    const router = routerForModelId(resolved);
    if (!router) return resolved;
    if (!isProviderOffered(router)) {
        if (onOutsideSelection === "throw") {
            throw new ProviderConfigurationError(
                notOfferedOnDesktopMessage(ROUTER_LABELS[router]),
            );
        }
        return fallback;
    }
    // Internal callers without a workspace keep the built-in catalogue.
    // Tenant work and every organisation workspace use saved selections.
    if (!orgId && !currentTenant() && directBuiltInRouters.has(resolved)) return resolved;
    const fromOrganization =
        !!orgId && (await orgRouterKeyOwners(userId, orgId, db)).has(router);
    const rawId = routerCatalogId(router, resolved);
    if (fromOrganization && (await getOrgRouterModels(orgId, router, db)).includes(rawId)) {
        return resolved;
    }
    const access = await memberSelectionAccess(userId, db, [router]);
    if ((!fromOrganization || access.versions[router]) &&
        (await getUserRouterModels(userId, router, db, access)).includes(rawId)) {
        return resolved;
    }
    if (onOutsideSelection === "throw") {
        if (access.versions[router]) {
            throw new ProviderConfigurationError(
                "This model is unavailable for your key. Choose a model in Settings → Connectors or choose an available shared model.",
            );
        }
        throw new ProviderConfigurationError(
            fromOrganization
                ? `Model ${resolved} is not in your organization's saved ${ROUTER_LABELS[router]} models — an organization admin can add it in Organization Settings.`
                : `Model ${resolved} is not in your saved ${ROUTER_LABELS[router]} models — open ${ROUTER_LABELS[router]} in Settings → API Keys and add it under Model Selections.`,
        );
    }
    log.warn(tpl`[router-models] user ${userId} requested ${router} model "${resolved}" outside their saved selection; using ${fallback}`,
    );
    return fallback;
}

// Deploy-before-migrate tolerance: on a database that predates the
// user_router_models migration, reads report "no selections" instead of
// exploding every profile/chat/title/tabular request into a 500. Postgres
// raises undefined_table (42P01); PostgREST reports a relation missing from
// its schema cache as PGRST205 (the analog of the 42703 missing-column shape
// selectProfile already tolerates).
//
// BOTH arms require the message to name user_router_models. Neither code
// means "THIS table is missing" on its own — a policy, view or trigger that
// references some other dropped relation raises 42P01 from this query too,
// and answering that with an empty selection would turn a schema fault into
// a silent "you have no router models".
function isMissingRouterModelsTable(error: unknown): boolean {
    const record =
        error && typeof error === "object"
            ? (error as { code?: unknown; message?: unknown })
            : {};
    const code = typeof record.code === "string" ? record.code : "";
    const message = typeof record.message === "string" ? record.message : "";
    return (
        (code === "42P01" || code === "PGRST205") &&
        message.includes("user_router_models")
    );
}

let warnedMissingTable = false;

type MemberSelectionAccess = {
    settings: TenantSettings | null;
    versions: Partial<Record<RouterSlug, string>>;
    tenantScoped?: boolean;
};

async function memberSelectionAccess(
    userId: string, db: Db, routers: readonly RouterSlug[] = MEMBER_KEY_PROVIDERS,
): Promise<MemberSelectionAccess> {
    const settings = await getTenantSettings({ fresh: true });
    const tenantScoped = currentTenant() !== undefined;
    const providers = routers.filter((provider) => memberKeyPolicy(provider, settings) !== "off");
    if (!providers.length) return { settings, versions: {}, tenantScoped };
    const { data, error } = await db.from("user_api_keys").select("provider, iv").eq("user_id", userId).in("provider", providers);
    if (error) throw error;
    return {
        settings,
        tenantScoped,
        versions: Object.fromEntries((data ?? []).map(({ provider, iv }) => [provider, iv])),
    };
}

/** Every router's saved selection for a user, in one round of queries. */
export async function getAllUserRouterModels(
    userId: string,
    db: Db = createServerSupabase(),
    access?: MemberSelectionAccess,
): Promise<RouterModelSelections> {
    const member = access ?? await memberSelectionAccess(userId, db);
    const selections = await Promise.all(
        ROUTER_SLUGS.map((slug) => getUserRouterModels(userId, slug, db, member)),
    );
    return Object.fromEntries(
        ROUTER_SLUGS.map((slug, index) => [slug, selections[index]]),
    ) as RouterModelSelections;
}

export async function getUserRouterModels(
    userId: string,
    router: RouterSlug,
    db: Db = createServerSupabase(),
    member?: MemberSelectionAccess,
): Promise<string[]> {
    const version = member?.versions[router];
    // A profile preference cannot authorise spending a shared credential.
    if (member?.tenantScoped && isMemberKeyProvider(router) && !version) return [];
    const { data, error } = await db
        .from("user_router_models")
        .select("model_id, member_key_iv")
        .eq("user_id", userId)
        .eq("router", router)
        .order("sort_order", { ascending: true })
        .order("created_at", { ascending: true });
    if (error) {
        if (isMissingRouterModelsTable(error)) {
            if (!warnedMissingTable) {
                warnedMissingTable = true;
                console.warn(
                    "[router-models] user_router_models table is missing; " +
                        "treating router selections as empty until the " +
                        "0053_user_router_models migration is applied",
                );
            }
            return [];
        }
        throw error;
    }

    const models = (data ?? []).flatMap((row) =>
        (row.member_key_iv ?? undefined) === version && typeof row.model_id === "string" && row.model_id.trim()
            ? [row.model_id.trim()]
            : [],
    );
    return version && member && isMemberKeyProvider(router)
        ? allowedMemberCatalogIds(router, models, (id) => id, member.settings)
        : models;
}

// ---------------------------------------------------------------------------
// An organization's own lists
//
// A router's list belongs to whoever's key it runs on. Where an organization
// holds a key for the router (a row in org_api_keys, switched on or off), its
// admins decide which models that key may run, for every member. Where it
// holds none, the member's own list applies, to their own key or the
// deployment's, exactly as it does for personal work.
// ---------------------------------------------------------------------------

// Deploy-before-migrate tolerance for 20261012_02 / 20261012_03: until they
// land, an organization holds no keys and no lists, and every member runs on
// their own. Same two shapes as above (direct connection, PostgREST cache),
// each required to name one of the organization tables.
function isMissingOrgRouterSchema(error: unknown): boolean {
    const record =
        error && typeof error === "object"
            ? (error as { code?: unknown; message?: unknown })
            : {};
    const code = typeof record.code === "string" ? record.code : "";
    const message = typeof record.message === "string" ? record.message : "";
    return (
        (code === "42P01" || code === "PGRST205") &&
        (message.includes("org_router_models") ||
            message.includes("org_api_keys"))
    );
}

/**
 * The routers whose key `orgId` holds, as far as `userId` is concerned:
 * empty when they are not a member, so an id alone never puts somebody
 * under an organization's list.
 */
// Upstream divergence (sync-log: 7a45bd0e): central Key Vault keys serve
// organization work too, so organization lists govern every router here.
// A saved model list never grants membership or credential availability.
async function orgRouterKeyOwners(userId: string, orgId: string, db: Db): Promise<Set<RouterSlug>> {
    const { data, error } = await db.from("org_members").select("org_id, organizations!inner(id)").is("organizations.deleted_at", null)
        .eq("org_id", orgId).eq("user_id", userId).maybeSingle();
    if (error) throw error;
    if (!data) throw new UserFacingError("workspace_not_found");
    return new Set(ROUTER_SLUGS);
}

/** Every router's saved list for an organization, in one query. */
export async function getAllOrgRouterModels(
    orgId: string,
    db: Db = createServerSupabase(),
): Promise<RouterModelSelections> {
    const selections = Object.fromEntries(
        ROUTER_SLUGS.map((slug) => [slug, [] as string[]]),
    ) as RouterModelSelections;
    const { data, error } = await db
        .from("org_router_models")
        .select("router, model_id")
        .eq("org_id", orgId)
        .order("sort_order", { ascending: true })
        .order("created_at", { ascending: true });
    if (error) {
        if (isMissingOrgRouterSchema(error)) return selections;
        throw error;
    }
    for (const row of (data ?? []) as { router?: unknown; model_id?: unknown }[]) {
        const router = ROUTER_SLUGS.find((slug) => slug === row.router);
        if (router && typeof row.model_id === "string" && row.model_id.trim())
            selections[router].push(row.model_id.trim());
    }
    return selections;
}

export async function getOrgRouterModels(
    orgId: string,
    router: RouterSlug,
    db: Db = createServerSupabase(),
): Promise<string[]> {
    return (await getAllOrgRouterModels(orgId, db))[router];
}

/**
 * The lists that govern `userId`'s work: their own for personal work, and
 * inside an organization the organization's for each router whose key it
 * holds, theirs for the rest. The model picker and the request both read
 * this, so what is offered is what will run.
 */
export async function getEffectiveRouterModels(
    userId: string,
    orgId: string | null | undefined,
    db: Db = createServerSupabase(),
): Promise<RouterModelSelections> {
    const access = await memberSelectionAccess(userId, db);
    const own = await getAllUserRouterModels(userId, db, access);
    if (!orgId) return own;
    const held = await orgRouterKeyOwners(userId, orgId, db);
    if (held.size === 0) return own;
    const organization = await getAllOrgRouterModels(orgId, db);
    return Object.fromEntries(
        ROUTER_SLUGS.map((slug) => [
            slug,
            held.has(slug)
                ? [...new Set([...organization[slug], ...(access.versions[slug] ? own[slug] : [])])]
                : own[slug],
        ]),
    ) as RouterModelSelections;
}

export async function replaceOrgRouterModels(
    orgId: string,
    router: RouterSlug,
    modelIds: string[],
    db: Db = createServerSupabase(),
): Promise<void> {
    const { error } = await db.rpc("replace_org_router_models", {
        target_org_id: orgId,
        target_router: router,
        target_model_ids: modelIds,
    });
    if (error) throw error;
}

export async function replaceUserRouterModels(
    userId: string,
    router: string,
    modelIds: string[],
    db: Db = createServerSupabase(),
): Promise<void> {
    const { error } = await db.rpc("replace_user_router_models", {
        target_user_id: userId,
        target_router: router,
        target_model_ids: modelIds,
    });
    if (error) throw error;
}
