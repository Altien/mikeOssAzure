// Personal settings adapters over the shared owner-aware credential capability.
import type { Db } from "../../lib/supabase";
import type { ServiceResult } from "../../lib/serviceResult";
import {
    ApiKeyEncryptionUnavailableError,
    deleteUserApiKey,
    getUserApiKeyStatus,
    memberKeyAllowed,
    setApiKeyEnabledFor,
    setUserApiKey,
    userKeyOwner,
    type ApiKeyProvider,
    type ApiKeyStatus,
    type SaveApiKeyResult,
} from "../../lib/providerCredentials/index";

export function getApiKeyStatus(db: Db, userId: string) {
    return getUserApiKeyStatus(userId, db);
}

export async function saveApiKey(
    db: Db,
    params: { userId: string; provider: ApiKeyProvider; apiKey: string | null; settings?: unknown },
): Promise<SaveApiKeyResult> {
    const apiKey = params.apiKey?.trim();
    try {
        if (!(await memberKeyAllowed(params.provider))) return { ok: false, kind: "env_configured" };
        if (!apiKey) {
            await deleteUserApiKey(params.userId, params.provider, db);
        } else {
            await setUserApiKey(params.userId, params.provider, apiKey, db);
        }
        return { ok: true, status: await getUserApiKeyStatus(params.userId, db) };
    } catch (error) {
        if (error instanceof ApiKeyEncryptionUnavailableError) return { ok: false, kind: "member_key_storage_unavailable" };
        return { ok: false, kind: "save_failed", error };
    }
}

/** Toggle a saved credential without changing its encrypted value or models. */
export function setApiKeyEnabled(
    db: Db,
    userId: string,
    provider: ApiKeyProvider,
    enabled: boolean,
): Promise<ServiceResult<ApiKeyStatus>> {
    return setApiKeyEnabledFor(db, userKeyOwner(userId), provider, enabled);
}
