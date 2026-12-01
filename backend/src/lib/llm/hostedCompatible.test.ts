import { afterEach, describe, expect, it, vi } from "vitest";
import { providerForModel, resolveModel } from "./models";
import { completeWithProvider } from "./providers";

function stubFetch() {
  const fetchMock = vi.fn(async () => Response.json({
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

describe("Z.ai, DeepSeek and Cohere", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it.each([
    ["zai/glm-5", { zai: "zai-key" }, "https://api.z.ai/api/paas/v4/chat/completions", "glm-5", "Bearer zai-key"],
    ["deepseek/deepseek-chat", { deepseek: "ds-key" }, "https://api.deepseek.com/chat/completions", "deepseek-chat", "Bearer ds-key"],
    ["cohere/command-a-03-2025", { cohere: "co-key" }, "https://api.cohere.ai/compatibility/v1/chat/completions", "command-a-03-2025", "Bearer co-key"],
  ])("sends %s to its fixed address with the caller's key", async (model, apiKeys, url, upstream, authorization) => {
    vi.stubEnv("LLM_MAX_OUTPUT_TOKENS", "");
    const fetchMock = stubFetch();
    await completeWithProvider({ model, user: "hello", apiKeys });
    const [sentUrl, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(sentUrl)).toBe(url);
    expect(new Headers(init.headers).get("authorization")).toBe(authorization);
    expect(JSON.parse(String(init.body)).model).toBe(upstream);
  });

  it("routes each prefix to its provider and keeps unsafe names out", () => {
    expect(providerForModel("zai/glm-5")).toBe("zai");
    expect(providerForModel("deepseek/deepseek-reasoner")).toBe("deepseek");
    expect(providerForModel("cohere/command-a-03-2025")).toBe("cohere");
    expect(resolveModel("cohere/../secrets", "")).toBe("");
  });

  it("refuses without calling out when no key is configured", async () => {
    vi.stubEnv("KEY_VAULT_NAME", "");
    vi.stubEnv("ZAI_API_KEY", "");
    const fetchMock = stubFetch();
    await expect(completeWithProvider({ model: "zai/glm-5", user: "hello" })).rejects.toThrow("Z.ai is not configured");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
