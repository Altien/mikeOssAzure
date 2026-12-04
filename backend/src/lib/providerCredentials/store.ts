import { type ConnectorOwner, workspaceFilter } from "../connectorOwner";
// Per-user encrypted provider-key storage. Adapted from upstream
// ba6f7711449de47bd25cad7ac21bdc2a53355963's `backend/src/lib/userApiKeys.ts`.
//
// Differences from upstream:
//
//   1. Encryption secret comes from Azure Key Vault (via `getConfig()`),
//      not from `process.env.SUPABASE_SECRET_KEY` or similar fallbacks.
//      `getConfig()` handles env-var override for local dev / tests so
//      the secret can still be set inline when there's no KV reachable.
//      Template-deployed installs provision the durable secret in Bicep.
//
//   2. Provider set is dev's full set: `claude | gemini | openai |
//      azure_openai` (upstream supports only the first two). The
//      `azure_openai` row's plaintext is a JSON-encoded
//      `{endpoint, key, version, deployment}` object; for other providers
//      the plaintext is the raw key string.
//
//   3. Read path falls back to `user_profiles` plaintext columns when a
//      provider has no row in `user_api_keys`. This covers the migration
//      window between `0006_user_api_keys.sql` (table created) and the
//      one-shot `migrate-user-api-keys.ts` script populating it. The
//      fallback goes away once `0007_drop_legacy_provider_keys.sql`
//      lands; remove the function then.

import crypto from "node:crypto";
import { WEB_SEARCH_BACKENDS } from "../webSearch/settings";
import { loadDeploymentSearchApiKeys } from "../webSearch/credentials";
import { getTenantSettings, tenantHasProviderKey, tenantModelAllowlist } from "../tenantSettings";
import { getTenancyMode } from "../tenancyMode";
import { currentTenant } from "../tenantContext";
import { getUserRouterModels } from "../routerModels";
import { catalogAppModelId } from "../llm/models";
import { isMemberKeyProvider, listedMemberModels, MEMBER_KEY_PROVIDERS, memberKeyPolicy } from "../llm/memberKeys";
import { getConfig } from "../config";
import { resolveSecret, resolveProviderSecret, resolveVercelApiKey } from "../envSecrets";
import { createServerSupabase, type Db } from "../supabase";
import { envBedrockCredentials, envAzureCredentials, envAzureFoundryCredentials, envVertexCredentials, envVertexServiceAccountKey, envCustomEndpointCredentials } from "../llm/cloudProviders";
import { resolveManagedProvider, type ManagedProvider } from "../llm/managedProviders";
import type { ProviderSettings, AzureOpenaiSettings, UserApiKeys } from "../llm";
import type { ApiKeyName } from "../llm/types";

import type { ApiKeyOwner, ApiKeyProvider, ApiKeyStatus, PooledKeyStatus } from "./types";
import { isDesktopBackend, isProviderOffered } from "../desktop";
export type {
    ApiKeyProvider,
    ApiKeySource,
    ApiKeyOwner,
    SettingsApiKeyProvider,
    ApiKeyStatus,
    PooledKeyStatus,
} from "./types";

const POOLED_MODEL_PROVIDERS = ["claude", "gemini", "openai", "kimi", "mistral", "openrouter", "opencode-go", "vercel", "azure_openai", "bedrock", "azure", "azure-foundry", "vertex", "xai", "zai", "deepseek", "cohere", "custom", "meta"] as const;

const ORG_PROVIDERS = ["claude", "gemini", "openai", "kimi", "mistral", "openrouter", "opencode-go", "vercel", "courtlistener", "azure_openai", "bedrock", "azure", "azure-foundry", "vertex", "xai", "zai", "cohere", "custom", "meta", ...WEB_SEARCH_BACKENDS] as const;

export function normalizeApiKeyProvider(value: unknown): ApiKeyProvider | null {
    return typeof value === "string" && (ORG_PROVIDERS as readonly string[]).includes(value) && isProviderOffered(value)
        ? value as ApiKeyProvider : null;
}

/** Legacy wire shape, backed only by organisation Key Vault credentials. */
export async function getUserApiKeyStatus(userId: string, db: Db = createServerSupabase()): Promise<ApiKeyStatus> {
    const [keys, enabled] = await Promise.all([getOrganisationApiKeys(), getProviderEnabled(userId, db)]);
    const status = { sources: {}, enabled, settings: {} } as ApiKeyStatus;
    for (const provider of ORG_PROVIDERS) {
        const configured = provider === "azure_openai"
            ? !!(keys.azureOpenai?.apiKey && keys.azureOpenai?.endpoint)
            : !!keys[provider];
        status[provider] = configured && enabled[provider] !== false;
        status.sources[provider] = configured ? "env" : null;
    }
    const modelAllowlist = await tenantModelAllowlist();
    if (modelAllowlist !== null) status.modelAllowlist = modelAllowlist;
    const governance = await getTenantSettings({ fresh: true });
    const allowed = MEMBER_KEY_PROVIDERS.filter((provider) => memberKeyPolicy(provider, governance) !== "off");
    if (allowed.length || await getTenancyMode() === "pooled") {
        const saved = allowed.length ? await savedMemberKeyProviders(userId, db) : new Set<string>();
        status.pooledKeys = {};
        for (const provider of POOLED_MODEL_PROVIDERS) {
            const memberPolicy = memberKeyPolicy(provider, governance);
            const entry: PooledKeyStatus = {
                memberKeyPolicy: memberPolicy,
                memberKeyModels: memberPolicy === "listed" ? listedMemberModels(provider, governance) : [],
                memberKeySet: memberPolicy !== "off" && saved.has(provider),
                organisationKey: currentTenant()?.pooled ? await tenantHasProviderKey(provider) : status.sources[provider] === "env",
            };
            status.pooledKeys[provider] = entry;
            // A usable member key makes its listed models selectable.
            if (entry.memberKeySet && enabled[provider] !== false && !status[provider]) {
                status[provider] = true;
                status.sources[provider] = "user";
            }
        }
    }
    if (isDesktopBackend()) status.providers = ORG_PROVIDERS.filter(isProviderOffered) as ApiKeyProvider[];
    return status;
}

async function savedMemberKeyProviders(userId: string, db: Db): Promise<Set<string>> {
    const { data, error } = await db.from("user_api_keys").select("provider").eq("user_id", userId)
        .in("provider", [...MEMBER_KEY_PROVIDERS]);
    if (error) throw error;
    return new Set(((data ?? []) as { provider: string }[]).map((row) => row.provider));
}

/** A member key may be saved only after the organisation opts in. */
export async function memberKeyAllowed(provider: ApiKeyProvider): Promise<boolean> {
    return isMemberKeyProvider(provider) &&
        memberKeyPolicy(provider, await getTenantSettings({ fresh: true })) !== "off";
}

/**
 * The member's own keys for approved providers, decrypted for the
 * call path only (llm/memberKeys.ts decides per model). Never logged.
 */
async function getMemberApiKeys(userId: string, db: Db): Promise<Pick<UserApiKeys, "memberKeys" | "memberModelSelections">> {
    const settings = await getTenantSettings({ fresh: true });
    const providers = MEMBER_KEY_PROVIDERS.filter((provider) => memberKeyPolicy(provider, settings) !== "off");
    if (!providers.length) return {};
    const { data, error } = await db.from("user_api_keys").select("provider, encrypted_key, iv, auth_tag")
        .eq("user_id", userId).in("provider", providers);
    if (error) throw error;
    const entries = await Promise.all(((data ?? []) as (EncryptedPayload & { provider: string })[]).map(async (row) => {
        const { provider, iv } = row;
        if (!isMemberKeyProvider(provider)) return null;
        const [key, models] = await Promise.all([
            decrypt(row),
            getUserRouterModels(userId, provider, db, { settings, versions: { [provider]: iv } }),
        ]);
        return { provider, key, models: models.map((id) => catalogAppModelId(provider, id)) };
    }));
    const valid = entries.filter((entry) => entry !== null);
    return {
        memberKeys: Object.fromEntries(valid.map(({ provider, key }) => [provider, key])),
        memberModelSelections: Object.fromEntries(valid.map(({ provider, models }) => [provider, models])),
    };
}

/** Read one approved personal credential for a server-side catalogue request. */
export async function readMemberModelCredential(userId: string, provider: string, db: Db) {
    if (!isMemberKeyProvider(provider)) return null;
    const settings = await getTenantSettings({ fresh: true });
    if (memberKeyPolicy(provider, settings) === "off") return null;
    const { data, error } = await db.from("user_api_keys").select("encrypted_key, iv, auth_tag")
        .eq("user_id", userId).eq("provider", provider).maybeSingle();
    if (error) throw error;
    if (!data) return null;
    return { provider, settings, version: data.iv as string, key: await decrypt(data as EncryptedPayload) };
}

/**
 * Resolve the tenant/organisation provider credentials. MikeOssAzure installations
 * are organisation-scoped: all users share these Key Vault-backed values and
 * user-facing routes must never replace them with personal credentials.
 */
export async function getOrganisationApiKeys(): Promise<UserApiKeys> {
    const [
        claude,
        gemini,
        openai,
        kimi,
        mistral,
        openrouter,
        vercel,
        openCodeGo,
        courtlistener,
        azureEndpoint,
        azureApiKey,
        azureApiVersion,
        azureDeployment,
        cloudBedrock,
        cloudAzure,
        cloudFoundry,
        cloudVertex,
        vertexKey,
        xai,
        zai,
        cohere,
        custom,
        meta,
    ] = await Promise.all([
        resolveSecret("anthropic-api-key"),
        resolveSecret("gemini-api-key"),
        resolveSecret("openai-api-key"),
        resolveSecret("moonshot-api-key"),
        // New provider (upstream 2f30082a): explicit vault-first boundary
        // (internal design notes §2.4); MISTRAL_API_KEY is the local fallback.
        resolveProviderSecret("mistral-api-key"),
        resolveProviderSecret("openrouter-api-key"),
        resolveVercelApiKey(),
        resolveProviderSecret("opencode-api-key"),
        resolveProviderSecret("courtlistener-api-token"),
        resolveSecret("azure-openai-endpoint"),
        resolveSecret("azure-openai-api-key"),
        resolveSecret("azure-openai-api-version"),
        resolveSecret("azure-openai-deployment"),
        envBedrockCredentials(),
        envAzureCredentials(),
        envAzureFoundryCredentials(),
        envVertexCredentials(),
        envVertexServiceAccountKey(),
        resolveProviderSecret("xai-api-key"),
        resolveProviderSecret("zai-api-key"),
        resolveProviderSecret("cohere-api-key"),
        envCustomEndpointCredentials(),
        resolveManagedProvider("meta"),
    ]);

    const keys: UserApiKeys = {
        ...await loadDeploymentSearchApiKeys(),
        claude: claude || null,
        gemini: gemini || null,
        openai: openai || null,
        kimi: kimi || null,
        mistral: mistral || null,
        openrouter: openrouter || null,
        vercel: vercel || null,
        "opencode-go": openCodeGo || null,
        courtlistener: courtlistener || null,
        bedrock: cloudBedrock?.apiKey ?? null,
        azure: cloudAzure?.apiKey ?? null,
        "azure-foundry": cloudFoundry?.apiKey ?? null,
        vertex: cloudVertex ? vertexKey : null,
        xai: xai || null,
        zai: zai || null,
        cohere: cohere || null,
        custom: custom?.apiKey ?? null,
        meta: meta.ok ? meta.apiKey : null,
        providerSettings: {
            meta: meta.ok ? { models: meta.models } : null,
            bedrock: cloudBedrock ? { region: cloudBedrock.region } : null,
            azure: cloudAzure ? { endpoint: cloudAzure.endpoint } : null,
            "azure-foundry": cloudFoundry ? { endpoint: cloudFoundry.endpoint } : null,
            vertex: cloudVertex ? { location: cloudVertex.location } : null,
            custom: custom ? { baseUrl: custom.baseUrl } : null,
        },
        azureOpenai:
            azureEndpoint && azureApiKey
                ? {
                      endpoint: azureEndpoint,
                      apiKey: azureApiKey,
                      apiVersion: azureApiVersion || null,
                      deployment: azureDeployment || "",
                  }
                : null,
    };
    // Upstream 2ada45fb: say whose key each provider holds, so a rejected key
    // is owned by whoever must fix it. Dev divergence: every key here is the
    // organisation's operator-managed (Key Vault/environment) credential, so
    // all of them are "env" (deployment-owned); pooled member keys travel in
    // memberKeys and stay the member's.
    keys.keySources = {};
    for (const [name, value] of Object.entries(keys)) {
        if (typeof value === "string" && value) keys.keySources[name as ApiKeyName] = "env";
    }
    return keys;
}

export async function getProviderEnabled(
    userId: string,
    db: Db = createServerSupabase(),
): Promise<Partial<Record<ApiKeyProvider, boolean>>> {
    const { data, error } = await db.from("user_profiles")
        .select("provider_enabled").eq("user_id", userId).maybeSingle();
    if (error) throw error;
    const value: unknown = data?.provider_enabled;
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    const enabled: Partial<Record<ApiKeyProvider, boolean>> = {};
    for (const provider of ORG_PROVIDERS) {
        const flag = (value as Record<string, unknown>)[provider];
        if (typeof flag === "boolean") enabled[provider] = flag;
    }
    if (enabled.azure === false || enabled.azure_openai === false) {
        enabled.azure = false;
        enabled.azure_openai = false;
    }
    return enabled;
}

// Upstream divergence (sync-log: 25779536): provider switches are preferences,
// never secret rows. A user's preference only masks centrally supplied keys
// for that same user and cannot modify another user's or the organisation's keys.
export async function getUserExecutionApiKeys(
    userId: string,
    db: Db = createServerSupabase(),
): Promise<UserApiKeys> {
    const [keys, enabled] = await Promise.all([
        getOrganisationApiKeys(), getProviderEnabled(userId, db),
    ]);
    const disabled = ORG_PROVIDERS.filter(provider => enabled[provider] === false);
    for (const provider of disabled) {
        if (provider === "azure_openai") {
            keys.azureOpenai = null;
        } else {
            keys[provider] = null;
            if (keys.keySources) delete keys.keySources[provider];
        }
    }
    keys.disabledProviders = [
        ...disabled,
        ...(disabled.includes("azure") || disabled.includes("azure_openai") ? ["azure", "azure_openai", "azureOpenai"] : []),
    ];
    return keys;
}

// Upstream divergence (sync-log: 972cf22): router credentials use the same
// organization Key Vault boundary as other providers; never env-only reads.
export { resolveVercelApiKey } from "../envSecrets";

const ENCRYPTION_SECRET_NAME = "user-api-keys-encryption-key";

/** The deployment has no usable user-api-keys-encryption-key: an operator fault. */
export class ApiKeyEncryptionUnavailableError extends Error {}

let keyPromise: Promise<Buffer> | null = null;

async function getEncryptionKey(): Promise<Buffer> {
    if (!keyPromise) {
        keyPromise = (async () => {
            let secret: string;
            try {
                secret = await getConfig(ENCRYPTION_SECRET_NAME);
            } catch (err) {
                const cause =
                    err instanceof Error ? err.message : String(err);
                throw new ApiKeyEncryptionUnavailableError(
                    `User API keys encryption secret (${ENCRYPTION_SECRET_NAME}) ` +
                        `could not be loaded: ${cause}`,
                );
            }
            if (!secret || secret.trim() === "__unset__") {
                throw new ApiKeyEncryptionUnavailableError(
                    `User API keys encryption secret (${ENCRYPTION_SECRET_NAME}) ` +
                        `is not configured. Set the secret in Key Vault (canonical), ` +
                        `or the equivalent env var USER_API_KEYS_ENCRYPTION_KEY for local dev.`,
                );
            }
            // SHA-256 of the input yields a deterministic 32-byte key,
            // matching the AES-256-GCM key size.
            // Upstream divergence (sync-log: f32a194): upstream switched
            // this derivation to scryptSync(secret, "mike-user-api-keys-v1", 32).
            // Adopting that on dev would silently invalidate every
            // already-encrypted user_api_keys row (decrypt() would fail
            // and users would lose their stored keys). Do NOT switch the
            // KDF without a re-encryption migration that decrypts under
            // sha256 and re-encrypts under scrypt.
            return crypto.createHash("sha256").update(secret).digest();
        })().catch((error: unknown) => {
            // Retry once an operator has set the secret; no restart needed.
            keyPromise = null;
            throw error;
        });
    }
    return keyPromise;
}

/**
 * Force a re-fetch of the encryption secret on the next encrypt/decrypt
 * call. Use after rotating the KV secret.
 */
export function flushEncryptionKey(): void {
    keyPromise = null;
}

type EncryptedPayload = {
    encrypted_key: string;
    iv: string;
    auth_tag: string;
};

async function encrypt(plaintext: string): Promise<EncryptedPayload> {
    const key = await getEncryptionKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
    const encrypted = Buffer.concat([
        cipher.update(plaintext, "utf8"),
        cipher.final(),
    ]);
    return {
        encrypted_key: encrypted.toString("base64"),
        iv: iv.toString("base64"),
        auth_tag: cipher.getAuthTag().toString("base64"),
    };
}

async function decrypt(payload: EncryptedPayload): Promise<string> {
    const decipher = crypto.createDecipheriv("aes-256-gcm", await getEncryptionKey(), Buffer.from(payload.iv, "base64"));
    decipher.setAuthTag(Buffer.from(payload.auth_tag, "base64"));
    return Buffer.concat([
        decipher.update(Buffer.from(payload.encrypted_key, "base64")),
        decipher.final(),
    ]).toString("utf8");
}



type AzureOpenaiBlob = {
    endpoint: string;
    key: string | null;
    version: string | null;
    deployment: string;
};



function serializeAzureOpenaiBlob(settings: AzureOpenaiSettings): string {
    const blob: AzureOpenaiBlob = {
        endpoint: settings.endpoint,
        key: settings.apiKey ?? null,
        version: settings.apiVersion ?? null,
        deployment: settings.deployment,
    };
    return JSON.stringify(blob);
}

/**
 * Read all of a user's provider keys, returning the shape the rest of
 * the backend expects (`UserApiKeys` from `./llm`). Decrypts each row
 * at the application layer.
 *
 * During the migration window (after `0006_user_api_keys.sql` lands but
 * before `migrate-user-api-keys.ts` has emptied the legacy columns),
 * providers with no encrypted row fall back to the plaintext columns on
 * `user_profiles`. The fallback is removed when `0007_drop_legacy_provider_keys.sql`
 * lands.
 */
export async function getUserApiKeys(userId: string, db: Db = createServerSupabase()): Promise<UserApiKeys> {
    return getEffectiveApiKeys(userId, null, db);
}

/**
 * Set / update a user's key for one provider. Encrypts at the
 * application layer; the DB only ever sees ciphertext.
 *
 * For `azure_openai`, pass the structured settings; this function
 * serialises and encrypts the whole blob.
 */
export async function setUserApiKey(
    userId: string,
    provider: ApiKeyProvider,
    plaintext: string | AzureOpenaiSettings,
    db?: ReturnType<typeof createServerSupabase>,
): Promise<void> {
    const client = db ?? createServerSupabase();
    const serialized =
        provider === "azure_openai" && typeof plaintext !== "string"
            ? serializeAzureOpenaiBlob(plaintext)
            : typeof plaintext === "string"
              ? plaintext
              : null;
    if (serialized === null) {
        throw new Error(
            `setUserApiKey called with wrong plaintext shape for provider ${provider}`,
        );
    }
    const payload = await encrypt(serialized);
    const { error } = await client.from("user_api_keys").upsert(
        {
            user_id: userId,
            provider,
            encrypted_key: payload.encrypted_key,
            iv: payload.iv,
            auth_tag: payload.auth_tag,
            updated_at: new Date().toISOString(),
        },
        { onConflict: "tenant_id,user_id,provider" },
    );
    if (error) {
        throw new Error(
            `Failed to set user_api_keys row for ${provider}: ${error.message}`,
        );
    }
}

/**
 * Delete a user's row for one provider (e.g., user clears their key
 * from the UI).
 */
export async function deleteUserApiKey(
    userId: string,
    provider: ApiKeyProvider,
    db?: ReturnType<typeof createServerSupabase>,
): Promise<void> {
    const client = db ?? createServerSupabase();
    const { error } = await client
        .from("user_api_keys")
        .delete()
        .eq("user_id", userId)
        .eq("provider", provider);
    if (error) {
        throw new Error(
            `Failed to delete user_api_keys row for ${provider}: ${error.message}`,
        );
    }
}

/**
 * Return which providers a user has configured (without decrypting any
 * values). Used by `routes/user.ts` GET to give the client a
 * `{configured: bool}` per provider without leaking plaintext keys.
 */
export async function getConfiguredProviders(
    userId: string,
    db?: ReturnType<typeof createServerSupabase>,
): Promise<Record<ApiKeyProvider, boolean>> {
    const client = db ?? createServerSupabase();
    const { data: rows } = await client
        .from("user_api_keys")
        .select("provider")
        .eq("user_id", userId);
    const configured: Record<ApiKeyProvider, boolean> = {
        brave: false, deepseek: false, tavily: false,
        claude: false,
        gemini: false,
        openai: false,
        kimi: false,
        mistral: false,
        openrouter: false,
        vercel: false,
        "opencode-go": false,
        courtlistener: false,
        azure_openai: false,
        bedrock: false,
        azure: false,
        "azure-foundry": false,
        vertex: false,
        xai: false,
        zai: false,
        cohere: false,
        custom: false,
        meta: false,
    };
    for (const row of (rows ?? []) as { provider: ApiKeyProvider }[]) {
        configured[row.provider] = true;
    }
    // Legacy fallback: if a provider isn't in user_api_keys but the
    // plaintext column on user_profiles is non-null, it counts as
    // configured. Remove once 0007 lands.
    if (Object.values(configured).every((v) => !v)) {
        const legacy = await readLegacyProviderKeys(userId, client);
        if (legacy) {
            if (legacy.claude) configured.claude = true;
            if (legacy.gemini) configured.gemini = true;
            if (legacy.openai) configured.openai = true;
            if (legacy.azureOpenai) configured.azure_openai = true;
        }
    }
    return configured;
}

// ─── Legacy fallback (TEMPORARY — remove with 0007) ────────────────────────

type LegacyRow = {
    claude_api_key: string | null;
    gemini_api_key: string | null;
    openai_api_key: string | null;
    azure_openai_endpoint: string | null;
    azure_openai_api_key: string | null;
    azure_openai_api_version: string | null;
    azure_openai_deployment: string | null;
};

/**
 * Read provider keys directly from `user_profiles` plaintext columns.
 * Used as a fallback during the migration window. Remove once
 * `0007_drop_legacy_provider_keys.sql` has landed.
 */
async function readLegacyProviderKeys(
    userId: string,
    client: ReturnType<typeof createServerSupabase>,
): Promise<UserApiKeys | null> {
    const { data } = await client
        .from("user_profiles")
        .select(
            "claude_api_key, gemini_api_key, openai_api_key, azure_openai_endpoint, azure_openai_api_key, azure_openai_api_version, azure_openai_deployment",
        )
        .eq("user_id", userId)
        .maybeSingle();
    if (!data) return null;
    const row = data as LegacyRow;
    return {
        claude: row.claude_api_key ?? null,
        gemini: row.gemini_api_key ?? null,
        openai: row.openai_api_key ?? null,
        azureOpenai:
            row.azure_openai_endpoint && row.azure_openai_deployment
                ? {
                      endpoint: row.azure_openai_endpoint,
                      deployment: row.azure_openai_deployment,
                      apiKey: row.azure_openai_api_key,
                      apiVersion: row.azure_openai_api_version,
                  }
                : null,
    };

}

/**
 * Read the full legacy row (for the migration script). Returns null if
 * there's nothing worth migrating. Internal-ish: only the migration
 * script and `getUserApiKeys`'s fallback should call this.
 */
export async function _readLegacyRowForMigration(
    userId: string,
    db?: ReturnType<typeof createServerSupabase>,
): Promise<LegacyRow | null> {
    const client = db ?? createServerSupabase();
    const { data } = await client
        .from("user_profiles")
        .select(
            "claude_api_key, gemini_api_key, openai_api_key, azure_openai_endpoint, azure_openai_api_key, azure_openai_api_version, azure_openai_deployment",
        )
        .eq("user_id", userId)
        .maybeSingle();
    return (data as LegacyRow | null) ?? null;
}

// Upstream divergence (sync-log: db8d42c3): owner-aware interfaces share the
// deployment Key Vault credentials. Personal/org DB secret writes are NOT
// SUPPORTED by this managed deployment. Preferences still mask the caller.
export const userKeyOwner = (id: string): ApiKeyOwner => ({ kind: "user", id });
export const orgKeyOwner = (id: string): ApiKeyOwner => ({ kind: "org", id });

async function requireOrgKeyMembership(userId: string, orgId: string, db: Db): Promise<void> {
    const { data, error } = await db.from("org_members").select("role, organizations!inner(id)").is("organizations.deleted_at", null)
        .eq("org_id", orgId).eq("user_id", userId).maybeSingle();
    if (error) throw error;
    if (!data || !["owner", "admin", "member"].includes(data.role))
        throw new Error("workspace_not_found");
}

/** A restricted tenant is not shown model names outside its allowlist. */
async function settingsWithinTenantAllowlist(settings: ProviderSettings): Promise<ProviderSettings> {
    const allowed = await tenantModelAllowlist();
    if (allowed === null) return settings;
    const within = (provider: ManagedProvider) => {
        const current = settings[provider];
        return current && { models: current.models.filter((name) => allowed.includes(`${provider}/${name}`)) };
    };
    return { ...settings, meta: within("meta") };
}

export async function getApiKeyStatusFor(owner: ApiKeyOwner, db: Db = createServerSupabase()): Promise<ApiKeyStatus> {
    if (owner.kind === "user") return getUserApiKeyStatus(owner.id, db);
    const keys = await getOrganisationApiKeys();
    const status = { sources: {}, enabled: {}, settings: await settingsWithinTenantAllowlist(keys.providerSettings ?? {}) } as ApiKeyStatus;
    for (const provider of ORG_PROVIDERS) {
        const configured = provider === "azure_openai"
            ? !!(keys.azureOpenai?.apiKey && keys.azureOpenai?.endpoint) : !!keys[provider];
        status[provider] = configured;
        status.sources[provider] = configured ? "env" : null;
    }
    if (isDesktopBackend()) status.providers = ORG_PROVIDERS.filter(isProviderOffered) as ApiKeyProvider[];
    return status;
}

export async function getEffectiveApiKeyStatus(userId: string, orgId?: string | null, db: Db = createServerSupabase()): Promise<ApiKeyStatus> {
    if (orgId) await requireOrgKeyMembership(userId, orgId, db);
    const status = await getUserApiKeyStatus(userId, db);
    const connection = await managedCourtListenerForOwner({ userId, orgId: orgId ?? null }, db);
    status.courtlistener = Boolean(connection.key);
    status.sources.courtlistener = connection.key ? "env" : null;
    status.enabled.courtlistener = connection.enabled;
    return status;
}

export async function getEffectiveApiKeys(userId: string, orgId?: string | null, db: Db = createServerSupabase()): Promise<UserApiKeys> {
    // Refuse a missing/deleted membership BEFORE resolving central secrets.
    if (orgId) await requireOrgKeyMembership(userId, orgId, db);
    const keys = await getUserExecutionApiKeys(userId, db);
    const courtlistener = await managedCourtListenerForOwner({ userId, orgId: orgId ?? null }, db);
    keys.courtlistener = courtlistener.key;
    const keySources = (keys.keySources ??= {});
    if (courtlistener.key) keySources.courtlistener = "env";
    else delete keySources.courtlistener;
    // CourtListener now has its own workspace switch; other provider masks remain.
    keys.disabledProviders = (keys.disabledProviders ?? []).filter((provider) => provider !== "courtlistener");
    return { ...keys, ...await getMemberApiKeys(userId, db) };
}

// Upstream divergence (sync-log: 18035cf6): workspace enable rows only; deployment credentials remain managed.
export type CourtListenerConnection = {
    /** The on/off switch; on until the person turns it off. */
    enabled: boolean;
    /** The person's own token for the workspace. */
    token: string | null;
};

const WITHOUT_COURTLISTENER: CourtListenerConnection = {
    enabled: true,
    token: null,
};

type CourtListenerRow = {
    enabled: boolean | null;
    encrypted_key: string | null;
    iv: string | null;
    auth_tag: string | null;
};

/**
 * "unmigrated" until 20261022_01 lands: the token is then still a
 * user_api_keys row, and the overlays below leave whatever it gave alone.
 */
async function readCourtListenerConnection(
    owner: ConnectorOwner,
    db: Db,
): Promise<CourtListenerConnection | "unmigrated"> {
    if (owner.orgId) await requireOrgKeyMembership(owner.userId, owner.orgId, db);
    const { data, error } = await db
        .from("user_courtlistener_connections")
        .select("enabled")
        .eq("user_id", owner.userId)
        .filter(...workspaceFilter(owner))
        .maybeSingle();
    if (error) {
        throw error;
    }
    const row = data as CourtListenerRow | null;
    if (!row) return WITHOUT_COURTLISTENER;
    return {
        enabled: row.enabled !== false,
        // Legacy ciphertext remains for lifecycle cleanup, never effective credentials.
        token: null,
    };
}

export async function loadCourtListenerConnection(
    owner: ConnectorOwner,
    db: Db = createServerSupabase(),
): Promise<CourtListenerConnection> {
    const connection = await readCourtListenerConnection(owner, db);
    return connection === "unmigrated" ? WITHOUT_COURTLISTENER : connection;
}

/**
 * Change `owner`'s switch, token, or both, creating their connection for
 * the workspace on first use. A null or blank token removes theirs.
 */
export async function saveCourtListenerConnection(
    owner: ConnectorOwner,
    patch: { enabled?: boolean; token?: string | null },
    db: Db = createServerSupabase(),
): Promise<void> {
    const row: Record<string, unknown> = {
        user_id: owner.userId,
        org_id: owner.orgId,
        updated_at: new Date().toISOString(),
    };
    if (typeof patch.enabled === "boolean") row.enabled = patch.enabled;
    if (owner.orgId) await requireOrgKeyMembership(owner.userId, owner.orgId, db);
    if (patch.token !== undefined)
        throw Object.assign(new Error("CourtListener credentials are managed by your organization."), { status: 403, code: "managed_credentials" });

    const { error } = await db
        .from("user_courtlistener_connections")
        .upsert(row, { onConflict: "tenant_id,user_id,org_id" });
    if (error) throw error;
}





async function managedCourtListenerForOwner(owner: ConnectorOwner, db: Db) {
    if (owner.orgId) await requireOrgKeyMembership(owner.userId, owner.orgId, db);
    const connection = await loadCourtListenerConnection(owner, db);
    const key = connection.enabled
        ? await resolveProviderSecret("courtlistener-api-token")
        : "";
    return { key: key || null, enabled: connection.enabled };
}
