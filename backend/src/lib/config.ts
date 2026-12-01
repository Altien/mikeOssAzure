// Deployment-wide config reader, backed by Key Vault with an env-var
// override and a TTL'd in-process cache.
//
// Lookup order for getConfig("some-secret"):
//   1. process.env.SOME_SECRET (uppercased, hyphens → underscores) —
//      keeps local dev unchanged AND covers the transition period
//      while existing Container App env vars still secret-ref into KV.
//   2. In-process cache, if entry is fresher than CONFIG_CACHE_TTL.
//   3. Live KV read via the Container App's UAMI (DefaultAzureCredential
//      picks the right MI from AZURE_CLIENT_ID).
//
// flushConfigCache() invalidates every entry — called by /install after
// writing a new value, so the next request picks up the change without
// waiting for the TTL or restarting the revision.

import { DefaultAzureCredential } from "@azure/identity";
import { SecretClient } from "@azure/keyvault-secrets";

type CacheEntry = {
    value: string;
    fetchedAt: number;
};

const TTL_MS = (() => {
    const raw = process.env.CONFIG_CACHE_TTL_SECONDS;
    if (raw === undefined) return 5 * 60 * 1000;
    const parsed = Number.parseInt(raw, 10);
    if (Number.isNaN(parsed) || parsed < 0) return 5 * 60 * 1000;
    return parsed * 1000;
})();

const cache = new Map<string, CacheEntry>();

let secretClient: SecretClient | null = null;
function getSecretClient(): SecretClient {
    if (secretClient) return secretClient;
    const name = process.env.KEY_VAULT_NAME;
    if (!name) {
        throw new Error(
            "KEY_VAULT_NAME env var is required for KV-backed config",
        );
    }
    secretClient = new SecretClient(
        `https://${name}.vault.azure.net/`,
        new DefaultAzureCredential(),
    );
    return secretClient;
}

export async function getConfig(secretName: string): Promise<string> {
    const envKey = secretName.toUpperCase().replaceAll("-", "_");
    const fromEnv = process.env[envKey];
    // '__unset__' is the Bicep placeholder used to make Container App
    // secretRef'd env vars resolve at revision boot even before the
    // operator has set a real value. Treat it as "not in env" here so
    // we fall through to the cache/KV path and pick up values the
    // operator wrote via /install — without requiring a revision rebuild
    // to flush the stale placeholder out of process.env. Surfaced on
    // rg-mike-mtest1 2026-05-20 where /install Save appeared to silently
    // do nothing after writing the value to KV.
    if (fromEnv !== undefined && fromEnv !== "" && fromEnv !== "__unset__") return fromEnv;

    return getKeyVaultConfig(secretName);
}

// Read only Key Vault, sharing its cache with getConfig. Callers that require
// vault-first credentials can make their environment fallback explicit.
export async function getKeyVaultConfig(secretName: string): Promise<string> {
    const now = Date.now();
    const cached = cache.get(secretName);
    if (cached && now - cached.fetchedAt < TTL_MS) {
        return cached.value;
    }

    const client = getSecretClient();
    const secret = await client.getSecret(secretName);
    const value = secret.value ?? "";
    cache.set(secretName, { value, fetchedAt: now });
    return value;
}

/**
 * Prove the vault answers this identity without reading any real secret: a name
 * that should not exist gets a 404 only once the vault has accepted the caller.
 * The cache is bypassed, because a cached value proves nothing about now.
 */
export async function probeKeyVault(): Promise<void> {
    try {
        await getSecretClient().getSecret("mike-diagnostics-reachability-probe");
    } catch (error) {
        if ((error as { statusCode?: number }).statusCode !== 404) throw error;
    }
}

export function flushConfigCache(secretNames?: readonly string[]): void {
    if (!secretNames) {
        cache.clear();
        return;
    }
    for (const name of secretNames) cache.delete(name);
}

// Write `value` to the named KV secret AND invalidate the cache so the
// next getConfig() call sees the new value (subject to env-override
// priority).
//
// Returns the secret's id (URL with version) so the caller can show
// the operator what was written.
export async function setConfig(
    secretName: string,
    value: string,
): Promise<string> {
    const client = getSecretClient();
    const result = await client.setSecret(secretName, value);
    cache.delete(secretName);
    return result.properties.id ?? "";
}
