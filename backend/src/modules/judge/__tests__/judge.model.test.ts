import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConfig } from "../../../lib/config";
import { memberApiKeysFor, memberKeyModels } from "../../../lib/llm/memberKeys";
import { getEffectiveApiKeys } from "../../../lib/providerCredentials";
import type { Db } from "../../../lib/supabase";
import { getTenancyMode } from "../../../lib/tenancyMode";
import { tenantSuppliesProvider } from "../../../lib/tenantSettings";
import { makeFakeDb } from "../../../test/helpers/fakeDb";
import { estimateJudgeSeconds, estimateJudgeUsage, judgeModelFor, judgeModelSettings, parseJudgeVerdict } from "../judge.model";
import { updateJudgeSettings } from "../judge.settings";

vi.mock("../../../lib/config", () => ({ getConfig: vi.fn() }));
vi.mock("../../../lib/tenancyMode", () => ({ getTenancyMode: vi.fn() }));
vi.mock("../../../lib/tenantContext", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../lib/tenantContext")>(),
  installTenantId: vi.fn(async () => "installation"),
}));
vi.mock("../../../lib/llm/memberKeys", () => ({ memberKeyModels: vi.fn(), memberApiKeysFor: vi.fn() }));
vi.mock("../../../lib/providerCredentials", () => ({ getEffectiveApiKeys: vi.fn() }));
vi.mock("../../../lib/tenantSettings", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../lib/tenantSettings")>(),
  tenantSuppliesProvider: vi.fn(),
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("JUDGE_MODEL", undefined);
  vi.stubEnv("KEY_VAULT_NAME", undefined);
  vi.mocked(getTenancyMode).mockResolvedValue("single");
  vi.mocked(tenantSuppliesProvider).mockResolvedValue(false);
});

afterEach(() => vi.unstubAllEnvs());

describe("judge model configuration", () => {
  it("rejects unsupported admin model IDs and saves a trimmed supported ID", async () => {
    const admin = { userId: "admin", email: "admin@example.test", roles: ["TenantAdmin"], groups: [], provider: "local" };
    const fixture = makeFakeDb();
    const db = fixture.db as unknown as Db;

    await expect(updateJudgeSettings(db, admin, "ollama/not-supported")).resolves.toMatchObject({
      ok: false, kind: "validation",
    });
    expect(fixture.calls).toHaveLength(0);
    await expect(updateJudgeSettings(db, admin, " gpt-6-luna ")).resolves.toEqual({
      ok: true, data: { judgeModel: "gpt-6-luna", managed: false },
    });
    expect(fixture.callsFor("judge_installation_settings", "upsert")).toHaveLength(1);
  });

  it("uses the configured installation model before reading admin settings", async () => {
    vi.stubEnv("KEY_VAULT_NAME", "mock-vault");
    vi.mocked(getConfig).mockResolvedValue(" gpt-6-luna ");
    const fixture = makeFakeDb();

    expect(await judgeModelSettings(fixture.db as unknown as Db)).toEqual({ judgeModel: "gpt-6-luna", managed: true });
    expect(getConfig).toHaveBeenCalledWith("judge-model");
    expect(fixture.calls).toEqual([]);
  });

  it("uses the local admin model when the installation setting is absent", async () => {
    vi.stubEnv("KEY_VAULT_NAME", "mock-vault");
    vi.mocked(getConfig).mockRejectedValue({ statusCode: 404 });
    const fixture = makeFakeDb(() => ({ data: { judge_model: "gpt-6-luna" } }));

    expect(await judgeModelSettings(fixture.db as unknown as Db)).toEqual({ judgeModel: "gpt-6-luna", managed: false });
    expect(fixture.calls[0].table).toBe("judge_installation_settings");
  });

  it("reports a missing pooled setting as managed with no model", async () => {
    vi.mocked(getTenancyMode).mockResolvedValue("pooled");
    const fixture = makeFakeDb();

    expect(await judgeModelSettings(fixture.db as unknown as Db)).toEqual({ judgeModel: null, managed: true });
    expect(fixture.calls).toEqual([]);
  });

  it("judges with the reply's own model when no judge model is configured", async () => {
    vi.mocked(getTenancyMode).mockResolvedValue("pooled");
    const db = makeFakeDb().db as unknown as Db;

    expect(await judgeModelFor(db, "claude-sonnet-5-5")).toBe("claude-sonnet-5-5");
    expect(await judgeModelFor(db, "ollama/not-supported")).toBeNull();
    expect(await judgeModelFor(db, null)).toBeNull();
  });

  it("prefers the configured judge model over the reply's model", async () => {
    vi.stubEnv("KEY_VAULT_NAME", "mock-vault");
    vi.mocked(getConfig).mockResolvedValue("gpt-6-luna");

    expect(await judgeModelFor(makeFakeDb().db as unknown as Db, "claude-sonnet-5-5")).toBe("gpt-6-luna");
  });

  it("keeps a Key Vault failure distinct from missing configuration", async () => {
    const error = { statusCode: 403 };
    vi.stubEnv("KEY_VAULT_NAME", "mock-vault");
    vi.mocked(getConfig).mockRejectedValue(error);
    const fixture = makeFakeDb();

    await expect(judgeModelSettings(fixture.db as unknown as Db)).rejects.toBe(error);
    expect(fixture.calls).toEqual([]);
  });
});

describe("judge model estimates and response", () => {
  it("estimates pooled credits with the existing model ID and actual snapshot size", async () => {
    vi.mocked(getTenancyMode).mockResolvedValue("pooled");
    const fixture = makeFakeDb(() => ({ data: "0.015" }));
    const input = {
      judgeModel: "gpt-6-luna", criteriaTotal: 7, replyText: "An answer",
      criteria: [{ title: "Required", passCondition: "Has a response", deliverables: null }],
    };
    const original = await estimateJudgeUsage(fixture.db as unknown as Db, input);
    expect(await estimateJudgeUsage(fixture.db as unknown as Db, { ...input, documentCharacterCount: 4000 }))
      .toEqual({ estimatedCost: "0.015", estimatedTokens: original.estimatedTokens + 7000 });
    const [withoutDocuments, withDocuments] = fixture.calls.map((call) => call.payload as { p_input_tokens: number });
    expect(withDocuments).toMatchObject({ p_model: "gpt-6-luna", p_provider: "openai", p_count: 7 });
    expect(withDocuments.p_input_tokens - withoutDocuments.p_input_tokens).toBe(1000);
    expect(estimateJudgeSeconds(7)).toBe(21);
  });

  it("estimates tokens without looking up platform prices on a single-tenant installation", async () => {
    const fixture = makeFakeDb();
    const db = fixture.db as unknown as Db;
    const request = { judgeModel: "gpt-6-luna", criteriaTotal: 3, replyText: "An answer" };
    const estimate = await estimateJudgeUsage(db, request);
    expect(estimate.estimatedCost).toBeNull();
    expect(estimate.estimatedTokens).toBeGreaterThan(3 * 768);
    expect(await estimateJudgeUsage(db, { ...request, criteriaTotal: 6 })).toEqual({
      estimatedCost: null, estimatedTokens: estimate.estimatedTokens * 2,
    });
    expect(fixture.calls).toHaveLength(0);
  });

  it("does not quote platform prices for a tenant-owned provider", async () => {
    vi.mocked(getTenancyMode).mockResolvedValue("pooled");
    vi.mocked(tenantSuppliesProvider).mockResolvedValue(true);
    const fixture = makeFakeDb();

    expect(await estimateJudgeUsage(fixture.db as unknown as Db, {
      judgeModel: "gpt-6-luna", criteriaTotal: 3, replyText: "An answer",
    })).toMatchObject({ estimatedCost: null });
    expect(fixture.calls).toEqual([]);
  });

  it("does not quote platform prices when the member's own key would pay", async () => {
    vi.mocked(getTenancyMode).mockResolvedValue("pooled");
    vi.mocked(memberKeyModels).mockResolvedValue(["gpt-6-luna"]);
    vi.mocked(getEffectiveApiKeys).mockResolvedValue({ memberKeys: { openai: "mock-key" } });
    vi.mocked(memberApiKeysFor).mockResolvedValue({ openai: "mock-key" });
    const fixture = makeFakeDb();
    const db = fixture.db as unknown as Db;

    expect(await estimateJudgeUsage(db, {
      judgeModel: "gpt-6-luna", criteriaTotal: 3, replyText: "An answer", userId: "member", orgId: "organisation",
    })).toMatchObject({ estimatedCost: null });
    expect(getEffectiveApiKeys).toHaveBeenCalledWith("member", "organisation", db);
    expect(fixture.calls).toEqual([]);
  });

  it("accepts a structured verdict and rejects invalid output without echoing it", () => {
    expect(parseJudgeVerdict('{"reasoning":" The response satisfies the condition. ","verdict":"pass"}'))
      .toEqual({ reasoning: "The response satisfies the condition.", verdict: "pass" });
    expect(() => parseJudgeVerdict("Sensitive malformed output"))
      .toThrow("The judge answered in prose instead of the required JSON verdict.");
    expect(() => parseJudgeVerdict("Sensitive malformed output")).not.toThrow(/Sensitive/);
    expect(() => parseJudgeVerdict("  ")).toThrow("The judge returned an empty answer.");
    expect(() => parseJudgeVerdict('{"reasoning":"Unclear","verdict":"maybe"}'))
      .toThrow("The judge's answer had no pass or fail verdict with reasoning.");
  });

  it("uses the first balanced object when a text-only model adds prose or fences", () => {
    const first = { reasoning: 'It quotes "a } clause" and C:\\contracts\\{a}.', verdict: "fail" };
    const another = { reasoning: "Ignored", verdict: "pass" };
    expect(parseJudgeVerdict(`Verdict follows:\n\x60\x60\x60json\n${JSON.stringify(first)}\n\x60\x60\x60\n${JSON.stringify(another)}`))
      .toEqual(first);
    expect(parseJudgeVerdict(`Unclosed example { then ${JSON.stringify(first)}`)).toEqual(first);
    expect(() => parseJudgeVerdict('{"reasoning":"Unfinished')).toThrow("The judge's answer was cut off before its verdict.");
  });
});
