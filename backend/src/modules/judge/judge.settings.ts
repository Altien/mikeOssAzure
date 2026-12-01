import type { AuthPrincipal } from "../../lib/auth/types";
import { isAllowedModelId } from "../../lib/llm";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import type { Db } from "../../lib/supabase";
import { installTenantId } from "../../lib/tenantContext";
import { findTenantMembership } from "../../lib/tenantMemberships";
import { getTenancyMode } from "../../lib/tenancyMode";
import { judgeModelSettings } from "./judge.model";

type JudgeModelSettings = Awaited<ReturnType<typeof judgeModelSettings>>;

async function authorizeSettings(principal: AuthPrincipal): Promise<ServiceResult<string>> {
    if (await getTenancyMode() === "pooled") {
        return failure("forbidden", "The judge model is managed by the installation operator.");
    }
    const tenantId = await installTenantId();
    if (!tenantId) return failure("unavailable", "Installation settings are unavailable.");
    if (principal.roles.includes("TenantAdmin")) return ok(tenantId);
    const membership = await findTenantMembership(principal.userId);
    if (membership?.tenantId === tenantId && membership.role === "TenantAdmin") return ok(tenantId);
    return failure("forbidden", "Tenant admin access is required.");
}

export async function readJudgeSettings(db: Db, principal: AuthPrincipal): Promise<ServiceResult<JudgeModelSettings>> {
    const access = await authorizeSettings(principal);
    if (!access.ok) return access;
    return ok(await judgeModelSettings(db));
}

export async function updateJudgeSettings(db: Db, principal: AuthPrincipal, value: unknown): Promise<ServiceResult<JudgeModelSettings>> {
    const access = await authorizeSettings(principal);
    if (!access.ok) return access;
    if (value !== null && (typeof value !== "string" || !value.trim() || value.length > 200 || value.includes("\0"))) {
        return failure("validation", "Choose a judge model.");
    }
    const judgeModel = value?.trim() ?? null;
    if (judgeModel && !isAllowedModelId(judgeModel)) return failure("validation", "Choose a supported judge model.");
    const settings = await judgeModelSettings(db);
    if (settings.managed) return failure("conflict", "The judge model is managed by the installation operator.");
    const { error } = judgeModel === null
        ? await db.from("judge_installation_settings").delete().eq("tenant_id", access.data)
        : await db.from("judge_installation_settings").upsert({ tenant_id: access.data, judge_model: judgeModel });
    if (error) return internalFailure(error);
    return ok({ judgeModel, managed: false });
}
