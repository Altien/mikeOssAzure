import { beforeEach, describe, expect, it, vi } from "vitest";

const secrets = vi.hoisted(() => ({ values: new Map<string, string>() }));
vi.mock("../envSecrets", () => ({
  resolveSecret: vi.fn(async (name: string) => secrets.values.get(name) ?? ""),
  resolveProviderSecret: vi.fn(async (name: string) => secrets.values.get(name) ?? ""),
  resolveVercelApiKey: vi.fn(async () => secrets.values.get("ai-gateway-api-key") ?? ""),
}));

const allowlist = vi.hoisted(() => ({ value: null as string[] | null, memberKeyModels: null as string[] | null,
  policies: {} as Record<string, "off" | "listed" | "any"> }));
vi.mock("../tenantSettings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../tenantSettings")>()),
  tenantModelAllowlist: vi.fn(async () => allowlist.value),
  getTenantSettings: vi.fn(async () => ({ member_key_models: allowlist.memberKeyModels, member_key_policies: allowlist.policies })),
}));

import { getApiKeyStatusFor, getUserApiKeyStatus, normalizeApiKeyProvider, orgKeyOwner } from "./store";
// Dev: the personal/pooled save policy is exercised alongside the store it guards.
import { saveApiKey } from "../../modules/user/user.apiKeys";
import { freezeTenancyMode, resetFrozenTenancyModeForTests } from "../tenancyMode";
import { makeFakeDb } from "../../test/helpers/fakeDb";
import { memberApiKeysFor } from "../llm/memberKeys";

function profilePreferenceDb() {
  const from = vi.fn((table: string) => {
    if (table !== "user_profiles") throw new Error(`secret-row lookup forbidden: ${table}`);
    const query: Record<string, ReturnType<typeof vi.fn>> = {};
    query.select = vi.fn(() => query);
    query.eq = vi.fn(() => query);
    query.maybeSingle = vi.fn(async () => ({ data: { provider_enabled: {} }, error: null }));
    query.single = vi.fn(async () => ({ data: { provider_enabled: {} }, error: null }));
    return query;
  });
  return { from };
}

describe("organisation provider credentials", () => {
  beforeEach(() => {
    secrets.values.clear();
    allowlist.value = null;
    allowlist.memberKeyModels = null;
    allowlist.policies = {};
  });

  describe("administrator-entered model names in organisation settings", () => {
    beforeEach(() => {
      secrets.values.set("meta-api-key", "org-key");
      secrets.values.set("meta-models", "muse-spark-1.1, muse-private");
    });

    it("shows every name when the tenant has no allowlist", async () => {
      const { settings } = await getApiKeyStatusFor(orgKeyOwner("org-1"), {} as never);
      expect(settings.meta?.models).toEqual(["muse-spark-1.1", "muse-private"]);
    });

    it("hides names outside a restricted tenant's allowlist", async () => {
      allowlist.value = ["meta/muse-spark-1.1", "muse-private", "gpt-6.1-sol"];

      const status = await getApiKeyStatusFor(orgKeyOwner("org-1"), {} as never);

      expect(status.settings.meta?.models).toEqual(["muse-spark-1.1"]);
      expect(JSON.stringify(status)).not.toContain("muse-private");
    });

    it("shows no names under an empty allowlist, and leaves an unconfigured provider empty", async () => {
      allowlist.value = [];
      expect((await getApiKeyStatusFor(orgKeyOwner("org-1"), {} as never)).settings.meta?.models).toEqual([]);

      secrets.values.delete("meta-api-key");
      const { settings } = await getApiKeyStatusFor(orgKeyOwner("org-1"), {} as never);
      expect(settings.meta ?? null).toBeNull();
    });
  });

  it("accepts supported providers without admitting arbitrary names", () => {
    for (const provider of ["claude", "gemini", "openai", "kimi", "mistral", "openrouter", "opencode-go", "vercel", "courtlistener", "azure_openai"])
      expect(normalizeApiKeyProvider(provider)).toBe(provider);
    expect(normalizeApiKeyProvider("unknown")).toBeNull();
  });

  it("reports centrally sourced providers while permitting only profile preference reads", async () => {
    secrets.values.set("openai-api-key", "organisation-openai");
    secrets.values.set("azure-openai-endpoint", "https://example.openai.azure.com/");
    secrets.values.set("azure-openai-api-key", "organisation-azure");
    const db = profilePreferenceDb();
    const status = await getUserApiKeyStatus("entra|tenant|user", db as never);
    expect(status.openai).toBe(true);
    expect(status.azure_openai).toBe(true);
    expect(status.mistral).toBe(false);
    expect(status.sources).toMatchObject({ openai: "env", azure_openai: "env", claude: null, mistral: null });
    const tables = db.from.mock.calls.map(([table]) => table);
    expect(tables).not.toContain("user_api_keys");
    expect(tables).not.toContain("org_api_keys");
  });

  it("reads direct Mistral credentials centrally without accessing secret rows", async () => {
    secrets.values.set("mistral-api-key", "organisation-mistral");
    const db = profilePreferenceDb();
    const status = await getUserApiKeyStatus("entra|tenant|user", db as never);
    expect(status.mistral).toBe(true);
    expect(status.sources).toMatchObject({ mistral: "env" });
    const tables = db.from.mock.calls.map(([table]) => table);
    expect(tables).not.toContain("user_api_keys");
    expect(tables).not.toContain("org_api_keys");
  });

  it("reports an administrator-entered provider only when complete, and never its values", async () => {
    const db = profilePreferenceDb();
    secrets.values.set("meta-api-key", "secret-meta-value");
    secrets.values.set("meta-base-url", "https://meta-proxy.example.test/v1");
    const partial = await getUserApiKeyStatus("entra|tenant|user", db as never);
    expect(partial).toMatchObject({ meta: false });
    expect(partial.sources).toMatchObject({ meta: null });

    secrets.values.set("meta-models", "muse-spark-1.1");
    const status = await getUserApiKeyStatus("entra|tenant|user", db as never);
    expect(status).toMatchObject({ meta: true });
    expect(status.sources).toMatchObject({ meta: "env" });
    const wire = JSON.stringify(status);
    for (const value of ["secret-meta-value", "meta-proxy.example.test", "muse-spark"])
      expect(wire).not.toContain(value);
  });

  it("refuses a personal provider key without writing any database row", async () => {
    const db = { from: vi.fn(() => { throw new Error("personal key write forbidden"); }) };
    const result = await saveApiKey(db as never, {
      userId: "entra|tenant|user", provider: "openai", apiKey: "personal-secret",
    });
    expect(result).toEqual({ ok: false, kind: "env_configured" });
    expect(db.from).not.toHaveBeenCalled();
  });

  it("pooled: previous model lists do not opt the provider into personal keys", async () => {
    allowlist.memberKeyModels = ["claude-sonnet-4-5"];
    freezeTenancyMode("pooled");
    try {
      const db = { from: vi.fn(() => { throw new Error("personal key write forbidden"); }) };
      const result = await saveApiKey(db as never, {
        userId: "entra|tenant|user", provider: "openai", apiKey: "personal-secret",
      });
      expect(result).toEqual({ ok: false, kind: "env_configured" });
      expect(db.from).not.toHaveBeenCalled();
    } finally {
      resetFrozenTenancyModeForTests();
      allowlist.memberKeyModels = null;
    }
  });

  it.each(["listed", "any"] as const)("single tenant: stores a key for %s mode without returning the secret", async (mode) => {
    allowlist.policies = { openai: mode };
    vi.stubEnv("USER_API_KEYS_ENCRYPTION_KEY", "b".repeat(64));
    const { db, calls } = makeFakeDb(({ table, op }) => {
      if (table === "user_profiles") return { data: { provider_enabled: {} } };
      if (table === "user_api_keys" && op === "select") return { data: [{ provider: "openai" }] };
      return { data: null };
    });
    try {
      const secret = "private-user-credential";
      const result = await saveApiKey(db as never, { userId: "member-1", provider: "openai", apiKey: secret });
      expect(result).toMatchObject({ ok: true, status: { pooledKeys: { openai: { memberKeyPolicy: mode, memberKeySet: true } } } });
      expect(calls.find(({ op }) => op === "upsert")?.payload).toMatchObject({ provider: "openai", encrypted_key: expect.any(String) });
      expect(JSON.stringify(calls)).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain(secret);
    } finally { vi.unstubAllEnvs(); }
  });

  it("checks the current policy when deciding whether to use the member key", async () => {
    const keys = { memberKeys: { openai: "personal-key" }, memberModelSelections: { openai: ["gpt-6-luna", "gpt-6-astra"] } };
    allowlist.memberKeyModels = ["gpt-6-luna"];
    allowlist.policies = { openai: "listed" };
    expect(await memberApiKeysFor("gpt-6-luna", keys)).toMatchObject({ openai: "personal-key" });
    expect(await memberApiKeysFor("gpt-6-astra", keys)).toBeUndefined();
    allowlist.policies.openai = "any";
    expect(await memberApiKeysFor("gpt-6-astra", keys)).toMatchObject({ openai: "personal-key" });
    expect(await memberApiKeysFor("openai/never-selected", keys)).toBeUndefined();
    allowlist.policies.openai = "off";
    expect(await memberApiKeysFor("gpt-6-luna", keys)).toBeUndefined();
    await expect(memberApiKeysFor("gpt-6-luna", keys, { failOnPolicyChange: true }))
      .rejects.toThrow("Your organisation changed which models you can use with your key.");
  });
});

describe("the Vercel AI Gateway", () => {
    const envVars = [
        "AI_GATEWAY_API_KEY",
        "VERCEL_AI_GATEWAY_API_KEY",
        "MIKE_DESKTOP_BACKEND",
        "USER_API_KEYS_ENCRYPTION_SECRET",
    ];

    beforeEach(() => {
        for (const v of envVars) delete process.env[v];
        process.env.USER_API_KEYS_ENCRYPTION_SECRET = "test-secret";
        process.env.AI_GATEWAY_API_KEY = "env-gateway-key";
    });

    afterEach(() => {
        for (const v of envVars) delete process.env[v];
    });

    /** A saved Vercel key, written as the web saves one. */
    async function withSavedKey() {
        const rows: Record<string, unknown>[] = [];
        const db = {
            from: (table: string) => table === CONNECTIONS ? noConnection : ({
                upsert: async (row: Record<string, unknown>) => {
                    rows.push(row);
                    return { error: null };
                },
                select: () => ({ eq: async () => ({ data: rows, error: null }) }),
            }),
        } as never;
        await saveUserApiKey("user-1", "vercel", "saved-gateway-key", db);
        return db;
    }

    it("is not offered on the desktop, whether its key is the environment's or saved", async () => {
        const db = await withSavedKey();
        process.env.MIKE_DESKTOP_BACKEND = "1";

        expect(normalizeApiKeyProvider("vercel")).toBeNull();
        expect(hasEnvApiKey("vercel")).toBe(false);
        const keys = await getUserApiKeys("user-1", db);
        expect(keys.vercel).toBeNull();
        expect(keys.keySources).not.toHaveProperty("vercel");
        const status = await getUserApiKeyStatus("user-1", db);
        expect(status).toMatchObject({ vercel: false, sources: { vercel: null } });
        expect(status.enabled).not.toHaveProperty("vercel");
        expect(status.providers).not.toContain("vercel");
        expect(status.providers).toEqual(expect.arrayContaining(["openai", "openrouter", "bedrock"]));
    });

    it("stays offered on the web, on either key", async () => {
        const db = await withSavedKey();

        expect(normalizeApiKeyProvider("vercel")).toBe("vercel");
        expect(hasEnvApiKey("vercel")).toBe(true);
        await expect(getUserApiKeys("user-1", db)).resolves.toMatchObject({
            vercel: "saved-gateway-key",
            keySources: { vercel: "user" },
        });
        const status = await getUserApiKeyStatus("user-1", db);
        expect(status).toMatchObject({ vercel: true, sources: { vercel: "user" } });
        expect(status).not.toHaveProperty("providers");
    });
});
