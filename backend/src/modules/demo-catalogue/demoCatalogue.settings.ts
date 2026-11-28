import type { DemoCatalogueSettings, DemoCatalogueStatus } from "@mike/contracts";
import { getOrgRoleOrThrow, isOrgAdmin } from "../../lib/access";
import type { AuthPrincipal } from "../../lib/auth/types";
import { getKeyVaultConfig } from "../../lib/config";
import { readSecretEnv } from "../../lib/envSecrets";
import { decryptString, encryptString, guardedFetch } from "../../lib/mcp/client";
import { isPersonalOrg } from "../../lib/personalOrgs";
import { isSecretNotFound } from "../../lib/secretNotFound";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import type { Db } from "../../lib/supabase";
import { currentTenant, installTenantId, runWithTenant } from "../../lib/tenantContext";
import { findTenantMembership } from "../../lib/tenantMemberships";
import { getTenancyMode } from "../../lib/tenancyMode";
import { isUuid } from "../../lib/uuid";
import { CatalogueIslandError, createCatalogueIslandClient, type CatalogueIslandClient } from "./demoCatalogue.island";

export type CatalogueActor = { userId: string; userEmail?: string; principal?: AuthPrincipal };
type EncryptedSettings = { base_url: string | null; encrypted_key: string | null; key_iv: string | null; key_tag: string | null };
type CatalogueConfig = { baseUrl: string | null; readKey: string | null; encrypted?: EncryptedSettings; managed: boolean };
type CatalogueWorkspace = { orgId: string | null; enabled: boolean; canManage: boolean };
const MISSING_VAULT_VALUE_TTL_MS = 30_000;
let missingVaultValues: { vault: string; expiresByName: Map<string, number> } | undefined;

function normalizeBaseUrl(raw: unknown): string | null {
    if (typeof raw !== "string" || raw.length > 1_000) return null;
    const url = URL.parse(raw.trim());
    if (!url || url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return null;
    if (!url.pathname.endsWith("/")) url.pathname += "/";
    return url.toString();
}

async function keyVaultValue(name: string): Promise<string> {
    const vault = process.env.KEY_VAULT_NAME;
    if (!vault) return "";
    if (missingVaultValues?.vault !== vault) missingVaultValues = { vault, expiresByName: new Map() };
    const cache = missingVaultValues.expiresByName;
    if ((cache.get(name) ?? 0) > Date.now()) return "";
    try {
        const value = (await getKeyVaultConfig(name)).trim();
        if (value && value !== "__unset__") {
            cache.delete(name);
            return value;
        }
    } catch (error) {
        if (!isSecretNotFound(error)) throw new CatalogueIslandError("unavailable", error);
    }
    cache.set(name, Date.now() + MISSING_VAULT_VALUE_TTL_MS);
    return "";
}

async function readCatalogueConfig(db: Db): Promise<CatalogueConfig> {
    const [vaultUrl, vaultKey] = await Promise.all([
        keyVaultValue("demo-catalogue-url"), keyVaultValue("demo-catalogue-read-key"),
    ]);
    // Keep each credential paired with the endpoint from its configuration
    // source. A partial operator override cannot send a key to a saved URL.
    if (vaultUrl || vaultKey) return { baseUrl: normalizeBaseUrl(vaultUrl), readKey: vaultKey || null, managed: true };
    const envUrl = readSecretEnv("DEMO_CATALOGUE_URL");
    const envKey = readSecretEnv("DEMO_CATALOGUE_READ_KEY");
    if (envUrl || envKey) return { baseUrl: normalizeBaseUrl(envUrl), readKey: envKey || null, managed: true };
    if (await getTenancyMode() === "pooled") return { baseUrl: null, readKey: null, managed: true };
    const { data, error } = await db.from("demo_catalogue_installation")
        .select("base_url,encrypted_key,key_iv,key_tag").maybeSingle();
    if (error) throw error;
    const encrypted = (data ?? undefined) as EncryptedSettings | undefined;
    return { baseUrl: normalizeBaseUrl(encrypted?.base_url), readKey: null, managed: false, encrypted };
}

export async function readCatalogueWorkspace(db: Db, actor: CatalogueActor, workspace: unknown): Promise<ServiceResult<CatalogueWorkspace>> {
    if (workspace === undefined || workspace === null || workspace === "personal") {
        return ok({ orgId: null, enabled: false, canManage: false });
    }
    if (typeof workspace !== "string" || !isUuid(workspace)) return failure("validation", "Choose a workspace.");
    const orgId = workspace.toLowerCase();
    const role = await getOrgRoleOrThrow(actor.userId, orgId, db);
    if (!role || await isPersonalOrg(db, orgId)) return failure("not_found", "Workspace not found", "workspace_not_found");
    const { data, error } = await db.from("demo_catalogue_organizations").select("enabled").eq("org_id", orgId).maybeSingle();
    if (error) return internalFailure(error);
    return ok({ orgId, enabled: data?.enabled === true, canManage: isOrgAdmin(role) });
}

async function canConfigureInstallation(actor: CatalogueActor): Promise<boolean> {
    if (actor.principal?.roles.includes("TenantAdmin")) return true;
    const tenantId = await installTenantId();
    if (!tenantId) return false;
    const membership = await findTenantMembership(actor.userId);
    return membership?.tenantId === tenantId && membership.role === "TenantAdmin";
}

function configured(config: CatalogueConfig): boolean {
    return Boolean(config.baseUrl && (config.readKey || config.encrypted?.encrypted_key));
}

export async function catalogueSettings(db: Db, actor: CatalogueActor, workspace: unknown): Promise<ServiceResult<DemoCatalogueSettings>> {
    const member = await readCatalogueWorkspace(db, actor, workspace);
    if (!member.ok) return member;
    if (!member.data.orgId) return ok({ enabled: false, configured: false, managed: true, canManage: false, canConfigure: false, baseUrl: null });
    let config: CatalogueConfig;
    try {
        config = await readCatalogueConfig(db);
    } catch (error) {
        if (!(error instanceof CatalogueIslandError)) throw error;
        return ok({ enabled: member.data.enabled, configured: false, managed: true, canManage: member.data.canManage, canConfigure: false, baseUrl: null });
    }
    const canConfigure = member.data.canManage && !config.managed && await canConfigureInstallation(actor);
    return ok({
        enabled: member.data.enabled, configured: configured(config), managed: config.managed,
        canManage: member.data.canManage, canConfigure,
        baseUrl: member.data.canManage ? config.baseUrl : null,
    });
}

export async function catalogueStatus(db: Db, actor: CatalogueActor, workspace: unknown): Promise<ServiceResult<DemoCatalogueStatus>> {
    const settings = await catalogueSettings(db, actor, workspace);
    if (!settings.ok) return settings;
    const { baseUrl: _privateUrl, ...status } = settings.data;
    return ok(status);
}

export async function updateCatalogueSettings(
    db: Db, actor: CatalogueActor, workspace: unknown, input: unknown,
): Promise<ServiceResult<DemoCatalogueSettings>> {
    const member = await readCatalogueWorkspace(db, actor, workspace);
    if (!member.ok) return member;
    if (!member.data.orgId || !member.data.canManage) return failure("forbidden", "Organization admin access is required.");
    const { enabled, baseUrl, readKey } = (input ?? {}) as Record<string, unknown>;
    if (enabled !== undefined && typeof enabled !== "boolean") return failure("validation", "Choose whether to enable Harvey Labs examples.");
    const url = normalizeBaseUrl(baseUrl);
    if (baseUrl !== undefined && baseUrl !== null && !url) return failure("validation", "Enter a valid HTTPS catalogue URL.");
    if (readKey !== undefined && readKey !== null
        && (typeof readKey !== "string" || !readKey.trim() || readKey.length > 2_000 || /[\r\n\0]/.test(readKey))) {
        return failure("validation", "Enter a valid installation read key.");
    }
    const hasInstallation = baseUrl !== undefined || readKey !== undefined;
    let installation: Record<string, string | null> | null = null;
    if (hasInstallation) {
        const config = await readCatalogueConfig(db);
        if (config.managed || !await canConfigureInstallation(actor)) return failure("forbidden", "Installation admin access is required.");
        installation = {};
        if (baseUrl !== undefined) installation.baseUrl = url;
        if (readKey === null) Object.assign(installation, { encryptedKey: null, iv: null, tag: null });
        if (typeof readKey === "string") {
            const encrypted = await encryptString(readKey.trim());
            Object.assign(installation, { encryptedKey: encrypted.encrypted, iv: encrypted.iv, tag: encrypted.tag });
        }
    }
    const save = async () => await db.rpc("save_demo_catalogue_settings", {
        p_org_id: member.data.orgId, p_actor_id: actor.userId, p_enabled: enabled ?? null, p_installation: installation,
    });
    const tenant = currentTenant();
    if (hasInstallation && (!tenant || tenant.userId !== actor.userId))
        return failure("forbidden", "Installation admin access is required.");
    // Only the verified installation write needs the role in its signed DB claims.
    const { data, error } = hasInstallation && tenant
        ? await runWithTenant({ ...tenant, roles: ["TenantAdmin"] }, save)
        : await save();
    if (error?.code === "22023") return failure("conflict", "Provide the installation read key when changing the catalogue URL.");
    if (error) return internalFailure(error);
    if (!data) return failure("forbidden", hasInstallation ? "Installation admin access is required." : "Organization admin access is required.");
    return catalogueSettings(db, actor, workspace);
}

let cachedClient: { baseUrl: string; readKey: string; island: CatalogueIslandClient } | undefined;

export async function openCatalogue(
    db: Db, actor: CatalogueActor, workspace: unknown,
): Promise<ServiceResult<{ orgId: string; island: CatalogueIslandClient }>> {
    const member = await readCatalogueWorkspace(db, actor, workspace);
    if (!member.ok) return member;
    if (!member.data.orgId || !member.data.enabled) return failure("not_found", "Harvey Labs examples are disabled.");
    const config = await readCatalogueConfig(db);
    const readKey = config.readKey ?? (config.encrypted
        ? await decryptString(config.encrypted.encrypted_key, config.encrypted.key_iv, config.encrypted.key_tag) : null);
    if (!config.baseUrl || !readKey) return failure("unavailable", "The demo catalogue is unavailable.", "demo_catalogue_unavailable");
    if (!cachedClient || cachedClient.baseUrl !== config.baseUrl || cachedClient.readKey !== readKey) {
        cachedClient = {
            baseUrl: config.baseUrl,
            readKey,
            island: createCatalogueIslandClient({
                baseUrl: config.baseUrl, readKey,
                request: (url, init) => guardedFetch(url, init, { label: "Catalogue island URL" }),
            }),
        };
    }
    return ok({ orgId: member.data.orgId, island: cachedClient.island });
}
