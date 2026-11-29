import { installProviderWarningLogger } from "./warnings";
import { alwaysReasons, normalizeReasoningLevelForModel, reasoningLevelsForModel } from "./models";
import type { LanguageModel, LanguageModelMiddleware, ToolSet } from "ai" with {
  "resolution-mode": "import",
};
import type * as AiSdk from "ai" with { "resolution-mode": "import" };
import type {
  LlmMessage,
  NormalizedToolCall,
  NormalizedToolResult,
  OpenAIToolSchema,
  Provider,
  ProviderWebSearchEvent,
  StreamChatParams,
  StreamChatResult,
} from "./types";
import type { WebSource } from "@mike/contracts";
import { providerDeadlines } from "./providerDeadlines";
import {
  loadToolInputChecker,
  type ToolInputChecker,
} from "./toolInputValidation";
import {
  asProviderStallError,
  isDeterministicProviderQuota,
  providerFailureKind,
  providerFailureStatus,
  streamErrorMessage,
  toProviderStreamError,
  withKeySource,
  type ProviderKeySource,
} from "./providerErrors";
import { log } from "../logging/root";
import { createRawLlmStreamRecorder, logRawLlmStream } from "./rawStreamLog";
import type { LlmUsageMeter } from "./usage";
import {
  contextNotice,
  estimateTokens,
  fitMessagesToBudget,
  inputBudgetFor,
  type SummaryRequest,
} from "./contextBudget";
import {
  continueAfterLength,
  planningRestartNotice,
  recoveryReasoningLevel,
} from "./lengthContinuation";
import { logEvent } from "../log";
import { safeError } from "../safeError";

installProviderWarningLogger();

/** Keep SDK retry backoff for throttling, but don't repeat a proven account refusal. */
function quotaRefusalRetries(): LanguageModelMiddleware {
  const attempt = async <T>(call: () => PromiseLike<T>): Promise<T> => {
    try { return await call(); }
    catch (error) {
      if (isDeterministicProviderQuota(error) && error instanceof Error) {
        // APICallError exposes this flag to the SDK retry loop. Preserve the
        // actual exception, provider response, stack and cause for its owner.
        Object.defineProperty(error, "isRetryable", { value: false, configurable: true });
      }
      throw error;
    }
  };
  return {
    wrapGenerate: ({ doGenerate }) => attempt(doGenerate),
    wrapStream: ({ doStream }) => attempt(doStream),
  };
}

/**
 * Per-step output limit, or undefined to leave it to the provider.
 *
 * Unset by default: each provider applies its own model-aware ceiling
 * (`@ai-sdk/anthropic` fills in the model's maximum for the required
 * `max_tokens`), which a single shared number cannot track. Operators who want
 * a backstop set `LLM_MAX_OUTPUT_TOKENS`; an unusable value is ignored rather
 * than sent upstream.
 *
 * OpenCode Go keeps the previous 16,384: its Messages models (MiniMax, Qwen)
 * go through the Anthropic adapter, which does not recognise them and would
 * otherwise fall back to 4,096. There the number raises the limit.
 *
 * Kimi and Meta (OpenAI-compatible) send no limit, like the rest:
 * a fixed 16,384 cut long drafts short on models that allow far more.
 */
const PROVIDERS_KEEPING_LEGACY_OUTPUT_LIMIT: ReadonlySet<Provider> = new Set<Provider>([
  "opencode-go",
]);

export function maxOutputTokensFor(provider: Provider, adapterDefault?: number): number | undefined {
  const value = Number(process.env.LLM_MAX_OUTPUT_TOKENS);
  if (Number.isSafeInteger(value) && value > 0) return value;
  return PROVIDERS_KEEPING_LEGACY_OUTPUT_LIMIT.has(provider) ? 16_384 : adapterDefault;
}

/**
 * The output limit a call may use under a tenant credit reservation (issue
 * 016): never more than the reservation holds, and never more than the call
 * would have asked for without one.
 */
function withinCreditReservation(
  desired: number | undefined,
  meter: LlmUsageMeter | undefined,
): number | undefined {
  const held = meter?.reservation?.maxOutputTokens;
  if (held === undefined) return desired;
  return desired === undefined ? held : Math.min(desired, held);
}

/**
 * Tool-call rounds allowed per turn before `stopWhen` halts the run.
 *
 * 16, matching what the Word pane already passes. Document-heavy turns spend
 * several rounds just reading before any real work starts, and when this cap
 * fires the run simply ends â€” no error, no partial answer â€” so a value that is
 * merely "usually enough" fails invisibly. Callers may still override it.
 */
export const DEFAULT_MAX_ITERATIONS = 16;

/**
 * User-facing explanation for a turn that ended without finishing, or "" when
 * it ended normally.
 *
 * Exported for tests: the conditions are easy to get subtly wrong, and wrong
 * here means either a spurious warning under every good answer or silence
 * under every bad one.
 */
export function stopNotice(
  iterations: number,
  maxIterations: number,
  finishReason: string | undefined,
  rawFinishReason?: string,
): string {
  // Anthropic pauses a turn whose server-side tools (web search) ran long and
  // reports it as an ordinary "stop".
  if (rawFinishReason === "pause_turn") {
    return "\n\n_Stopped early: the web search for this response ran long. Ask a narrower question to get an answer._";
  }
  if (finishReason === "length") {
    return "\n\n_Stopped early: this response reached the model's output limit. Asking for one part at a time will get the rest._";
  }
  // Reaching the last round while still asking for tools means the model was
  // mid-work when stopWhen cut it off. Reaching it on "stop" means it had
  // finished and the round count is a coincidence, so say nothing.
  if (iterations >= maxIterations && finishReason !== "stop") {
    return `\n\n_Stopped after ${maxIterations} tool-call rounds without finishing. This is a step limit, not a length limit â€” narrowing the request, or pointing at fewer documents, usually resolves it._`;
  }
  return "";
}

/**
 * A tool round the transport proved unsafe to execute (truncated or
 * unterminated arguments). Dev divergence: Dev resolves
 * @openrouter/ai-sdk-provider 3.1.0, which wraps mid-stream body errors in an
 * APICallError("Failed to process successful response"); streamFailure()
 * unwraps this class so the actionable reason reaches the caller.
 */
class ToolCallStreamError extends Error {
  override name = "ToolCallStreamError";
}

/** Ensure a proxy-closed final SSE event is still visible to SDK parsers. */
export async function aiSdkFetch(
  input: RequestInfo | URL,
  init?: RequestInit,
  baseFetch?: typeof fetch,
): Promise<Response> {
  const response = await (baseFetch ?? fetch)(input, init);
  if (
    !response.body ||
    !response.headers.get("content-type")?.includes("text/event-stream")
  ) {
    return response;
  }

  const decoder = new TextDecoder();
  let buffer = "";
  const partials = new Map<number, { name: string; arguments: string }>();

  const validateToolCalls = (endedCleanly: boolean) => {
    for (const partial of partials.values()) {
      if (!partial.arguments) {
        if (!endedCleanly) {
          throw new ToolCallStreamError(
            `LLM stream ended before any arguments arrived for tool "${partial.name}".`,
          );
        }
        continue;
      }
      try {
        JSON.parse(partial.arguments);
      } catch {
        // A clean terminal event proves that the transport delivered the
        // complete provider response. Preserve malformed arguments exactly as
        // sent so AI SDK can emit its recoverable dynamic tool-error instead
        // of preempting its tool-validation path. A stream that just closes is
        // still unsafe: its partial arguments must fail before any tool could
        // run.
        if (!endedCleanly) {
          throw new ToolCallStreamError(
            `LLM stream ended with malformed JSON arguments for tool "${partial.name}".`,
          );
        }
      }
      if (!endedCleanly) {
        throw new ToolCallStreamError(
          `LLM stream ended before a clean terminal event for tool "${partial.name}".`,
        );
      }
    }
    partials.clear();
  };

  const inspectLine = (rawLine: string) => {
    const line = rawLine.trim();
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (data === "[DONE]") {
      validateToolCalls(true);
      return;
    }
    if (!data) return;
    let event: Record<string, unknown>;
    try {
      event = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    const choice = (
      event.choices as
        | Array<{
            delta?: { tool_calls?: Array<Record<string, unknown>> };
            finish_reason?: unknown;
          }>
        | undefined
    )?.[0];
    for (const toolCall of choice?.delta?.tool_calls ?? []) {
      const index = typeof toolCall.index === "number" ? toolCall.index : 0;
      const current = partials.get(index) ?? { name: "tool", arguments: "" };
      const fn = toolCall.function as Record<string, unknown> | undefined;
      if (typeof fn?.name === "string") current.name = fn.name;
      if (typeof fn?.arguments === "string") {
        current.arguments += fn.arguments;
      }
      partials.set(index, current);
    }
    if (choice?.finish_reason === "tool_calls") validateToolCalls(true);
  };

  const body = response.body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        buffer += decoder.decode(chunk, { stream: true });
        let newline: number;
        while ((newline = buffer.indexOf("\n")) !== -1) {
          inspectLine(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
        }
        controller.enqueue(chunk);
      },
      flush(controller) {
        buffer += decoder.decode();
        if (buffer.trim()) inspectLine(buffer);
        if (partials.size) validateToolCalls(false);
        controller.enqueue(new Uint8Array([10, 10]));
      },
    }),
  );
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

const COURTLISTENER_CITATION_REMINDER_TOOL_NAMES = new Set([
  "courtlistener_find_in_case",
  "courtlistener_read_case",
]);

const COURTLISTENER_CITATION_REMINDER = `COURTLISTENER CITATION REMINDER:
If your final answer relies on any CourtListener case, every such case reference must have BOTH a clickable markdown case link and an inline [N] marker.
Include the clickable case link only the first time you cite that case; later references to the same case should reuse the existing inline [N] marker without repeating the link unless clarity requires it.
Assign new refs in first-use order as much as possible: [1], then [2], then [3]. Reuse an existing ref when citing the same case/passage again, even if that means a later sentence cites [3] and then [1] again.
Before writing the answer, record one case entry per [N] marker with cite_sources:
{"ref": N, "cluster_id": 123, "opinion_id": 456, "quote": "exact verbatim opinion text"}. One entry holds one quote; give each further passage its own ref and marker.
Do not use doc_id, page, case_name, or citation fields for CourtListener case entries.`;

export type AiSdkAdapterConfig = {
  provider: Provider;
  label: string;
  model: Exclude<LanguageModel, string>;
  modelId: string;
  /**
   * Whose key this adapter sends: a user's own, or the deployment's
   * environment key. Recorded on a failure so a refusal of the operator's
   * key is reported and a user's is not (providerFailureLevel).
   */
  keySource?: ProviderKeySource;
  /** Some protocol-compatible gateways reject reasoning request fields. */
  supportsReasoning?: boolean;
  /** OpenAI's CourtListener tools require an extra instruction after use. */
  courtlistenerCitationReminder?: boolean;
  /** The provider's own web search tool. */
  webSearchTool?: (options: { maxUses: number }) => ToolSet[string];
  /** Send stored reasoning on earlier assistant turns; see ConfiguredModel. */
  replayReasoning?: boolean;
  /** Mark the prefix-cache breakpoint with a Bedrock cache point as well. */
  bedrockCachePoint?: boolean;
  /** The adapter accepts Anthropic cache controls on source text blocks. */
  anthropicCachePoint?: boolean;
  /**
   * Output ceiling for a chat step at the given reasoning level, for SDKs
   * that send none by default. LLM_MAX_OUTPUT_TOKENS still wins.
   */
  defaultMaxOutputTokens?: (
    reasoning: StreamChatParams["reasoning"],
  ) => number | undefined;
  /**
   * Provider options every request from this adapter carries, chat and
   * one-shot alike: the data-retention settings chosen in providers.ts.
   */
  requestProviderOptions?: StreamTextProviderOptions;
};

/** Per-namespace merge: a later set's fields win within a namespace. */
function mergeProviderOptions(
  ...sets: Array<StreamTextProviderOptions | undefined>
): StreamTextProviderOptions {
  const merged: StreamTextProviderOptions = {};
  for (const set of sets) {
    for (const [namespace, options] of Object.entries(set ?? {})) {
      merged[namespace] = { ...merged[namespace], ...options };
    }
  }
  return merged;
}

type PendingToolExecution = {
  call: NormalizedToolCall;
  resolve: (content: string) => void;
  reject: (error: unknown) => void;
};

/**
 * AI SDK executes all tool calls from a step concurrently. Collect those
 * same-tick executions so the existing provider-neutral runTools contract
 * still receives one batch per model step.
 */
class ToolExecutionBatcher {
  private pending: PendingToolExecution[] = [];
  private scheduled = false;

  constructor(
    private readonly runTools: NonNullable<StreamChatParams["runTools"]>,
    /** Fired synchronously when runTools rejects, before the SDK learns of it. */
    private readonly onFailure?: (error: unknown) => void,
  ) {}

  execute(call: NormalizedToolCall): Promise<string> {
    return new Promise((resolve, reject) => {
      this.pending.push({ call, resolve, reject });
      if (!this.scheduled) {
        this.scheduled = true;
        queueMicrotask(() => void this.flush());
      }
    });
  }

  private async flush(): Promise<void> {
    const pending = this.pending;
    this.pending = [];
    this.scheduled = false;

    try {
      const results = await this.runTools(pending.map(({ call }) => call));
      const byId = new Map(
        results.map((result: NormalizedToolResult) => [
          result.tool_use_id,
          result.content,
        ]),
      );
      for (const item of pending) {
        const content = byId.get(item.call.id);
        if (content === undefined) {
          const error = new Error(
            `Tool ${item.call.name} returned no result for call ${item.call.id}.`,
          );
          this.onFailure?.(error);
          item.reject(error);
        } else {
          item.resolve(content);
        }
      }
    } catch (error) {
      this.onFailure?.(error);
      for (const item of pending) item.reject(error);
    }
  }
}

function normalizeToolInput(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

function toAiSdkTools(
  schemas: OpenAIToolSchema[],
  runTools?: StreamChatParams["runTools"],
  sdk?: Pick<typeof AiSdk, "jsonSchema" | "tool">,
  onRunToolsFailure?: (error: unknown) => void,
  inputChecker?: ToolInputChecker,
  /** Tools left without an executor are still defined, so the model's
   *  earlier calls to them stay valid history, but nothing runs them. */
  canExecute: (name: string) => boolean = () => true,
): ToolSet | undefined {
  if (!schemas.length) return undefined;
  if (!sdk) throw new Error("AI SDK tool helpers are unavailable.");
  const batcher = runTools
    ? new ToolExecutionBatcher(runTools, onRunToolsFailure)
    : null;

  return Object.fromEntries(
    schemas.map((schema) => {
      // With a validate function, the SDK refuses a call whose arguments do
      // not match the schema and answers it with the error, as it does for
      // unparseable JSON; see toolInputValidation.ts.
      const validate = inputChecker?.(
        schema.function.name,
        schema.function.parameters,
      );
      const definition = {
        description: schema.function.description,
        inputSchema: sdk.jsonSchema<Record<string, unknown>>(
          schema.function.parameters as never,
          validate ? { validate } : undefined,
        ),
        ...(batcher && canExecute(schema.function.name)
          ? {
              execute: (
                input: Record<string, unknown>,
                { toolCallId }: { toolCallId: string },
              ) =>
                batcher.execute({
                  id: toolCallId,
                  name: schema.function.name,
                  input: normalizeToolInput(input),
                }),
            }
          : {}),
      };
      return [schema.function.name, sdk.tool(definition as never)];
    }),
  );
}

/**
 * The ORIGINAL Error instance from a `tool-error` / `error` part. Re-wrapping
 * it discards error identity, including control-flow and user-facing error
 * types thrown inside runTools (the SDK's tool `execute`).
 */
function rethrowable(error: unknown, label: string): Error {
  return error instanceof Error ? error : new Error(streamErrorMessage(error, label));
}

/** Provider stream failure, preferring an unsafe-tool-round transport cause. */
function streamFailure(error: unknown, config: AiSdkAdapterConfig): Error {
  for (let e: unknown = error; e instanceof Error; e = e.cause) {
    if (e instanceof ToolCallStreamError) return e;
  }
  return toProviderStreamError(error, config);
}

export const PROVIDER_WEB_SEARCH_TOOL = "web_search";

function webSourcesFrom(output: unknown): WebSource[] {
  // Anthropic returns the result list itself; OpenAI returns an action with
  // the sources it read.
  const items = Array.isArray(output)
    ? output
    : (output as { sources?: unknown } | null)?.sources;
  if (!Array.isArray(items)) return [];
  return items.flatMap((item) => {
    const { url, title } = (item ?? {}) as { url?: unknown; title?: unknown };
    if (typeof url !== "string") return [];
    return [{ url, ...(typeof title === "string" ? { title } : {}) }];
  });
}

/**
 * What a search looked for. OpenAI also reports opening or searching within
 * a page as a web search call; those are labelled with the page.
 */
function webSearchQueryFrom(input: unknown, output?: unknown): string | undefined {
  const action = (output as {
    action?: { query?: unknown; queries?: unknown; url?: unknown };
  } | null)?.action;
  const candidates = [
    (input as { query?: unknown } | null)?.query,
    action?.query,
    Array.isArray(action?.queries) ? action.queries.join(", ") : undefined,
    action?.url,
  ];
  return candidates.find(
    (value): value is string => typeof value === "string" && value !== "",
  );
}

function usesCourtlistenerTool(
  steps: Array<{ toolCalls: Array<{ toolName: string }> }>,
) {
  return steps.some((step) =>
    step.toolCalls.some((call) =>
      COURTLISTENER_CITATION_REMINDER_TOOL_NAMES.has(call.toolName),
    ),
  );
}

/**
 * Provider-specific hints that let a multi-turn conversation reuse the
 * already-processed prompt prefix instead of paying for it on every turn.
 *
 * OpenAI caches automatically but routes by `prompt_cache_key`; sending the
 * conversation id keeps consecutive turns on the same cache. Anthropic only
 * caches up to an explicit breakpoint, so the last message gets one: it
 * covers the system prompt, tool definitions, and every earlier turn, and
 * the next request hits that prefix as long as it is byte-identical.
 * Providers ignore namespaces they do not own, so both hints are sent.
 * Azure OpenAI reads the OpenAI hint from its own `azure` namespace. Bedrock
 * caches at an explicit cache point too, but most Bedrock models reject one,
 * so that marker is added only when the adapter asks for it.
 */
type StreamTextProviderOptions = NonNullable<
  Parameters<typeof AiSdk.streamText>[0]["providerOptions"]
>;

function promptCacheKeyOptions(key: string): StreamTextProviderOptions {
  return { openai: { promptCacheKey: key }, azure: { promptCacheKey: key } };
}

/**
 * An earlier assistant turn's reasoning becomes a reasoning part ahead of its
 * text, which the OpenAI-compatible adapter sends as `reasoning_content`.
 * Without `replay` the stored reasoning is dropped, so no other provider ever
 * receives it.
 */
function toModelMessage(
  message: LlmMessage,
  replay: boolean,
): AiSdk.UserModelMessage | AiSdk.AssistantModelMessage {
  if (message.role === "user") {
    return { role: "user", content: message.content };
  }
  if (!replay || !message.reasoning) {
    return { role: "assistant", content: message.content };
  }
  return {
    role: "assistant",
    content: [
      { type: "reasoning", text: message.reasoning },
      { type: "text", text: message.content },
    ],
  };
}

export function withPrefixCacheHints(
  params: StreamChatParams,
  options: { replayReasoning?: boolean; bedrockCachePoint?: boolean; sourceCachePoint?: boolean } = {},
): {
  messages: AiSdk.ModelMessage[];
  providerOptions?: StreamTextProviderOptions;
} {
  const messages: (AiSdk.UserModelMessage | AiSdk.AssistantModelMessage)[] =
    params.messages.some((m) => m.reasoning !== undefined)
      ? params.messages.map((m) =>
          toModelMessage(m, options.replayReasoning === true),
        )
      : params.messages;
  if ((!params.conversationId && !params.sourcePrefixLength) || !messages.length) {
    return { messages };
  }
  const last = messages.length - 1;
  const breakpoint = {
    anthropic: { cacheControl: { type: "ephemeral" } },
    ...(options.bedrockCachePoint
      ? { bedrock: { cachePoint: { type: "default" } } }
      : {}),
  };
  const source = messages[0];
  const end = params.sourcePrefixLength;
  if (options.sourceCachePoint && end && Number.isSafeInteger(end) &&
      messages.length === 1 && source.role === "user" && typeof source.content === "string" &&
      end > 0 && end < source.content.length) {
    return {
      messages: [{
        role: "user",
        content: [
          { type: "text", text: source.content.slice(0, end), providerOptions: breakpoint },
          { type: "text", text: source.content.slice(end) },
        ],
      }],
    };
  }
  if (!params.conversationId) return { messages };
  return {
    messages: messages.map((message, index): AiSdk.ModelMessage => {
      if (index !== last) return message;
      return message.role === "assistant"
        ? { role: "assistant", content: message.content, providerOptions: breakpoint }
        : { role: "user", content: message.content, providerOptions: breakpoint };
    }),
    providerOptions: promptCacheKeyOptions(params.conversationId),
  };
}

/**
 * The finish reason onUsage reports for the follow-up step: its tool call
 * records what the finished answer left out and is not a step of the
 * answer's tool loop, so a step budget must not treat it as one.
 */
export const FOLLOW_UP_FINISH_REASON = "follow-up";

export async function streamAiSdk(
  params: StreamChatParams,
  config: AiSdkAdapterConfig,
  meter?: LlmUsageMeter,
): Promise<StreamChatResult> {
  const sdk = await import("ai");
  // Internal abort linked to the caller's signal: a runTools failure (e.g. the
  // ask_inputs pause) ends the turn, but the SDK's step loop would fire the
  // NEXT model request before this consumer sees the `tool-error` part — so
  // abort synchronously in the batcher's failure path and keep that first
  // failure (the stream may surface an `abort` part before the `tool-error`).
  const internalAbort = new AbortController();
  const forwardAbort = () => internalAbort.abort(params.abortSignal?.reason);
  if (params.abortSignal?.aborted) forwardAbort();
  else params.abortSignal?.addEventListener("abort", forwardAbort, { once: true });
  const runToolsFailure: { first: { error: unknown } | null } = { first: null };
  const inputChecker = params.tools?.length
    ? await loadToolInputChecker()
    : undefined;
  const functionTools = toAiSdkTools(
    params.tools ?? [],
    params.runTools,
    sdk,
    (error) => {
      runToolsFailure.first ??= { error };
      internalAbort.abort();
    },
    inputChecker,
  );
  const webSearch =
    params.providerWebSearch && config.webSearchTool
      ? {
          tool: config.webSearchTool({
            maxUses: params.providerWebSearch.maxSearches,
          }),
        }
      : null;
  const tools = webSearch
    ? { ...functionTools, [PROVIDER_WEB_SEARCH_TOOL]: webSearch.tool }
    : functionTools;
  const emitWebSearch = (event: ProviderWebSearchEvent) =>
    params.callbacks?.onWebSearch?.(event);
  // An exception that merely LOOKS like an abort (name "AbortError" or
  // isAbortError's exact message) must not take streaming.ts's silent
  // user-cancel path unless the caller's signal really is aborted.
  const guardAbortShaped = (e: Error): Error =>
    params.abortSignal?.aborted ||
    (e.name !== "AbortError" && e.message !== "Stream aborted.")
      ? e
      : new Error(
          e.message === "Stream aborted."
            ? "Stream aborted. (no abort was requested; treated as an error)"
            : e.message,
          { cause: e },
        );
  const cacheHints = withPrefixCacheHints(params, {
    replayReasoning: config.replayReasoning,
    bedrockCachePoint: config.bedrockCachePoint,
    sourceCachePoint: config.anthropicCachePoint || config.bedrockCachePoint,
  });
  const providerOptions = mergeProviderOptions(
    cacheHints.providerOptions,
    config.provider === "openrouter"
      ? {
          // OpenRouter's adapter does not consume AI SDK's call-level
          // `reasoning` option. Its per-request namespace is merged into the
          // outbound body, so mirror the selected level there as well.
          openrouter: {
            reasoning: { effort: params.reasoning ?? "none" },
          },
        }
      : undefined,
    config.requestProviderOptions,
  );
  const rawStreamRecorder = createRawLlmStreamRecorder({
    provider: config.provider,
    model: config.modelId,
  });
  let fullText = "";
  let iteration = 0;
  const openReasoningBlocks = new Set<string>();
  const maxIterations = params.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  let lastFinishReason: string | undefined;
  let lastRawFinishReason: string | undefined;
  const maxOutputTokens = withinCreditReservation(
    maxOutputTokensFor(
      config.provider,
      config.defaultMaxOutputTokens?.(params.reasoning),
    ),
    meter,
  );
  // Keep each step inside the model's context window (contextBudget.ts).
  // Counts accumulate across steps for the closing notice.
  const inputBudget = inputBudgetFor(config.modelId, maxOutputTokens);
  const toolTokens = estimateTokens(params.tools ?? []);
  const condensed = { summarizedTurns: 0, shortenedToolResults: 0 };
  const summarize = async ({ system, prompt, maxOutputTokens: maxTokens }: SummaryRequest) => {
    const summary = await completeAiSdkText(
      { systemPrompt: system, user: prompt, maxTokens, abortSignal: internalAbort.signal },
      config,
      meter,
    );
    params.callbacks?.onActivity?.();
    return summary;
  };
  // Steps run by earlier calls of this turn, so a recovery call's step loop
  // stays inside the same tool-round bound.
  let stepsBefore = 0;
  let planningRestarts = 0;
  const closeOpenReasoningBlocks = () => {
    for (const id of openReasoningBlocks) {
      openReasoningBlocks.delete(id);
      params.callbacks?.onReasoningBlockEnd?.();
    }
  };
  // Reasoning for a recovery call: lowered, never switched on or off.
  const recoveryReasoning = recoveryReasoningLevel(
    params.reasoning,
    reasoningLevelsForModel(config.modelId),
    "none",
  );
  // A reply cut off mid-text at the output limit is continued by the same
  // model (lengthContinuation.ts). Each continuation is one tool-free step
  // with the same options, so its prepareStep/onStepFinish metering, output
  // cap, abort signal and deadline middleware apply exactly as to any step.
  // A reply cut off while still planning is recovered: the same options and
  // tools (deliverables such as generate_docx are tool calls), with the steps
  // left in this turn's bound and reasoning lowered where that is safe.
  const startStream = (options: Parameters<typeof sdk.streamText>[0]) => {
    const first = sdk.streamText(options);
    // The last call made and the messages it was sent, so the follow-up step
    // continues the conversation the answer actually ended with.
    let last: { messages: readonly AiSdk.ModelMessage[]; call: ReturnType<typeof sdk.streamText> } = {
      messages: cacheHints.messages,
      call: first,
    };
    const stream = continueAfterLength(first, (messages, kind) => {
      // A cut-off reasoning block may never have received its end part, and
      // the next call can reuse its id; close it so the UI starts afresh.
      closeOpenReasoningBlocks();
      const steps = messages.map((message) => ({
        toolCalls: Array.isArray(message.content)
          ? (message.content as Array<{ type: string; toolName: string }>).filter((c) => c.type === "tool-call")
          : [],
      }));
      const system = config.courtlistenerCitationReminder && usesCourtlistenerTool(steps)
        ? `${params.systemPrompt}\n\n${COURTLISTENER_CITATION_REMINDER}` : options.system;
      if (kind === "recover") {
        planningRestarts += 1;
        stepsBefore = iteration;
        const lowerReasoning = options.reasoning !== undefined && recoveryReasoning !== params.reasoning;
        const reasoningOptions = lowerReasoning
          ? {
              reasoning: recoveryReasoning as typeof options.reasoning,
              ...(config.provider === "openrouter"
                ? { providerOptions: { ...options.providerOptions, openrouter: { reasoning: { effort: recoveryReasoning } } } }
                : {}),
            }
          : {};
        const recovery = sdk.streamText({
          ...options,
          ...reasoningOptions,
          system,
          messages,
          stopWhen: sdk.stepCountIs(Math.max(1, Math.max(0, maxIterations) + 1 - stepsBefore)),
        } as typeof options);
        last = { messages: messages as AiSdk.ModelMessage[], call: recovery };
        return recovery;
      }
      // The cast only bridges AI SDK's prompt-or-messages union.
      const continuation = sdk.streamText({
        ...options,
        system,
        messages,
        activeTools: [],
        toolChoice: "none",
        stopWhen: sdk.stepCountIs(1),
      } as typeof options);
      last = { messages: messages as AiSdk.ModelMessage[], call: continuation };
      return continuation;
    }, cacheHints.messages);
    const conversation = async (): Promise<AiSdk.ModelMessage[]> => [
      ...last.messages,
      ...(await last.call.responseMessages),
    ];
    return { stream, conversation };
  };

  const callStartedAt = Date.now();
  log().debug("llm.call.start", {
    model: config.modelId,
    provider: config.provider,
    maxIterations,
    maxOutputTokens,
    inputBudget,
    toolCount: Object.keys(tools ?? {}).length,
    reasoning: params.reasoning ?? null,
    metered: !!meter?.reservation,
  });
  try {
    // Everything but the conversation, its tools and its step limits, shared
    // by the answer and its follow-up step. Dev: usage metering (budget-hold
    // retries, onChunk/onStepFinish) is part of the shared options, so the
    // follow-up step is metered like any other step.
    const callOptions = {
      model: sdk.wrapLanguageModel({
        model: config.model,
        middleware: [providerDeadlines(params.callbacks?.onActivity), quotaRefusalRetries()],
      }),
      system: params.systemPrompt,
      ...(Object.keys(providerOptions).length
        ? { providerOptions }
        : {}),
      maxOutputTokens,
      // Budget holds cover one wire request per step; opaque SDK retries could
      // spend twice without another reservation when a response is lost.
      ...(meter?.reservation ? { maxRetries: 0 } : {}),
      abortSignal: internalAbort.signal,
      reasoning:
        config.provider === "kimi" || config.supportsReasoning === false
          ? undefined
          : // The OpenAI adapter and API support `max`, while AI SDK Core 7's
            // shared call-options type still omits it. Preserve the runtime
            // value across that temporary upstream type mismatch.
            ((params.reasoning ?? "none") as
              | "provider-default"
              | Exclude<NonNullable<StreamChatParams["reasoning"]>, "max">
              | undefined),
      include: { rawChunks: true },
      onError: () => {},
      ...(meter?.reservation ? {
        // SDK hooks run in step order, before the next prepareStep. Recording
        // paid usage here avoids a fast tool loop outrunning stream consumption.
        onChunk: ({ chunk }: { chunk: { type: string; text?: string; input?: unknown } }) => {
          if ((chunk.type === "text-delta" || chunk.type === "reasoning-delta") && chunk.text) meter.observeOutput(chunk.text);
          if (chunk.type === "tool-call") meter.observeOutput(JSON.stringify(chunk.input));
        },
        onStepFinish: ({ usage, response }: { usage: Parameters<LlmUsageMeter["addStep"]>[0]; response?: { id?: string } }) => meter.addStep(usage, response?.id),
      } : {}),
    };
    // Dev: every step's messages are fitted to the context budget and its
    // credit hold taken before it is sent (the answer's steps and the
    // follow-up step alike).
    const fitStep = async (messages: AiSdk.ModelMessage[], system: unknown) => {
      const fixedTokens = estimateTokens(system) + toolTokens;
      const fitted = await fitMessagesToBudget({
        messages,
        fixedTokens,
        budget: inputBudget,
        label: config.label,
        modelId: config.modelId,
        summarize,
      });
      condensed.summarizedTurns += fitted.summarizedTurns;
      condensed.shortenedToolResults += fitted.shortenedToolResults;
      // Logged here, not in contextBudget.ts, which stays import-free.
      if (fitted.messages !== messages && log().debugEnabled()) {
        log().debug("llm.context_fit", {
          model: config.modelId,
          budget: inputBudget,
          fixedTokens,
          totalTokens: fixedTokens + estimateTokens(fitted.messages),
          shortenedToolResults: fitted.shortenedToolResults,
          summarizedTurns: fitted.summarizedTurns,
        });
      }
      await meter?.beforeStep({ system, messages: fitted.messages, tools: params.tools ?? [] });
      return fitted.messages;
    };
    const result = startStream({
      ...callOptions,
      messages: cacheHints.messages,
      tools,
      // Dev final synthesis step remains tool-disabled.
      stopWhen: sdk.stepCountIs(Math.max(0, maxIterations) + 1),
      prepareStep: async ({ steps, stepNumber, messages, instructions }: { steps: Array<{ toolCalls: Array<{ toolName: string }> }>; stepNumber: number; messages: AiSdk.ModelMessage[]; instructions?: unknown }) => {
        const system = config.courtlistenerCitationReminder && usesCourtlistenerTool(steps)
          ? `${params.systemPrompt}\n\n${COURTLISTENER_CITATION_REMINDER}` : instructions ?? params.systemPrompt;
        const fittedMessages = await fitStep(messages, system);
        return ({
        // The override carries forward, so later steps start from it.
        ...(fittedMessages !== messages ? { messages: fittedMessages } : {}),
        ...(stepsBefore + steps.length >= Math.max(0, maxIterations)
          ? { activeTools: [], toolChoice: "none" as const }
          : {}),
        ...(params.finishWithoutToolsOnLastStep && stepsBefore + stepNumber === maxIterations - 1
          ? { toolChoice: "none" as const } : {}),
        ...(config.courtlistenerCitationReminder && usesCourtlistenerTool(steps)
          ? { system: `${params.systemPrompt}\n\n${COURTLISTENER_CITATION_REMINDER}` }
          : {}),
      });
      },
    });

    const logRaw = (payload: unknown) => {
      logRawLlmStream({
        provider: config.provider,
        model: config.modelId,
        iteration: Math.max(0, iteration - 1),
        label: "ai_sdk_raw",
        payload,
      });
      rawStreamRecorder?.record({
        iteration: Math.max(0, iteration - 1),
        label: "ai_sdk_raw",
        payload,
      });
    };
    const forwardUsage = (
      part: Extract<AiSdk.TextStreamPart<ToolSet>, { type: "finish-step" }>,
      finishReason: string = part.finishReason,
    ) => {
      if (
        part.usage.inputTokens === undefined &&
        part.usage.outputTokens === undefined
      ) {
        return;
      }
      params.callbacks?.onUsage?.(
        {
          inputTokens: part.usage.inputTokens ?? 0,
          outputTokens: part.usage.outputTokens ?? 0,
          ...(part.usage.inputTokenDetails?.cacheReadTokens !== undefined &&
            { cacheReadTokens: part.usage.inputTokenDetails.cacheReadTokens }),
          ...(part.usage.inputTokenDetails?.cacheWriteTokens !== undefined &&
            { cacheWriteTokens: part.usage.inputTokenDetails.cacheWriteTokens }),
        },
        finishReason,
      );
    };

    for await (const part of result.stream) {
      switch (part.type) {
        case "start-step":
          iteration += 1;
          break;
        case "raw":
          logRaw(part.rawValue);
          break;
        case "text-delta":
          fullText += part.text;
          if (!meter?.reservation) meter?.observeOutput(part.text);
          params.callbacks?.onContentDelta?.(part.text);
          break;
        case "reasoning-start":
          openReasoningBlocks.add(part.id);
          break;
        case "reasoning-delta":
          openReasoningBlocks.add(part.id);
          if (!meter?.reservation) meter?.observeOutput(part.text);
          params.callbacks?.onReasoningDelta?.(part.text);
          break;
        case "reasoning-end":
          if (openReasoningBlocks.delete(part.id)) {
            params.callbacks?.onReasoningBlockEnd?.();
          }
          break;
        case "tool-input-start":
          if (!part.providerExecuted) {
            params.callbacks?.onToolInputStart?.({
              id: part.id,
              name: part.toolName,
            });
          }
          break;
        case "tool-call": {
          // Tool arguments are output too if the step ends without usage.
          if (!meter?.reservation) meter?.observeOutput(JSON.stringify(part.input));
          if (part.providerExecuted) {
            if (part.toolName === PROVIDER_WEB_SEARCH_TOOL) {
              emitWebSearch({
                kind: "search_started",
                id: part.toolCallId,
                query: webSearchQueryFrom(part.input),
              });
            }
            break;
          }
          const call: NormalizedToolCall = {
            id: part.toolCallId,
            name: part.toolName,
            input: normalizeToolInput(part.input),
            ...(part.invalid ? { invalid: true as const } : {}),
          };
          params.callbacks?.onToolCallStart?.(call);
          break;
        }
        case "tool-result":
          if (part.providerExecuted && part.toolName === PROVIDER_WEB_SEARCH_TOOL) {
            emitWebSearch({
              kind: "search_finished",
              id: part.toolCallId,
              query: webSearchQueryFrom(part.input, part.output),
              results: webSourcesFrom(part.output),
              failed: false,
            });
          }
          break;
        case "source":
          // Anthropic also reports every search result it was shown as a
          // source, marked by its page age; the ones it cites carry none.
          if (
            part.sourceType === "url" &&
            !(
              part.providerMetadata?.anthropic &&
              "pageAge" in part.providerMetadata.anthropic
            )
          ) {
            emitWebSearch({
              kind: "cited_source",
              source: {
                url: part.url,
                ...(part.title ? { title: part.title } : {}),
              },
            });
          }
          break;
        case "finish-step":
          forwardUsage(part);
          lastFinishReason = part.finishReason;
          lastRawFinishReason = part.rawFinishReason;
          log().debug("llm.step.finish", {
            model: config.modelId,
            step: iteration,
            inputTokens: part.usage.inputTokens,
            outputTokens: part.usage.outputTokens,
            finishReason: part.finishReason,
            rawFinishReason: part.rawFinishReason,
          });
          // Usage ledger (issue 015): one provider request per step.
          if (!meter?.reservation) meter?.addStep(part.usage, part.response?.id);
          break;
        // A tool's own failure is not the model provider's: a search tool
        // answering 401 says nothing about our LLM key, so this path keeps the
        // executor error rather than blaming the user's credentials.
        case "tool-error":
          // A failed provider-run search (rate limit, too many uses) is
          // reported to the model by the provider itself; the turn goes on.
          if (part.providerExecuted) {
            if (part.toolName === PROVIDER_WEB_SEARCH_TOOL) {
              emitWebSearch({
                kind: "search_finished",
                id: part.toolCallId,
                query: webSearchQueryFrom(part.input),
                results: [],
                failed: true,
              });
            }
            break;
          }
          // `dynamic: true` = the SDK synthesized this part for a call it could
          // not dispatch (unknown tool / unparseable input); it already queued
          // the error as that call's result and continues the loop so the
          // model can recover. Mike's tools are static, so only a genuine
          // execute() failure reaches the throw.
          if ((part as { dynamic?: boolean }).dynamic === true) break;
          runToolsFailure.first ??= { error: part.error };
          throw guardAbortShaped(rethrowable(part.error, config.label));
        case "error":
          throw guardAbortShaped(streamFailure(part.error, config));
        case "abort": {
          const stalled = params.abortSignal?.aborted
            ? null
            : asProviderStallError(part.reason, config);
          log().debug("llm.stream_abort", {
            model: config.modelId,
            stalled: !!stalled,
            callerAborted: !!params.abortSignal?.aborted,
          });
          if (stalled) throw stalled;
          const error = new Error(part.reason || "Stream aborted.");
          error.name = "AbortError";
          throw error;
        }
      }
    }

    closeOpenReasoningBlocks();
    // A run halted by stopWhen, or cut off at the output ceiling, otherwise
    // ends exactly like a finished one: streamText just stops and this
    // function returns whatever text happened to accumulate. That renders as
    // a bare "Completed in N steps" with no answer and no error, which is
    // indistinguishable from the model having nothing to say. Name it instead.
    const halted = stopNotice(
      iteration,
      maxIterations,
      lastFinishReason,
      lastRawFinishReason,
    );
    const notice =
      halted +
      planningRestartNotice(planningRestarts) +
      contextNotice(condensed.summarizedTurns, condensed.shortenedToolResults);
    if (notice) {
      fullText += notice;
      if (params.callbacks?.onStopNotice) params.callbacks.onStopNotice(notice);
      else params.callbacks?.onContentDelta?.(notice);
    }

    // Only an answer the model finished on its own is checked: one cut off
    // or halted is already explained by its notice. A run whose last step
    // had to be tool-free has no step left for one. Dev: only the stop
    // notice counts here; dev's planning-restart and context-condensed
    // notices describe a finished answer, which is still checked.
    const followUp =
      !halted &&
      lastFinishReason === "stop" &&
      !(params.finishWithoutToolsOnLastStep && iteration >= maxIterations)
        ? params.followUp?.(fullText)
        : null;
    if (followUp && functionTools?.[followUp.tool]) {
      try {
        // Dev: the conversation the last call of the answer ended with (after
        // any length continuation or recovery; see startStream). The
        // answer's own messages are those after the turn's input.
        const conversation = await result.conversation();
        const answerMessages = conversation.slice(cacheHints.messages.length);
        // The provider's own search runs wherever it is defined, so it is
        // defined only when the answer's history already holds its calls.
        const searched = answerMessages.some(
          (message) =>
            message.role === "assistant" &&
            Array.isArray(message.content) &&
            message.content.some(
              (part) =>
                part.type === "tool-call" &&
                part.toolName === PROVIDER_WEB_SEARCH_TOOL,
            ),
        );
        const followUpTools = toAiSdkTools(
          params.tools ?? [],
          params.runTools,
          sdk,
          (error) => {
            runToolsFailure.first ??= { error };
            internalAbort.abort();
          },
          inputChecker,
          (name) => name === followUp.tool,
        );
        const followUpResult = sdk.streamText({
          ...callOptions,
          messages: [
            ...conversation,
            { role: "user", content: followUp.instruction },
          ],
          tools:
            webSearch && searched
              ? { ...followUpTools, [PROVIDER_WEB_SEARCH_TOOL]: webSearch.tool }
              : followUpTools,
          // The step's tool runs; the model is not asked again.
          stopWhen: sdk.stepCountIs(1),
          // Dev: fit to the context budget and take the step's credit hold.
          prepareStep: async ({ messages }: { messages: AiSdk.ModelMessage[] }) => {
            const fittedMessages = await fitStep(messages, params.systemPrompt);
            return fittedMessages !== messages ? { messages: fittedMessages } : {};
          },
        });
        // Only the step's own tool and its usage are forwarded: its text
        // and reasoning come after the finished answer and are not part of
        // it, and no other tool runs in it.
        for await (const part of followUpResult.stream) {
          const ownTool =
            "toolName" in part &&
            part.toolName === followUp.tool &&
            !part.providerExecuted;
          switch (part.type) {
            case "start-step":
              iteration += 1;
              break;
            case "raw":
              logRaw(part.rawValue);
              break;
            // Dev: the step's output is still metered when the provider
            // reports no usage, as in the answer's steps.
            case "text-delta":
            case "reasoning-delta":
              if (!meter?.reservation) meter?.observeOutput(part.text);
              break;
            case "tool-input-start":
              if (ownTool) {
                params.callbacks?.onToolInputStart?.({
                  id: part.id,
                  name: part.toolName,
                });
              }
              break;
            case "tool-call":
              if (!meter?.reservation) meter?.observeOutput(JSON.stringify(part.input));
              if (ownTool) {
                params.callbacks?.onToolCallStart?.({
                  id: part.toolCallId,
                  name: part.toolName,
                  input: normalizeToolInput(part.input),
                  ...(part.invalid ? { invalid: true as const } : {}),
                });
              }
              break;
            case "finish-step":
              forwardUsage(part, FOLLOW_UP_FINISH_REASON);
              // Usage ledger (issue 015): one provider request per step.
              if (!meter?.reservation) meter?.addStep(part.usage, part.response?.id);
              break;
            case "tool-error":
              if (
                part.providerExecuted ||
                (part as { dynamic?: boolean }).dynamic === true
              ) {
                break;
              }
              throw part.error;
            case "error":
              throw part.error;
            case "abort": {
              const error = new Error(part.reason || "Stream aborted.");
              error.name = "AbortError";
              throw error;
            }
          }
        }
      } catch (error) {
        // A stop the user asked for still ends the turn. Any other failure
        // leaves the finished answer as it is.
        if (params.abortSignal?.aborted) throw error;
        runToolsFailure.first = null;
        logEvent("warn", "llm/follow-up", "follow-up step failed; answer kept", {
          provider: config.provider,
          category: safeError(error).category,
        });
      }
    }
    log().debug("llm.call.finish", {
      model: config.modelId,
      steps: iteration,
      finishReason: lastFinishReason,
      planningRestarts,
      summarizedTurns: condensed.summarizedTurns,
      shortenedToolResults: condensed.shortenedToolResults,
      outputChars: fullText.length,
      durationMs: Date.now() - callStartedAt,
    });
    await rawStreamRecorder?.flush("completed");
    return { fullText };
  } catch (error) {
    internalAbort.abort();
    // Only model-provider failures are eligible for API-key/quota guidance.
    // Tool failures (including pauses) retain their original identity.
    const fatal = runToolsFailure.first
      ? guardAbortShaped(rethrowable(runToolsFailure.first.error, config.label))
      : guardAbortShaped(streamFailure(error, config));
    if (log().debugEnabled()) {
      log().debug("llm.provider_error", {
        model: config.modelId,
        provider: config.provider,
        errorType: fatal instanceof Error ? fatal.name : typeof fatal,
        failureKind: runToolsFailure.first ? null : providerFailureKind(fatal),
        httpStatus: providerFailureStatus(fatal),
        toolFailure: !!runToolsFailure.first,
      });
    }
    await rawStreamRecorder?.flush("error", fatal);
    throw fatal;
  } finally {
    params.abortSignal?.removeEventListener("abort", forwardAbort);
  }
}

export type CompletionJsonSchema = Parameters<typeof AiSdk.jsonSchema>[0];

const STRUCTURED_COMPLETION_PROVIDERS: ReadonlySet<Provider> = new Set([
  "claude", "gemini", "openai", "azure", "mistral", "vertex", "xai",
]);

export async function completeAiSdkText(
  params: {
    systemPrompt?: string;
    user: string;
    prefixCache?: { length: number; key: string };
    jsonSchema?: CompletionJsonSchema;
    maxTokens?: number;
    reasoningEffort?: "none" | "low" | "high" | "max";
    abortSignal?: AbortSignal;
    maxRetries?: number;
  },
  config: AiSdkAdapterConfig,
  meter?: LlmUsageMeter,
): Promise<string> {
  const { generateText, wrapLanguageModel, Output } = await import("ai");
  // Upstream 2f30082a: lightweight completions disable reasoning by default
  // ("none", moved to the nearest supported level). Dev keeps an explicit
  // caller effort (Altien skills ask for "low").
  const completionReasoning = normalizeReasoningLevelForModel(
    config.modelId,
    params.reasoningEffort ?? "none",
  );
  const requested = params.maxTokens ?? 512;
  const kimiEffortOptions: StreamTextProviderOptions | undefined =
    config.provider === "kimi" && params.reasoningEffort
      ? { kimi: { reasoningEffort: params.reasoningEffort === "none" ? "low" : params.reasoningEffort } }
      : undefined;
  const cache = params.prefixCache;
  const cached = cache && withPrefixCacheHints({
    model: config.modelId, systemPrompt: params.systemPrompt ?? "",
    messages: [{ role: "user", content: params.user }], sourcePrefixLength: cache.length,
  }, {
    bedrockCachePoint: config.bedrockCachePoint,
    sourceCachePoint: config.anthropicCachePoint || config.bedrockCachePoint,
  });
  const completionProviderOptions = cache || kimiEffortOptions || config.requestProviderOptions
    ? mergeProviderOptions(cache && promptCacheKeyOptions(cache.key), kimiEffortOptions, config.requestProviderOptions)
    : undefined;
  const jsonSchema = params.jsonSchema;
  const structured = STRUCTURED_COMPLETION_PROVIDERS.has(config.provider)
    || config.bedrockCachePoint || (config.provider === "azure-foundry" && config.anthropicCachePoint);
  // Keep the response as text so metering can record the call even if the
  // provider returns invalid JSON and the caller has to reject the verdict.
  const output = jsonSchema && structured ? {
    ...Output.text(),
    responseFormat: Promise.resolve({ type: "json" as const, schema: jsonSchema }),
  } : undefined;
  await meter?.beforeStep({ system: params.systemPrompt, user: params.user });
  let result: Awaited<ReturnType<typeof generateText>>;
  try {
    result = await generateText({
      model: wrapLanguageModel({ model: config.model, middleware: quotaRefusalRetries() }),
      system: params.systemPrompt,
      ...(cached ? { messages: cached.messages } : { prompt: params.user }),
      ...(output ? { output } : {}),
      abortSignal: params.abortSignal,
      maxOutputTokens: withinCreditReservation(
        alwaysReasons(config.modelId)
          || (config.supportsReasoning !== false && completionReasoning && completionReasoning !== "none")
          ? requested + COMPLETION_REASONING_HEADROOM_TOKENS : requested,
        meter,
      ),
      ...(meter?.reservation || params.maxRetries !== undefined ? { maxRetries: meter?.reservation ? 0 : params.maxRetries } : {}),
      reasoning: config.provider === "kimi" || config.supportsReasoning === false
        ? undefined
        : completionReasoning === "max" ? "xhigh" : completionReasoning,
      // Upstream ba187ea8: the adapter's data-retention options ride on every
      // one-shot request too, merged per namespace with dev's Kimi effort.
      ...(completionProviderOptions
        ? { providerOptions: completionProviderOptions }
        : {}),
    });
  } catch (error) {
    // Upstream 2ada45fb: the provider's own error, unconverted (callers
    // classify it), with whose key was sent recorded on it for the reporting level.
    throw withKeySource(error, config.keySource, config.provider);
  }
  meter?.addStep(result.totalUsage ?? result.usage, result.response?.id);
  // An empty structured answer is a model stop, not JSON: keep why it stopped for the caller.
  if (jsonSchema && !result.text.trim()) throw new EmptyCompletionError(result.finishReason);
  return result.text;
}

/** A structured completion returned no text; `finishReason` is the SDK's stop reason (e.g. "length"). */
export class EmptyCompletionError extends Error {
  constructor(readonly finishReason: string) {
    super("The model returned no text.");
    this.name = "EmptyCompletionError";
  }
}

/**
 * Extra output allowance for one-shot completions on models that always
 * reason (Opus 5.5, Fable 5.1, GPT-6 Astra/Sol 6.1 — directly, or through
 * Bedrock, Vertex, Foundry, Azure or a router). 4,096 matches what
 * @ai-sdk/amazon-bedrock adds on top of a thinking budget for the answer.
 */
export const COMPLETION_REASONING_HEADROOM_TOKENS = 4_096;
