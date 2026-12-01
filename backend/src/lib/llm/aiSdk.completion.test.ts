import { describe, expect, it } from "vitest";
import { MockLanguageModelV3 } from "ai/test";
import { COMPLETION_REASONING_HEADROOM_TOKENS, completeAiSdkText, EmptyCompletionError, type AiSdkAdapterConfig } from "./aiSdk";

function museReturning(text: string, finishReason: "stop" | "length") {
  const calls: Array<{ maxOutputTokens?: number }> = [];
  const model = new MockLanguageModelV3({
    doGenerate: async (options) => {
      calls.push({ maxOutputTokens: options.maxOutputTokens });
      return {
        content: text ? [{ type: "text", text }] : [],
        finishReason: { unified: finishReason, raw: finishReason },
        usage: {
          inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
          outputTokens: { total: 2048, text: 0, reasoning: 2048 },
        },
        warnings: [],
      };
    },
  });
  // Muse is sent no reasoning setting, as Mike's Meta adapter does.
  const config = { provider: "meta", label: "Meta (Muse)", model, modelId: "meta/muse-spark-1.3", supportsReasoning: false };
  return { calls, config: config as unknown as AiSdkAdapterConfig };
}

const schema = { type: "object", properties: { verdict: { type: "string" } } } as const;

describe("one-shot completions on a model that always reasons", () => {
  it("leaves room for Muse's reasoning on top of the answer limit", async () => {
    const { calls, config } = museReturning('{"verdict":"pass"}', "stop");
    await completeAiSdkText({ user: "x", maxTokens: 2048 }, config);
    expect(calls[0].maxOutputTokens).toBe(2048 + COMPLETION_REASONING_HEADROOM_TOKENS);
  });

  it("reports a structured answer that reasoning used up as a length stop", async () => {
    const { config } = museReturning("", "length");
    await expect(completeAiSdkText({ user: "x", jsonSchema: schema, maxTokens: 2048 }, config))
      .rejects.toMatchObject({ name: "EmptyCompletionError", finishReason: "length" });
    await expect(completeAiSdkText({ user: "x", jsonSchema: schema }, config)).rejects.toBeInstanceOf(EmptyCompletionError);
  });
});
