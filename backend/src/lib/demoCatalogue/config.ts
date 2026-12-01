import { getKeyVaultConfig } from "../config";
import { readSecretEnv } from "../envSecrets";
import { decryptString, guardedFetch } from "../mcp/client";
import { isSecretNotFound } from "../secretNotFound";
import { failure, ok, type ServiceResult } from "../serviceResult";
import type { Db } from "../supabase";
import { getTenancyMode } from "../tenancyMode";
import { CatalogueIslandError, createCatalogueIslandClient, type CatalogueIslandClient } from "./island";

type EncryptedSettings = { base_url: string | null; encrypted_key: string | null; key_iv: string | null; key_tag: string | null };
type CatalogueConfig = { baseUrl: string | null; readKey: string | null; encrypted?: EncryptedSettings; managed: boolean };
const MISSING_VAULT_VALUE_TTL_MS = 30_000;
let missingVaultValues: { vault: string; expiresByName: Map<string, number> } | undefined;

export function normalizeBaseUrl(raw: unknown): string | null {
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

export async function readCatalogueConfig(db: Db): Promise<CatalogueConfig> {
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

let cachedClient: { baseUrl: string; readKey: string; island: CatalogueIslandClient } | undefined;

export async function openCatalogueIsland(db: Db): Promise<ServiceResult<{ island: CatalogueIslandClient }>> {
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
    return ok({ island: cachedClient.island });
}
