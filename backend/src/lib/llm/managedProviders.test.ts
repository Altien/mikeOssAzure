import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  isValidManagedModelList,
  MANAGED_BASE_URL_PATTERN,
  MANAGED_MODELS_PATTERN,
  managedProviderCatalog,
  parseManagedModels,
} from "./managedProviders";
import { providerForModel, resolveModel } from "./models";
import { completeWithProvider, streamWithProvider } from "./providers";
import { validBaseUrl } from "./registry";
import { hasApiKeyForModel, resolveEffectiveChatModel } from "../modelSelection";

const META = { META_API_KEY: "org-meta-key", META_MODELS: "muse-spark-1.1, vendor/muse-small" };
const PROXIED = { ...META, META_BASE_URL: "https://meta-proxy.example.test/api/v1/" };

function stubAll(values: Record<string, string>) {
  for (const [name, value] of Object.entries(values)) vi.stubEnv(name, value);
}

function completion() {
  return Response.json({
    object: "chat.completion",
    choices: [{ index: 0, message: { role: "assistant", content: "A title" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
  });
}

function stubFetch() {
  const fetchMock = vi.fn(async () => completion());
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function sentRequest(fetchMock: ReturnType<typeof stubFetch>) {
  const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
  const headers = new Headers(init.headers);
  return { url: String(url), authorization: headers.get("authorization"), body: JSON.parse(String(init.body)) };
}

describe("administrator-entered providers", () => {
  beforeEach(() => {
    stubAll({
      KEY_VAULT_NAME: "",
      META_API_KEY: "",
      META_BASE_URL: "",
      META_MODELS: "",
      LLM_MAX_OUTPUT_TOKENS: "",
    });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("routes the meta/ prefix to Meta and keeps unsafe names out", () => {
    expect(providerForModel("meta/muse-spark-1.1")).toBe("meta");
    expect(resolveModel("meta/vendor/muse-small", "")).toBe("meta/vendor/muse-small");
    expect(resolveModel("meta/../secrets", "")).toBe("");
    // TokenJuice closed in 2026-11: a chat that saved one of its ids falls back.
    expect(resolveModel("tokenjuice/juice-large", "")).toBe("");
  });

  it("calls the configured URL and model with the organisation key, never a personal one", async () => {
    stubAll(PROXIED);
    const fetchMock = stubFetch();
    await completeWithProvider({
      model: "meta/vendor/muse-small",
      user: "hello",
      apiKeys: { meta: "personal-key" },
    });
    const sent = sentRequest(fetchMock);
    expect(sent.url).toBe("https://meta-proxy.example.test/api/v1/chat/completions");
    expect(sent.authorization).toBe("Bearer org-meta-key");
    expect(sent.body.model).toBe("vendor/muse-small");
  });

  it("sends no output limit unless an operator sets one", async () => {
    stubAll(META);
    async function streamedLimit(model: string) {
      const fetchMock = vi.fn(async () => new Response(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
        { headers: { "Content-Type": "text/event-stream" } },
      ));
      vi.stubGlobal("fetch", fetchMock);
      await streamWithProvider({ model, systemPrompt: "", messages: [{ role: "user", content: "hello" }] });
      return sentRequest(fetchMock as never).body.max_tokens;
    }

    expect(await streamedLimit("meta/muse-spark-1.1")).toBeUndefined();

    vi.stubEnv("LLM_MAX_OUTPUT_TOKENS", "2048");
    expect(await streamedLimit("meta/muse-spark-1.1")).toBe(2048);
  });

  it("uses Meta's default URL only while meta-base-url is unset", async () => {
    stubAll(META);
    const fetchMock = stubFetch();
    await completeWithProvider({ model: "meta/muse-spark-1.1", user: "hello" });
    expect(sentRequest(fetchMock).url).toBe("https://api.meta.ai/v1/chat/completions");
    expect(sentRequest(fetchMock).authorization).toBe("Bearer org-meta-key");

    vi.stubEnv("META_BASE_URL", "https://meta-proxy.example.test/v2");
    const overridden = stubFetch();
    await completeWithProvider({ model: "meta/muse-spark-1.1", user: "hello" });
    expect(sentRequest(overridden).url).toBe("https://meta-proxy.example.test/v2/chat/completions");
  });

  it("asks for usage when streaming and sends no reasoning", async () => {
    stubAll(META);
    const fetchMock = vi.fn(async () => new Response(
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
      { headers: { "Content-Type": "text/event-stream" } },
    ));
    vi.stubGlobal("fetch", fetchMock);
    await streamWithProvider({
      model: "meta/muse-spark-1.1",
      systemPrompt: "",
      messages: [{ role: "user", content: "hello" }],
      reasoning: "high",
    });
    const { body } = sentRequest(fetchMock as never);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.reasoning_effort).toBeUndefined();
  });

  it.each([
    ["meta/muse-spark-1.1", {}, "meta-api-key"],
    ["meta/muse-spark-1.1", { META_API_KEY: "k" }, "meta-models"],
  ])("sends an administrator to /install for an absent setting of %s (%#)", async (model, env, secret) => {
    stubAll(env);
    const fetchMock = stubFetch();
    const failure = completeWithProvider({ model, user: "hello" });
    await expect(failure).rejects.toThrow(secret);
    await expect(failure).rejects.toThrow("/install");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses a model the administrator did not list, on the organisation's key", async () => {
    stubAll(META);
    const fetchMock = stubFetch();
    await expect(completeWithProvider({ model: "meta/expensive", user: "hello" }))
      .rejects.toThrow("meta-models");
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await hasApiKeyForModel("meta/expensive", { meta: "org-meta-key" })).toBe(false);
    expect(await hasApiKeyForModel("meta/muse-spark-1.1", { meta: "org-meta-key" })).toBe(true);
  });

  it("tells chat which setting is missing rather than asking the user for a key", async () => {
    stubAll({ META_API_KEY: "k" });
    const result = await resolveEffectiveChatModel({
      requested: "meta/muse-spark-1.1",
      apiKeys: {},
      userId: "user-1",
      db: {} as never,
    });
    expect(result).toMatchObject({ ok: false, status: 422, code: "missing_api_key" });
    expect(result).toHaveProperty("detail", expect.stringContaining("meta-models"));
    expect(result).toHaveProperty("detail", expect.stringContaining("/install"));
  });

  it.each([
    "ftp://meta.example.test/v1",
    "https://user:pass@meta.example.test/v1",
    "https://meta.example.test/v1?key=1",
    "https://meta.example.test/v1#top",
    "not a url",
  ])("rejects the bad base URL %s without calling it or falling back to the default", async (bad) => {
    stubAll({ ...META, META_BASE_URL: bad });
    const fetchMock = stubFetch();
    await expect(completeWithProvider({ model: "meta/muse-spark-1.1", user: "hello" }))
      .rejects.toThrow(/invalid base URL.*meta-base-url/);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await managedProviderCatalog()).toEqual([]);
    expect(validBaseUrl(bad)).toBe(false);
  });

  it("offers models only once key and model names are set (the URL has a default)", async () => {
    expect(await managedProviderCatalog()).toEqual([]);
    vi.stubEnv("META_API_KEY", META.META_API_KEY);
    expect(await managedProviderCatalog()).toEqual([]);
    vi.stubEnv("META_MODELS", META.META_MODELS);
    expect(await managedProviderCatalog()).toEqual([
      { id: "meta/muse-spark-1.1", label: "muse-spark-1.1", group: "Meta (Muse)" },
      { id: "meta/vendor/muse-small", label: "vendor/muse-small", group: "Meta (Muse)" },
    ]);
  });

  it("parses model lists and rejects names unsafe in a URL", () => {
    expect(parseManagedModels(" a-1,  b.2 ,a-1\nvendor/c ")).toEqual(["a-1", "b.2", "vendor/c"]);
    expect(parseManagedModels("good, ../bad, a?b")).toEqual(["good"]);
    expect(isValidManagedModelList("good, vendor/ok")).toBe(true);
    expect(isValidManagedModelList("good, a?b")).toBe(false);
    expect(isValidManagedModelList(" , ")).toBe(false);
  });

  it("keeps the browser patterns valid under the HTML pattern attribute's v flag", () => {
    const url = new RegExp(MANAGED_BASE_URL_PATTERN, "v");
    expect(url.test("https://api.meta.ai/v1")).toBe(true);
    expect(url.test("http://host.example.test:8080")).toBe(true);
    expect(url.test("https://user@host.example.test/v1")).toBe(false);
    expect(url.test("https://host.example.test/v1?x=1")).toBe(false);
    const models = new RegExp(MANAGED_MODELS_PATTERN, "v");
    expect(models.test("muse-spark-1.1, vendor/model:free")).toBe(true);
    expect(models.test("a?b")).toBe(false);
  });
});
