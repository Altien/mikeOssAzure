import type { DemoCatalogueSettings, DemoCatalogueStatus } from "@mike/contracts";
import { getOrgRoleOrThrow, isOrgAdmin } from "../../lib/access";
import type { AuthPrincipal } from "../../lib/auth/types";
import { encryptString } from "../../lib/mcp/client";
import { isPersonalOrg } from "../../lib/personalOrgs";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import type { Db } from "../../lib/supabase";
import { currentTenant, installTenantId, runWithTenant } from "../../lib/tenantContext";
import { findTenantMembership } from "../../lib/tenantMemberships";
import { isUuid } from "../../lib/uuid";
import { CatalogueIslandError, type CatalogueIslandClient } from "./demoCatalogue.island";
import { normalizeBaseUrl, openCatalogueIsland, readCatalogueConfig } from "../../lib/demoCatalogue/config";

export type CatalogueActor = { userId: string; userEmail?: string; principal?: AuthPrincipal };
type CatalogueWorkspace = { orgId: string | null; enabled: boolean; canManage: boolean };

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

function configured(config: Awaited<ReturnType<typeof readCatalogueConfig>>): boolean {
    return Boolean(config.baseUrl && (config.readKey || config.encrypted?.encrypted_key));
}

export async function catalogueSettings(db: Db, actor: CatalogueActor, workspace: unknown): Promise<ServiceResult<DemoCatalogueSettings>> {
    const member = await readCatalogueWorkspace(db, actor, workspace);
    if (!member.ok) return member;
    if (!member.data.orgId) return ok({ enabled: false, configured: false, managed: true, canManage: false, canConfigure: false, baseUrl: null });
    let config: Awaited<ReturnType<typeof readCatalogueConfig>>;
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

export async function openCatalogue(
    db: Db, actor: CatalogueActor, workspace: unknown,
): Promise<ServiceResult<{ orgId: string; island: CatalogueIslandClient }>> {
    const member = await readCatalogueWorkspace(db, actor, workspace);
    if (!member.ok) return member;
    if (!member.data.orgId || !member.data.enabled) return failure("not_found", "Harvey Labs examples are disabled.");
    const opened = await openCatalogueIsland(db);
    return opened.ok ? ok({ ...opened.data, orgId: member.data.orgId }) : opened;
}
