/**
 * The AI SDK adapters: a Mike model id and keys become the model and
 * settings streamAiSdk and completeAiSdkText run on. providers.ts loads this
 * module only for a request on the AI SDK layer, so the desktop app's Pi
 * layer never loads it, nor the AI SDK.
 */
import type { AiSdkAdapterConfig } from "./aiSdk";
import {
  azureClientTarget,
  azureCredentials,
  azureFoundryCredentials,
  bedrockCredentials,
  bedrockServiceUrl,
  customEndpointCredentials,
  CUSTOM_ENDPOINT_URL_LABEL,
  vertexCredentials,
} from "./cloudProviders";
import { isBlockedDestinationError } from "../blockedDestination";
import { guardedFetch } from "../mcp/client";
import { log, tpl } from "../log";
import { UserFacingError } from "../safeError";
import { ProviderConfigurationError, type ProviderKeySource } from "./providerErrors";
import {
  configuredModelKeySource,
  configuredModelOrThrow,
  keySourceFor,
  openCodeGoBaseUrl,
  openRouterBaseUrl,
  ROUTER_LABELS,
  type RouterProvider,
  unsupportedOpenCodeGoModel,
  usableProviderFor,
  vercelGatewayBaseUrl,
} from "./providerConfig";
import {
  accountModelPrefix,
  azureDeploymentName,
  azureFoundryDeploymentName,
  bedrockModelId,
  bedrockModelSupportsCachePoint,
  customEndpointModelId,
  isAzureFoundryClaudeDeployment,
  isOpenCodeGoChatCompletionsModel,
  isOpenCodeGoMessagesModel,
  openCodeGoModelId,
  openRouterModelId,
  vercelModelId,
  vertexModelId,
  vertexModelProtocol,
  xaiModelId,
} from "./models";
import { apiKeyForConfiguredModel, configuredModelRequiresApiKey, tolerateTextToolCalls } from "./registry";
import { MANAGED_PROVIDERS, resolveManagedModel } from "./managedProviders";
import { HOSTED_COMPATIBLE_PROVIDERS, isHostedCompatibleProvider } from "./hostedCompatible";
import { tenantSuppliesProvider } from "../tenantSettings";
import { resolveSecret, resolveProviderSecret, resolveVercelApiKey } from "../envSecrets";
import type { Provider, UserApiKeys } from "./types";
import { vertexAuthClient } from "./vertexAuth";
import { providerDataRetentionAllowed } from "../runtimeConfig";

const OPENROUTER_BASE_URL = openRouterBaseUrl();
const OPENCODE_GO_BASE_URL = openCodeGoBaseUrl();
const VERCEL_GATEWAY_BASE_URL = vercelGatewayBaseUrl();

const aiSdkLayer = () => import("./aiSdk.js");

const aiSdkFetch: typeof fetch = async (input, init) =>
  (await aiSdkLayer()).aiSdkFetch(input, init);

const CUSTOM_ENDPOINT_BLOCKED_MESSAGE =
  "Your OpenAI-compatible endpoint's base URL does not resolve to a public address. Update it in Model Providers or select another model.";

async function customEndpointFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  blockedMessage = CUSTOM_ENDPOINT_BLOCKED_MESSAGE,
): Promise<Response> {
  const { aiSdkFetch } = await aiSdkLayer();
  try {
    return await aiSdkFetch(input, init, (url, options) =>
      guardedFetch(url, options, { label: CUSTOM_ENDPOINT_URL_LABEL }),
    );
  } catch (error) {
    // The base URL passed the save-time checks but now resolves to a
    // private or metadata address. That is the user's configuration to fix,
    // so say so instead of surfacing an internal error (or retrying it as a
    // network failure).
    if (isBlockedDestinationError(error)) {
      throw new UserFacingError(blockedMessage, {
        cause: error,
      });
    }
    throw error;
  }
}

/**
 * A provider with no key (upstream 2ada45fb). The user is told who can fix
 * it; the Key Vault secret that would fix it is the operator's configuration,
 * so it goes to the server log, never into a message every user can read.
 * Dev divergence: credentials are organisation-managed (no Bring Your Own
 * Keys page), so the remedy names the administrator, not Settings.
 * The web adapters below use these async Key Vault-first helpers; the Pi
 * targets use providerConfig.ts's synchronous environment helpers.
 */
function keyNotConfigured(label: string, operatorHint: string): UserFacingError {
  log.warn(tpl`[llm] ${label} API key is not configured. ${operatorHint}`);
  return new ProviderConfigurationError(
    `${label} is not configured for this organisation. Ask an administrator to configure it in /install.`,
  );
}

async function requiredKey(label: string, secretName: string, override?: string | null): Promise<string> {
  const aliases = secretName === "anthropic-api-key" ? ["claude-api-key"] : [];
  const key = override?.trim() || await resolveProviderSecret(secretName, aliases);
  if (!key) throw keyNotConfigured(label, `Set the ${secretName} Key Vault secret in /install.`);
  return key;
}

function routerUserKey(
  provider: RouterProvider,
  apiKeys?: UserApiKeys,
): string | null | undefined {
  if (provider === "vercel") return apiKeys?.vercel;
  if (provider === "opencode-go") return apiKeys?.["opencode-go"];
  return apiKeys?.openrouter;
}

async function routerKey(provider: RouterProvider, apiKeys?: UserApiKeys): Promise<string> {
  const key = routerUserKey(provider, apiKeys)?.trim() ||
    (provider === "vercel" ? await resolveVercelApiKey() :
      provider === "openrouter" ? await resolveProviderSecret("openrouter-api-key") :
      await resolveProviderSecret("opencode-api-key"));
  if (!key) {
    throw keyNotConfigured(ROUTER_LABELS[provider], "Set the provider Key Vault secret in /install.");
  }
  return key;
}

async function withLocalModelTolerance(
  model: Exclude<AiSdkAdapterConfig["model"], string>,
): Promise<AiSdkAdapterConfig["model"]> {
  const [{ wrapLanguageModel }, { localModelToleranceMiddleware }] = await Promise.all([
    import("ai"),
    import("./localModelMiddleware.js"),
  ]);
  return wrapLanguageModel({ model, middleware: localModelToleranceMiddleware() });
}

/**
 * Per-request settings asking a provider not to keep, or train on, what Mike
 * sends it: lawyers' prompts and document text. Only providers whose API has
 * such a request field are listed; for the others (Anthropic, Gemini,
 * Vertex, Bedrock, Mistral) retention is set by the account's terms, not by
 * the request. LLM_PROVIDER_DATA_RETENTION=allow sends none of these.
 *
 * - OpenAI, Azure OpenAI and xAI Responses APIs store every response unless
 *   told not to. With store=false the SDKs ask for reasoning encrypted and
 *   hand it back inline on the next tool step instead of by stored id.
 * - OpenRouter routes only to upstreams that do not collect user data, and
 *   the Vercel AI Gateway only to providers that do not train on prompts;
 *   either can leave a model with no eligible upstream.
 */
const NO_RETENTION_OPTIONS: Partial<
  Record<Provider, AiSdkAdapterConfig["requestProviderOptions"]>
> = {
  openai: { openai: { store: false } },
  azure: { azure: { store: false } },
  xai: { xai: { store: false } },
  openrouter: { openrouter: { provider: { data_collection: "deny" } } },
  vercel: { gateway: { disallowPromptTraining: true } },
};

function noRetentionOptions(
  provider: Provider,
): AiSdkAdapterConfig["requestProviderOptions"] {
  return providerDataRetentionAllowed()
    ? undefined
    : NO_RETENTION_OPTIONS[provider];
}

async function createAnthropicAdapter(args: {
  provider: Extract<Provider, "claude" | "opencode-go" | "azure-foundry">;
  label: string;
  model: string;
  apiKey: string;
  keySource: ProviderKeySource;
  baseURL?: string;
  supportsReasoning: boolean;
}): Promise<AiSdkAdapterConfig> {
  const { createAnthropic } = await import("@ai-sdk/anthropic");
  const anthropic = createAnthropic({
    apiKey: args.apiKey,
    baseURL: args.baseURL,
    name: `${args.provider}.messages`,
    fetch: aiSdkFetch,
  });
  return {
    provider: args.provider,
    label: args.label,
    model: anthropic(args.model),
    modelId: args.model,
    anthropicCachePoint: true,
    keySource: args.keySource,
    supportsReasoning: args.supportsReasoning,
    // Only Anthropic itself runs the search; compatible gateways do not.
    ...(args.provider === "claude"
      ? {
          webSearchTool: ({ maxUses }: { maxUses: number }) =>
            anthropic.tools.webSearch_20250305({ maxUses }),
        }
      : {}),
  };
}

async function createRouterAdapter(
  provider: RouterProvider,
  model: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  if (provider === "opencode-go" && !isOpenCodeGoChatCompletionsModel(model)) {
    throw unsupportedOpenCodeGoModel(model);
  }
  const key = await routerKey(provider, apiKeys);
  const keySource = keySourceFor(apiKeys, provider);

  if (provider === "openrouter") {
    const { createOpenRouter } = await import("@openrouter/ai-sdk-provider");
    const openrouter = createOpenRouter({
      apiKey: key,
      baseURL: keySource === "user" ? "https://openrouter.ai/api/v1" : OPENROUTER_BASE_URL,
      compatibility: "strict",
      appName: "Mike",
      appUrl: process.env.FRONTEND_URL,
      fetch: aiSdkFetch,
    });
    return {
      provider,
      label: ROUTER_LABELS[provider],
      model: openrouter.chat(openRouterModelId(model)),
      modelId: model,
      keySource,
    };
  }

  if (provider === "vercel") {
    const { createGateway } = await import("ai");
    const gateway = createGateway({
      apiKey: key,
      ...(keySource !== "user" && VERCEL_GATEWAY_BASE_URL ? { baseURL: VERCEL_GATEWAY_BASE_URL } : {}),
      fetch: aiSdkFetch,
    });
    return {
      provider,
      label: ROUTER_LABELS[provider],
      model: gateway.chat(vercelModelId(model)),
      modelId: model,
      keySource,
    };
  }

  const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
  const openCodeGo = createOpenAICompatible({
    name: "opencodeGo",
    apiKey: key,
    baseURL: keySource === "user" ? "https://opencode.ai/zen/go/v1" : OPENCODE_GO_BASE_URL,
    // Usage ledger (issue 015): ask for the final usage chunk when streaming.
    includeUsage: true,
    fetch: aiSdkFetch,
  });
  return {
    provider,
    label: ROUTER_LABELS[provider],
    model: openCodeGo(openCodeGoModelId(model)),
    modelId: model,
    keySource,
    supportsReasoning: false,
  };
}

async function createBedrockAdapter(
  model: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  const credentials = await bedrockCredentials(apiKeys);
  if (!credentials) {
    throw keyNotConfigured(
      "Amazon Bedrock",
      "Set AWS_BEARER_TOKEN_BEDROCK and BEDROCK_AWS_REGION, or the user adds a key and region.",
    );
  }
  const { createAmazonBedrock } = await import("@ai-sdk/amazon-bedrock");
  // An explicit apiKey makes the SDK use bearer auth and never fall back to
  // ambient AWS credentials (which a deployment may hold for S3 storage).
  const bedrock = createAmazonBedrock({
    apiKey: credentials.apiKey,
    region: credentials.region,
    // Explicit, or the SDK prefers AWS_ENDPOINT_URL_BEDROCK_RUNTIME /
    // AWS_ENDPOINT_URL from the environment and sends the key there.
    baseURL: bedrockServiceUrl("bedrock-runtime", credentials.region),
    fetch: aiSdkFetch,
  });
  const upstreamId = bedrockModelId(model);
  const isClaude = bedrockModelSupportsCachePoint(upstreamId);
  return {
    provider: "bedrock",
    label: "Amazon Bedrock",
    model: bedrock(upstreamId),
    modelId: model,
    keySource: keySourceFor(apiKeys, "bedrock"),
    bedrockCachePoint: isClaude,
    ...(isClaude
      ? { defaultMaxOutputTokens: await bedrockClaudeMaxOutputTokens(upstreamId) }
      : {}),
  };
}

/**
 * The output ceiling @ai-sdk/anthropic gives the same Claude model when it is
 * called directly (or on Vertex or Foundry): the model's own maximum, read
 * from the capability table both SDKs share (@ai-sdk/amazon-bedrock imports
 * it from @ai-sdk/anthropic/internal too). Without it Bedrock applies its own
 * small server default, which thinking also has to fit in.
 *
 * Budget-thinking models (older Claude, e.g. Haiku 4.5) are the exception
 * when reasoning is on: the Bedrock SDK adds the thinking budget ON TOP of
 * maxTokens, so sending the full cap would ask for more than the model
 * allows. Those keep the SDK's own budget + 4,096.
 */
export async function bedrockClaudeMaxOutputTokens(
  upstreamId: string,
): Promise<NonNullable<AiSdkAdapterConfig["defaultMaxOutputTokens"]>> {
  const { getModelCapabilities } = await import("@ai-sdk/anthropic/internal");
  const { maxOutputTokens, supportsAdaptiveThinking } =
    getModelCapabilities(upstreamId);
  return (reasoning) =>
    supportsAdaptiveThinking || !reasoning || reasoning === "none"
      ? maxOutputTokens
      : undefined;
}

async function createAzureAdapter(
  model: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  const credentials = await azureCredentials(apiKeys);
  if (!credentials) {
    throw keyNotConfigured(
      "Azure OpenAI",
      "Set AZURE_API_KEY and AZURE_OPENAI_ENDPOINT, or the user adds a key and endpoint.",
    );
  }
  const { createAzure } = await import("@ai-sdk/azure");
  const azure = createAzure({
    apiKey: credentials.apiKey,
    ...azureClientTarget(credentials.endpoint),
    fetch: aiSdkFetch,
  });
  return {
    provider: "azure",
    label: "Azure OpenAI",
    // The deployment name doubles as the model id the SDK uses to infer
    // reasoning support, so deployments named after their model ("gpt-6.1-sol")
    // get reasoning controls and arbitrary names run without them.
    model: azure.responses(azureDeploymentName(model)),
    modelId: model,
    keySource: keySourceFor(apiKeys, "azure"),
    courtlistenerCitationReminder: true,
  };
}

async function createAzureFoundryAdapter(
  model: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  const credentials = await azureFoundryCredentials(apiKeys);
  if (!credentials) {
    throw keyNotConfigured(
      "Azure AI Foundry",
      "Set AZURE_FOUNDRY_API_KEY and AZURE_FOUNDRY_ENDPOINT, or the user adds a key and endpoint.",
    );
  }
  const deployment = azureFoundryDeploymentName(model);
  const keySource = keySourceFor(apiKeys, "azure-foundry");
  if (isAzureFoundryClaudeDeployment(model)) {
    return createAnthropicAdapter({
      provider: "azure-foundry",
      label: "Azure AI Foundry",
      model: deployment,
      apiKey: credentials.apiKey,
      keySource,
      baseURL: `${credentials.endpoint}/anthropic/v1`,
      supportsReasoning: true,
    });
  }
  const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
  const foundry = createOpenAICompatible({
    name: "azureFoundry",
    apiKey: credentials.apiKey,
    // The v1 endpoint takes the key as a bearer token or as Azure's own
    // header; sending both covers resources that only accept one.
    headers: { "api-key": credentials.apiKey },
    baseURL: `${credentials.endpoint}/openai/v1`,
    // Usage ledger (issue 015): ask for the final usage chunk when streaming.
    includeUsage: true,
    fetch: aiSdkFetch,
  });
  return {
    provider: "azure-foundry",
    label: "Azure AI Foundry",
    model: foundry(deployment),
    modelId: model,
    keySource,
    supportsReasoning: false,
  };
}

async function createVertexAdapter(
  model: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  const credentials = await vertexCredentials(apiKeys);
  if (!credentials) {
    throw new Error(
      "Google Vertex AI credentials are not configured. Set GOOGLE_VERTEX_CREDENTIALS_JSON and GOOGLE_VERTEX_LOCATION or add a user Vertex AI service-account key and location.",
    );
  }
  // A ready-made auth client keeps google-auth-library from ever looking for
  // ambient credentials (a deployment may hold its own for storage).
  const settings = {
    project: credentials.project,
    location: credentials.location,
    googleAuthOptions: { authClient: await vertexAuthClient(credentials) },
    fetch: aiSdkFetch,
  };
  const upstreamId = vertexModelId(model);
  const base = {
    provider: "vertex" as const,
    label: "Google Vertex AI",
    modelId: model,
    keySource: keySourceFor(apiKeys, "vertex"),
  };
  const protocol = vertexModelProtocol(model);
  if (protocol === "anthropic") {
    const { createVertexAnthropic } = await import(
      "@ai-sdk/google-vertex/anthropic"
    );
    return { ...base, model: createVertexAnthropic(settings)(upstreamId) };
  }
  if (protocol === "maas") {
    const { createVertexMaas } = await import("@ai-sdk/google-vertex/maas");
    return {
      ...base,
      model: createVertexMaas(settings)(upstreamId),
      supportsReasoning: false,
    };
  }
  const { createVertex } = await import("@ai-sdk/google-vertex");
  // An explicit empty apiKey stops the SDK from switching to express mode on
  // a GOOGLE_VERTEX_API_KEY in the environment, which would bypass the
  // service account chosen above.
  const vertex = createVertex({ ...settings, apiKey: "" });
  return { ...base, model: vertex(upstreamId) };
}

async function createCustomEndpointAdapter(
  model: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  const credentials = await customEndpointCredentials(apiKeys);
  if (!credentials) {
    throw new ProviderConfigurationError(
      "OpenAI-compatible endpoint is not configured. Add an API key and base URL in Settings → API Keys.",
    );
  }
  const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
  const client = createOpenAICompatible({
    name: "custom",
    apiKey: credentials.apiKey,
    baseURL: credentials.baseUrl,
    // Usage ledger (issue 015): ask for the final usage chunk when streaming.
    includeUsage: true,
    fetch: customEndpointFetch,
  });
  return {
    provider: "custom",
    label: "OpenAI-compatible endpoint",
    model: client(customEndpointModelId(model)),
    modelId: model,
    // Custom endpoints may belong to the user or their organization.
    keySource: keySourceFor(apiKeys, "custom"),
    supportsReasoning: false,
  };
}

const MANAGED_ENDPOINT_BLOCKED_MESSAGE =
  "This provider's base URL does not resolve to a public address. Ask an administrator to correct it, or select another model.";

/**
 * Organisation settings only: these providers never take a personal key.
 *
 * A BYO tenant's address is its own input to a shared stamp, so it gets the same
 * egress guard as a custom endpoint. Everywhere else the address comes from the
 * deployment's administrator, who may legitimately name a private gateway.
 */
async function createManagedAdapter(model: string): Promise<AiSdkAdapterConfig> {
  const resolved = await resolveManagedModel(model);
  if (!resolved.ok) throw new ProviderConfigurationError(resolved.detail);
  const guarded = await tenantSuppliesProvider(resolved.provider);
  const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
  const client = createOpenAICompatible({
    name: resolved.provider,
    apiKey: resolved.apiKey,
    baseURL: resolved.baseUrl,
    // Usage ledger (issue 015): ask for the final usage chunk when streaming.
    includeUsage: true,
    fetch: guarded
      ? (input, init) => customEndpointFetch(input, init, MANAGED_ENDPOINT_BLOCKED_MESSAGE)
      : aiSdkFetch,
  });
  return {
    provider: resolved.provider,
    label: MANAGED_PROVIDERS[resolved.provider].label,
    model: client(resolved.upstreamModel),
    modelId: model,
    supportsReasoning: false,
  };
}

async function createConfiguredAdapter(
  id: string,
  apiKeys?: UserApiKeys,
): Promise<AiSdkAdapterConfig> {
  const configured = configuredModelOrThrow(id, apiKeys);
  const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
  const apiKey = await apiKeyForConfiguredModel(configured, apiKeys);
  if (configuredModelRequiresApiKey(configured) && !apiKey) {
    throw new ProviderConfigurationError(`${configured.label || configured.id} is not configured for this organisation. Ask an administrator to set its credential in /install.`);
  }
  const client = createOpenAICompatible({
    name: configured.id,
    baseURL: configured.baseUrl,
    // Omit Authorization entirely for endpoints declared without auth.
    ...(apiKey ? { apiKey } : {}),
    // Usage ledger (issue 015): ask for the final usage chunk when streaming.
    includeUsage: true,
    ...(configured.maxTokensField === "max_completion_tokens"
      ? {
          transformRequestBody: (body: Record<string, unknown>) => {
            const { max_tokens: maxTokens, ...rest } = body;
            return maxTokens === undefined
              ? rest
              : { ...rest, max_completion_tokens: maxTokens };
          },
        }
      : {}),
    fetch: aiSdkFetch,
  });
  const base = client(configured.apiModel ?? configured.id);
  return {
    provider: "openai-compatible",
    label: configured.label || configured.id,
    model: tolerateTextToolCalls(configured) ? await withLocalModelTolerance(base) : base,
    modelId: configured.id,
    keySource: configuredModelKeySource(configured, apiKeys),
    supportsReasoning: false,
    replayReasoning: configured.replayReasoning === true,
  };
}

const DEFAULT_AZURE_API_VERSION = "2024-10-21";

// Azure deployment names are arbitrary and cannot be used to infer GPT family.
// Keep the existing Chat Completions token field even for an alias such as
// "production", which the generic OpenAI provider would treat as non-reasoning.
async function azureSdkFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  if (typeof init?.body !== "string") return aiSdkFetch(input, init);
  const body = JSON.parse(init.body) as Record<string, unknown>;
  if (body.max_tokens !== undefined) {
    body.max_completion_tokens ??= body.max_tokens;
    delete body.max_tokens;
  }
  return aiSdkFetch(input, { ...init, body: JSON.stringify(body) });
}

function azureDeployment(model: string, settings?: UserApiKeys["azureOpenai"]): string {
  const requested = model.startsWith("aoai:") ? model.slice(5).trim() : "";
  const deployment = requested && requested !== "default" ? requested :
    settings?.deployment?.trim() || process.env.AZURE_OPENAI_DEPLOYMENT?.trim();
  if (!deployment) throw new ProviderConfigurationError("Azure OpenAI deployment missing. Pick a specific deployment or configure the organisation connection through /install.");
  return deployment;
}

async function createLegacyAzureAdapter(model: string, apiKeys?: UserApiKeys): Promise<AiSdkAdapterConfig> {
  const settings = apiKeys?.azureOpenai;
  const endpoint = settings?.endpoint?.trim() || await resolveSecret("azure-openai-endpoint");
  const apiKey = settings?.apiKey?.trim() || await resolveSecret("azure-openai-api-key");
  const apiVersion = settings?.apiVersion?.trim() || await resolveSecret("azure-openai-api-version") || DEFAULT_AZURE_API_VERSION;
  if (!endpoint || !apiKey) throw new ProviderConfigurationError("Azure OpenAI is not configured for this organisation. Ask an administrator to set its endpoint and API key in /install.");
  const deployment = azureDeployment(model, settings ?? { endpoint, deployment: await resolveSecret("azure-openai-deployment") });
  const { createAzure } = await import("@ai-sdk/azure");
  const azure = createAzure({
    baseURL: `${endpoint.replace(/\/+$/, "").replace(/\/openai$/, "")}/openai`,
    apiKey,
    apiVersion,
    useDeploymentBasedUrls: true,
    fetch: azureSdkFetch,
  });
  return { provider: "azureOpenai", label: "Azure OpenAI", model: azure.chat(deployment), modelId: model };
}

export async function createProviderAdapter(
  model: string,
  apiKeys?: UserApiKeys,
  nativeWebSearch = false,
): Promise<AiSdkAdapterConfig> {
  const adapter = await buildProviderAdapter(model, apiKeys, nativeWebSearch);
  const requestProviderOptions = noRetentionOptions(adapter.provider);
  return requestProviderOptions ? { ...adapter, requestProviderOptions } : adapter;
}

async function buildProviderAdapter(
  model: string,
  apiKeys?: UserApiKeys,
  nativeWebSearch = false,
): Promise<AiSdkAdapterConfig> {
  const provider = usableProviderFor(model, apiKeys);
  const accountPrefix = accountModelPrefix(model);
  const directModelId = accountPrefix === provider ? model.slice(provider.length + 1) : model;

  if (provider === "claude") {
    return createAnthropicAdapter({
      provider,
      label: "Claude",
      model: directModelId,
      apiKey: await requiredKey("Anthropic", "anthropic-api-key", apiKeys?.claude),
      keySource: keySourceFor(apiKeys, "claude"),
      supportsReasoning: true,
    });
  }

  if (provider === "gemini") {
    const { createGoogleGenerativeAI } = await import("@ai-sdk/google");
    const google = createGoogleGenerativeAI({
      apiKey: await requiredKey("Gemini", "gemini-api-key", apiKeys?.gemini),
      fetch: aiSdkFetch,
    });
    return {
      provider,
      label: "Gemini",
      model: google(directModelId),
      modelId: model,
      keySource: keySourceFor(apiKeys, "gemini"),
    };
  }

  if (provider === "openai") {
    const { createOpenAI } = await import("@ai-sdk/openai");
    const openai = createOpenAI({
      apiKey: await requiredKey("OpenAI", "openai-api-key", apiKeys?.openai),
      baseURL: keySourceFor(apiKeys, "openai") === "user" ? undefined : (await resolveSecret("openai-base-url")) || undefined,
      fetch: aiSdkFetch,
    });
    return {
      provider,
      label: "OpenAI",
      model: nativeWebSearch || process.env.OPENAI_API_MODE?.trim().toLowerCase() === "responses" ? openai.responses(directModelId) : openai.chat(directModelId),
      modelId: model,
      keySource: keySourceFor(apiKeys, "openai"),
      courtlistenerCitationReminder: true,
      webSearchTool: () => openai.tools.webSearch({}) as unknown as ReturnType<NonNullable<AiSdkAdapterConfig["webSearchTool"]>>,
    };
  }

  if (provider === "mistral") {
    const { createMistral } = await import("@ai-sdk/mistral");
    const mistral = createMistral({
      apiKey: await requiredKey("Mistral", "mistral-api-key", apiKeys?.mistral),
      fetch: aiSdkFetch,
    });
    return {
      provider,
      label: "Mistral",
      model: mistral(directModelId),
      modelId: model,
      keySource: keySourceFor(apiKeys, "mistral"),
    };
  }

  if (provider === "openrouter" || provider === "vercel") {
    return createRouterAdapter(provider, model, apiKeys);
  }

  if (provider === "opencode-go") {
    if (isOpenCodeGoMessagesModel(model)) {
      return createAnthropicAdapter({
        provider,
        label: "OpenCode Go",
        model: openCodeGoModelId(model),
        apiKey: await routerKey(provider, apiKeys),
        keySource: keySourceFor(apiKeys, provider),
        baseURL: keySourceFor(apiKeys, provider) === "user" ? "https://opencode.ai/zen/go/v1" : OPENCODE_GO_BASE_URL,
        supportsReasoning: false,
      });
    }
    return createRouterAdapter(provider, model, apiKeys);
  }

  if (provider === "kimi") {
    const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
    const kimi = createOpenAICompatible({
      name: "kimi",
      baseURL: "https://api.moonshot.ai/v1",
      apiKey: await requiredKey("Kimi", "moonshot-api-key", apiKeys?.kimi),
      // Usage ledger (issue 015): ask for the final usage chunk when streaming.
      includeUsage: true,
      fetch: aiSdkFetch,
    });
    return { provider, label: "Kimi K3", model: kimi(directModelId), modelId: model, keySource: keySourceFor(apiKeys, "kimi") };
  }
  if (provider === "azureOpenai") return createLegacyAzureAdapter(model, apiKeys);
  if (provider === "bedrock") return createBedrockAdapter(model, apiKeys);
  if (provider === "azure") return createAzureAdapter(model, apiKeys);
  if (provider === "azure-foundry") {
    return createAzureFoundryAdapter(model, apiKeys);
  }
  if (provider === "vertex") return createVertexAdapter(model, apiKeys);
  if (provider === "custom") return createCustomEndpointAdapter(model, apiKeys);
  if (provider === "meta") return createManagedAdapter(model);

  if (provider === "xai") {
    const { createXai } = await import("@ai-sdk/xai");
    const xai = createXai({
      apiKey: await requiredKey("xAI", "xai-api-key", apiKeys?.xai),
      fetch: aiSdkFetch,
    });
    return {
      provider,
      label: "xAI",
      model: xai(xaiModelId(model)),
      modelId: model,
      keySource: keySourceFor(apiKeys, "xai"),
    };
  }

  if (isHostedCompatibleProvider(provider)) {
    const { label, baseUrl, keySecret } = HOSTED_COMPATIBLE_PROVIDERS[provider];
    const { createOpenAICompatible } = await import("@ai-sdk/openai-compatible");
    const client = createOpenAICompatible({
      name: provider,
      apiKey: await requiredKey(label, keySecret, apiKeys?.[provider]),
      baseURL: baseUrl,
      // Usage ledger (issue 015): ask for the final usage chunk when streaming.
      includeUsage: true,
      fetch: aiSdkFetch,
    });
    return {
      provider,
      label,
      model: client(model.slice(provider.length + 1)),
      modelId: model,
      keySource: keySourceFor(apiKeys, provider),
      supportsReasoning: false,
    };
  }

  if (provider === "openai-compatible") {
    return createConfiguredAdapter(model, apiKeys);
  }
  // Dev divergence (sync-log: c7506bff): dev has no Ollama provider
  // (models.ts removed it); upstream's fallback Ollama adapter is not taken.
  throw new Error(`Unsupported provider for model ${model}`);
}
