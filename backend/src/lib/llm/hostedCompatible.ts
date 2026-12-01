// Dev divergence: hosted providers that speak OpenAI Chat Completions at a
// fixed address and take one API key. They behave like xAI: a live catalog
// read with the key, a saved per-user or per-organization model selection,
// and model ids `<provider>/<model name>`.

export type HostedCompatibleProvider = "zai" | "deepseek" | "cohere";

type Definition = {
    label: string;
    /** Where `/chat/completions` (and, unless listUrl says otherwise, `/models`) sit. */
    baseUrl: string;
    /** The organisation Key Vault secret, named in configuration errors. */
    keySecret: string;
    /** A model list outside baseUrl, with its own response shape. */
    listUrl?: string;
};

export const HOSTED_COMPATIBLE_PROVIDERS: Record<HostedCompatibleProvider, Definition> = {
    // General API endpoint (docs.z.ai). GLM Coding Plan keys need the coding endpoint and are not supported here.
    zai: { label: "Z.ai", baseUrl: "https://api.z.ai/api/paas/v4", keySecret: "zai-api-key" },
    // The same api.deepseek.com key serves Mike's DeepSeek web search, so it shares that secret.
    deepseek: { label: "DeepSeek", baseUrl: "https://api.deepseek.com", keySecret: "deepseek-search-api-key" },
    // Compatibility API (docs.cohere.com/docs/compatibility-api); its model list lives on the native API.
    cohere: {
        label: "Cohere",
        baseUrl: "https://api.cohere.ai/compatibility/v1",
        keySecret: "cohere-api-key",
        listUrl: "https://api.cohere.com/v1/models?endpoint=chat&page_size=1000",
    },
};

export function isHostedCompatibleProvider(value: string): value is HostedCompatibleProvider {
    return Object.hasOwn(HOSTED_COMPATIBLE_PROVIDERS, value);
}
