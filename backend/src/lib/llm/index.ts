import { completeWithProvider, streamWithProvider } from "./providers";
import type { CompletionJsonSchema } from "./aiSdk";
import type { LlmFeature, StreamChatParams, StreamChatResult, UserApiKeys } from "./types";
import type { LlmUsageEvent } from "./usage";

export * from "./types";
export * from "./models";

export async function streamChatWithTools(
    params: StreamChatParams,
): Promise<StreamChatResult> {
    return streamWithProvider(params);
}

export async function completeText(params: {
    model: string;
    systemPrompt?: string;
    user: string;
    /** Stable prefix of a one-shot request, before its variable instructions. */
    prefixCache?: { length: number; key: string };
    /** Request a JSON response on adapters that support structured completions. */
    jsonSchema?: CompletionJsonSchema;
    maxTokens?: number;
    abortSignal?: AbortSignal;
    apiKeys?: UserApiKeys;
    reasoningEffort?: "none" | "low" | "high" | "max";
    maxRetries?: number;
    /** Observe the completed metering event and whether its normal sink accepted it. */
    onUsage?: (event: LlmUsageEvent, recorded: boolean) => void;
    /** Usage-ledger tag (multi-tenant issue 015). */
    feature?: LlmFeature;
}): Promise<string> {
    return completeWithProvider(params);
}
