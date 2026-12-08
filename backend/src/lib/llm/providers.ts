import { providerFailureResponse } from "./providerErrors";
import { alwaysReasons, normalizeReasoningLevelForModel, providerForModel } from "./models";
import type {
  CompleteProviderParams,
  LlmFeature,
  ReasoningLevel,
  StreamChatParams,
  StreamChatResult,
  UserApiKeys,
} from "./types";
import { REASONING_LEVELS } from "./types";
import { isDesktopBackend } from "../desktop";
import {
  COMPLETION_REASONING_HEADROOM_TOKENS,
  maxOutputTokensFor,
} from "./shared";
import {
  meterLlmCall,
  type LlmCallDescriptor,
  type LlmUsageEvent,
  type LlmUsageMeter,
} from "./usage";
import { assertTenantModelAllowed, getTenantSettings, tenantSuppliesProvider } from "../tenantSettings";
import { admitTenantLlmCall } from "../tenantRateLimit";
import { memberApiKeysFor } from "./memberKeys";

export { ollamaAuthHeaders } from "./providerConfig";
export { bedrockModelSupportsCachePoint } from "./models";

// The AI SDK layer and its adapters load only on the web backend. The desktop
// app ships without the AI SDK packages, so no module it loads may import them.
const aiSdkLayer = () => import("./aiSdk.js");
const sdkProviders = () => import("./sdkProviders.js");

type ModelLayer = {
  stream(params: StreamChatParams, meter?: LlmUsageMeter): Promise<StreamChatResult>;
  complete(params: CompleteProviderParams, meter?: LlmUsageMeter): Promise<string>;
};

const aiSdkModelLayer: ModelLayer = {
  async stream(params, meter) {
    const adapter = await (await sdkProviders()).createProviderAdapter(
      params.model,
      params.apiKeys,
      !!params.providerWebSearch,
    );
    return (await aiSdkLayer()).streamAiSdk(params, adapter, meter);
  },
  async complete(params, meter) {
    const adapter = await (await sdkProviders()).createProviderAdapter(params.model, params.apiKeys);
    const completeParams = params as unknown as Parameters<
      Awaited<ReturnType<typeof aiSdkLayer>>["completeAiSdkText"]
    >[0];
    return (await aiSdkLayer()).completeAiSdkText(completeParams, adapter, meter);
  },
};

/** The desktop app's backend runs its model calls on Pi, the web's on the AI SDK. */
async function modelLayer(): Promise<ModelLayer> {
  if (!isDesktopBackend()) return aiSdkModelLayer;
  const { completePiText, streamPi } = await import("./pi/index.js");
  return { stream: streamPi, complete: completePiText };
}

// Dev divergence (sync-log: c7506bff): the web deployment wraps every call in
// tenant model checks, per-tenant rate limiting and usage metering (issues
// 015/017) before dispatching to the model layer above. The desktop backend
// (single user, no tenant) bypasses the wrapper entirely, as upstream does.

/**
 * Ledger descriptor for one call (issue 015). `apiKeys` here are the
 * organisation's credentials (getOrganisationApiKeys), not a user's. A tenant
 * call on the tenant's own key (byo, or hybrid with a reference) or on a
 * member's key is recorded as "byo": no platform credits are reserved.
 */
async function llmCall(model: string, feature: LlmFeature | undefined, memberKey = false): Promise<LlmCallDescriptor> {
  let provider: string;
  try {
    provider = providerForModel(model);
  } catch {
    provider = "unknown";
  }
  return {
    feature: feature ?? "unspecified",
    provider,
    model,
    keyMode: memberKey || await tenantSuppliesProvider(provider) ? "byo" : "platform",
  };
}

/** Apply a permitted member key without changing ownership of the shared key. */
async function tenantCallKeys<P extends { model: string; apiKeys?: UserApiKeys }>(
  params: P,
): Promise<{ params: P; memberKey: boolean }> {
  const member = await memberApiKeysFor(params.model, params.apiKeys, { failOnPolicyChange: true });
  if (member) return { params: { ...params, apiKeys: member }, memberKey: true };
  if (!(await getTenantSettings())) return { params, memberKey: false };
  const disabledProviders = params.apiKeys?.disabledProviders;
  return { params: { ...params, apiKeys: disabledProviders?.length ? { disabledProviders } : undefined }, memberKey: false };
}

export async function streamWithProvider(
  params: StreamChatParams,
): Promise<StreamChatResult> {
  if (isDesktopBackend()) return streamDispatch(params);
  await assertTenantModelAllowed(params.model);
  const tenant = await tenantCallKeys(params);
  params = tenant.params;
  // Shared per-tenant limits (issue 017): refused calls never reach the
  // provider and record no ledger row.
  await admitTenantLlmCall();
  // Usage ledger (issue 015): one row per call, including the reasoning
  // fallback retry below, aborted streams and failures.
  return meterLlmCall(
    await llmCall(params.model, params.feature, tenant.memberKey),
    (meter) => streamDispatch(params, meter),
    params.abortSignal,
    { prompt: { system: params.systemPrompt, messages: params.messages, tools: params.tools }, maxOutputTokens: maxOutputTokensFor(providerForModel(params.model)) },
  );
}

async function streamDispatch(
  params: StreamChatParams,
  meter?: LlmUsageMeter,
): Promise<StreamChatResult> {
  const normalizedParams = {
    ...params,
    reasoning: normalizeReasoningLevelForModel(
      params.model,
      params.reasoning ?? "none",
    ),
  };
  let streamed = false;
  const marking =
    <A extends unknown[]>(callback?: (...args: A) => void) =>
    (...args: A) => {
      streamed = true;
      callback?.(...args);
    };
  const callbacks = params.callbacks;
  const tracked: StreamChatParams = {
    ...normalizedParams,
    callbacks: callbacks && {
      ...callbacks,
      onContentDelta: marking(callbacks.onContentDelta),
      onReasoningDelta: marking(callbacks.onReasoningDelta),
      onToolInputStart: marking(callbacks.onToolInputStart),
      onToolCallStart: marking(callbacks.onToolCallStart),
      onWebSearch: marking(callbacks.onWebSearch),
    },
  };
  const pi = isDesktopBackend();
  const layer = await modelLayer();
  try {
    return await layer.stream(tracked, meter);
  } catch (error) {
    // On the desktop a retry would show what already streamed twice, or
    // start a turn the user has stopped.
    if (pi && (streamed || params.abortSignal?.aborted)) throw error;
    const retryReasoning = fallbackReasoningLevelFromProviderError(
      error,
      normalizedParams.reasoning,
    );
    if (retryReasoning) {
      meter?.discardUnbilledStep();
      return layer.stream({ ...normalizedParams, reasoning: retryReasoning }, meter);
    }
    if (shouldRetryWithoutWebSearch(error, params, streamed)) {
      // The provider refused the request before any inference ran.
      meter?.discardUnbilledStep();
      params.callbacks?.onWebSearch?.({ kind: "unavailable" });
      return layer.stream(
        {
          ...normalizedParams,
          systemPrompt: `${normalizedParams.systemPrompt}\n\nWeb search is unavailable for this answer.`,
          providerWebSearch: null,
        },
        meter,
      );
    }
    throw error;
  }
}

/**
 * The provider refused the request itself because of its web search tool:
 * the model does not support it, or the account has not turned it on. Once
 * output has streamed, a retry would show it twice.
 */
function shouldRetryWithoutWebSearch(
  error: unknown,
  params: StreamChatParams,
  streamed: boolean,
): boolean {
  return !!params.providerWebSearch && !streamed && isWebSearchRejection(error);
}

function isWebSearchRejection(error: unknown): boolean {
  const response = providerFailureResponse(error);
  return (
    response !== null &&
    response.status >= 400 &&
    response.status < 500 &&
    /web[_ ]?search/i.test(response.body)
  );
}

/**
 * Provider model capabilities can change ahead of the SDK's shared types.
 * Retry request-validation failures at the nearest level advertised by the
 * provider, before any stream content has been emitted.
 */
export function fallbackReasoningLevelFromProviderError(
  error: unknown,
  requested: ReasoningLevel | undefined,
): ReasoningLevel | undefined {
  if (!requested) return undefined;
  const message = error instanceof Error ? error.message : String(error);
  const marker = "supported values are:";
  const markerIndex = message.toLocaleLowerCase().indexOf(marker);
  if (markerIndex < 0) return undefined;
  const supportedText = message.slice(markerIndex + marker.length).trimStart();
  if (!supportedText) return undefined;

  const supported = [...supportedText.matchAll(/'([^']+)'/g)]
    .map((match) => match[1])
    .filter(
      (level): level is ReasoningLevel =>
        !!level && (REASONING_LEVELS as readonly string[]).includes(level),
    );
  if (!supported.length || supported.includes(requested)) return undefined;

  const requestedIndex = REASONING_LEVELS.indexOf(requested);
  return supported.reduce((nearest, candidate) => {
    const nearestDistance = Math.abs(
      REASONING_LEVELS.indexOf(nearest) - requestedIndex,
    );
    const candidateDistance = Math.abs(
      REASONING_LEVELS.indexOf(candidate) - requestedIndex,
    );
    return candidateDistance <= nearestDistance ? candidate : nearest;
  });
}

export async function completeWithProvider(
  params: CompleteProviderParams,
): Promise<string> {
  if (isDesktopBackend()) return (await modelLayer()).complete(params);
  await assertTenantModelAllowed(params.model);
  const tenant = await tenantCallKeys(params);
  params = tenant.params;
  await admitTenantLlmCall();
  // Reserve what completeAiSdkText may ask for, reasoning headroom included.
  const requestedOutput = params.maxTokens ?? 512;
  const completionReasoning = normalizeReasoningLevelForModel(params.model, params.reasoningEffort ?? "none");
  const reservedOutput = alwaysReasons(params.model) || (completionReasoning && completionReasoning !== "none")
    ? requestedOutput + COMPLETION_REASONING_HEADROOM_TOKENS : requestedOutput;
  return meterLlmCall(
    await llmCall(params.model, params.feature, tenant.memberKey),
    async (meter) => (await modelLayer()).complete(params, meter),
    params.abortSignal,
    { prompt: { system: params.systemPrompt, user: params.user }, maxOutputTokens: reservedOutput },
    params.onUsage as ((event: LlmUsageEvent, recorded: boolean) => void) | undefined,
  );
}
