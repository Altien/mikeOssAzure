// Shared types for the LLM provider adapter.
// Callers always speak OpenAI-style tools + { role, content } messages; each
// provider translates internally.

import type { WebSource } from "@mike/contracts";

export type Provider =
    | "claude"
    | "gemini"
    | "openai"
    | "kimi"
    | "azureOpenai"
    | "mistral"
    | "openai-compatible"
    | "openrouter"
    | "opencode-go"
    | "vercel"
    | "bedrock"
    | "azure"
    | "azure-foundry"
    | "vertex"
    | "xai"
    | "custom"
    | "zai"
    | "deepseek"
    | "cohere"
    | "meta"
;

export const REASONING_LEVELS = [
    "none",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
] as const;

export type ReasoningLevel = (typeof REASONING_LEVELS)[number];

export type OpenAIToolSchema = {
    type: "function";
    function: {
        name: string;
        description: string;
        parameters: Record<string, unknown>;
    };
};

export type LlmMessage = {
    role: "user" | "assistant";
    content: string;
    /**
     * The reasoning this assistant turn produced, as persisted. Only sent
     * upstream to a configured model declared with `replayReasoning`.
     */
    reasoning?: string;
};

export type NormalizedToolCall = {
    id: string;
    name: string;
    input: Record<string, unknown>;
    /** The SDK could not parse or validate the input, so it never runs. */
    invalid?: true;
};

export type NormalizedToolResult = {
    tool_use_id: string;
    content: string;
};

export type StreamCallbacks = {
    /** Meaningful provider output, even when the consumer buffers it. */
    onActivity?: () => void;
    onReasoningDelta?: (text: string) => void;
    onReasoningBlockEnd?: () => void;
    onContentDelta?: (text: string) => void;
    /** Server-authored terminal warning, outside any hidden model citation block. */
    onStopNotice?: (text: string) => void;
    /**
     * The model began writing a tool call: its name is known, its arguments
     * are still streaming. Not every provider reports this; `onToolCallStart`
     * always follows with the same id once the call is complete.
     */
    onToolInputStart?: (call: { id: string; name: string }) => void;
    onToolCallStart?: (call: NormalizedToolCall) => void;
    onWebSearch?: (event: ProviderWebSearchEvent) => void;
    /** Skipped when the provider reports no usage. */
    /**
     * Each step's tokens. `finishReason` is the step's own, or "follow-up"
     * for the step a `followUp` runs after the finished answer.
     */
    onUsage?: (usage: TokenUsage, finishReason: string) => void;
};

export type TokenUsage = {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
};

export type ProviderWebSearchEvent =
    | { kind: "search_started"; id: string; query?: string }
    | {
          kind: "search_finished";
          id: string;
          query?: string;
          results: WebSource[];
          failed: boolean;
      }
    | { kind: "cited_source"; source: WebSource }
    /** The provider refused the search tool, so the turn ran without it. */
    | { kind: "unavailable" };

export type UserApiKeys = {
    /** Explicitly disabled providers must never fall back to deployment keys. */
    disabledProviders?: readonly string[];
    /**
     * Providers where the user saved a key whose setting (region, endpoint,
     * location, base URL) no longer validates. The user's key is unusable,
     * and — like a disabled provider — it must never fall back to the
     * deployment's key either: the user chose their own account.
     */
    unusableProviders?: readonly string[];
    /**
     * The member's own keys by provider, for use with their saved models.
     */
    memberKeys?: Readonly<Record<string, string>>;
    memberModelSelections?: Readonly<Record<string, readonly string[]>>;
    claude?: string | null;
    gemini?: string | null;
    openai?: string | null;
    kimi?: string | null;
    mistral?: string | null;
    openrouter?: string | null;
    vercel?: string | null;
    "opencode-go"?: string | null;
    bedrock?: string | null;
    azure?: string | null;
    "azure-foundry"?: string | null;
    /** A Google Cloud service-account key (the JSON file's contents). */
    vertex?: string | null;
    xai?: string | null;
    zai?: string | null;
    cohere?: string | null;
    /** The key for the user's own OpenAI-compatible endpoint. */
    custom?: string | null;
    /** Set only when key, base URL and model names are all configured. */
    meta?: string | null;
    courtlistener?: string | null;
    azureOpenai?: AzureOpenaiSettings | null;
    /** Search API keys for Mike's own web search (see lib/webSearch). */
    brave?: string | null;
    tavily?: string | null;
    deepseek?: string | null;
    /**
     * Non-secret settings that only make sense together with the key above
     * them: the AWS region a Bedrock key belongs to, the Azure resource an
     * Azure key belongs to, the Vertex AI location a service account is used
     * in, the base URL of a custom endpoint. Each entry comes from the same
     * source (the user's saved key or the deployment's environment) as its
     * key, so a user's key is never sent to the operator's endpoint.
     */
    providerSettings?: ProviderSettings;
    /**
     * Whose key each provider above holds: the deployment's environment
     * ("env"), the person's own ("user") or their organization's ("org").
     * The credential store starts from the environment and lays saved keys
     * over it, so a non-empty key alone does not say whose it is; a rejected
     * deployment key is the operator's to fix; a rejected saved key is
     * handled where the user is shown its remedy. Keys built
     * anywhere else carry no entry and count as the user's.
     */
    keySources?: Partial<Record<ApiKeyName, ApiKeyOrigin>>;
};

/** Where a key in UserApiKeys came from (see UserApiKeys.keySources). */
export type ApiKeyOrigin = "env" | "user" | "org";

/** The UserApiKeys fields that hold a key. */
export type ApiKeyName = Exclude<
    keyof UserApiKeys,
    // Dev divergence (sync-log: 2ada45fb): memberKeys is a map of keys, not one key.
    "disabledProviders" | "unusableProviders" | "providerSettings" | "keySources" | "memberKeys" | "memberModelSelections"
>;

export type ProviderSettings = {
    bedrock?: { region: string } | null;
    azure?: { endpoint: string } | null;
    "azure-foundry"?: { endpoint: string } | null;
    vertex?: { location: string } | null;
    custom?: { baseUrl: string } | null;
    meta?: { models: string[] } | null;
};

// Azure OpenAI needs endpoint, API key, deployment and API version. The
// optional field represents legacy stored settings; inference currently
// requires either that key or the organisation Key Vault credential.
export type AzureOpenaiSettings = {
    endpoint: string;
    apiKey?: string | null;
    deployment: string;
    apiVersion?: string | null;
};

export type StreamChatParams = {
    model: string;
    systemPrompt: string;
    messages: LlmMessage[];
    tools?: OpenAIToolSchema[];
    maxIterations?: number;
    callbacks?: StreamCallbacks;
    runTools?: (calls: NormalizedToolCall[]) => Promise<NormalizedToolResult[]>;
    apiKeys?: UserApiKeys;
    /**
     * Require the selected provider to preserve tool calling. Curator jobs set
     * this so a provider capability error is retryable instead of silently
     * degrading into a tool-less response that looks like "no change".
     */
    requireTools?: boolean;
    /**
     * AI SDK reasoning effort. Bulk extraction jobs should leave this unset;
     * the SDK adapter maps an omitted level to "none" to save tokens and
     * latency.
     */
    reasoning?: ReasoningLevel;
    abortSignal?: AbortSignal;
    /**
     * Durable id of the conversation this request belongs to. Adapters use it
     * to keep provider prefix caches warm across turns (an OpenAI
     * prompt_cache_key, an Anthropic cache breakpoint). Leave unset for
     * one-shot calls such as the memory curator.
     */
    conversationId?: string | null;
    /** Length of the reusable source prefix in a single extraction message. */
    sourcePrefixLength?: number;
    /**
     * Offer the provider's own web search tool, when the adapter has one, for
     * at most `maxSearches` searches in each request.
     */
    providerWebSearch?: { maxSearches: number } | null;
    /**
     * Withdraw every tool on the last step, so a run that reaches its step
     * limit ends with an answer instead of an unanswered tool call.
     */
    finishWithoutToolsOnLastStep?: boolean;
    /** What the call is for, recorded in the usage ledger (issue 015). */
    feature?: LlmFeature;
    /**
     * Checked once, with the answer's text, when the model finishes on its
     * own. A follow-up it returns runs one more step in the same
     * conversation: `instruction` is sent as a user message and only `tool`
     * runs. That step's text and reasoning are not shown or kept, since the
     * answer has already been written.
     */
    followUp?: (answer: string) => StreamFollowUp | null;
};

/**
 * Usage-ledger feature tag (multi-tenant issue 015). Free text in the
 * database so a new feature needs no migration; keep this list in step with
 * the call sites that pass it.
 */
export type LlmFeature =
    | "chat"
    | "chat-title"
    | "word"
    | "tabular"
    | "memory"
    | "playbook"
    | "judge"
    | "skill-import"
    | "external-source"
    | "unspecified";

export type StreamFollowUp = { instruction: string; tool: string };

/** A one-shot completion: one prompt, the model's text back. */
export type CompleteProviderParams = {
    model: string;
    systemPrompt?: string;
    user: string;
    maxTokens?: number;
    abortSignal?: AbortSignal;
    apiKeys?: UserApiKeys;
    // Dev divergences carried from its pre-split providers.ts completeWithProvider.
    prefixCache?: { length: number; key: string };
    jsonSchema?: unknown;
    reasoningEffort?: "none" | "low" | "high" | "max";
    feature?: LlmFeature;
    maxRetries?: number;
    // The concrete event is usage.ts's LlmUsageEvent; typed as never here so
    // llm/usage.ts need not import this module's types cycle-free (a handler
    // for the concrete event is assignable to a never-parameter handler).
    onUsage?: (event: never, recorded: boolean) => void;
};

export type StreamChatResult = {
    fullText: string;
};

// ---------------------------------------------------------------------------
// Configured models
// ---------------------------------------------------------------------------
// The static catalog in models.ts covers the hosted providers Mike ships with.
// Deployments that also run self-hosted or third-party OpenAI-compatible
// endpoints declare them through MIKE_MODEL_CONFIG_JSON; see registry.ts.

export type ModelLocation = "cloud" | "local";

export type ConfiguredModel = {
    id: string;
    provider: "openai-compatible";
    location: ModelLocation;
    label?: string;
    /** Model name to send upstream when it differs from the Mike-facing id. */
    apiModel?: string;
    baseUrl: string;
    apiKeyEnv?: string;
    apiKeyProvider?: ApiKeyName;
    apiKey?: string;
    /**
     * Local models frequently emit tool calls as prose rather than as
     * structured tool-call fields. Leave unset to infer from `location`.
     */
    tolerateTextToolCalls?: boolean;
    /** Request field used for the output-token limit by the compatible endpoint. */
    maxTokensField?: "max_tokens" | "max_completion_tokens";
    /**
     * Send each earlier assistant turn's stored reasoning back as
     * `reasoning_content`. Reasoning models served with a thinking-preserving
     * chat template (Qwen3.6 with `preserve_thinking`) lose coherence across
     * turns without it. Off by default.
     */
    replayReasoning?: boolean;
};

/**
 * A committee answers one prompt with several models and has a chair model
 * synthesize their replies into the single response the caller sees.
 */
export type CommitteeModel = {
    id: string;
    label?: string;
    members: Array<
        | string
        | {
              id?: string;
              model: string;
              label?: string;
              systemPrompt?: string;
          }
    >;
    chair: string;
    strategy?: "synthesize";
};
