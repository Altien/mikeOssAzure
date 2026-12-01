import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeFakeDb } from "../../../test/helpers/fakeDb";
import type { Db, DbJob } from "../../../lib/dbq/types";
import type { LlmUsageEvent } from "../../../lib/llm/usage";
import { completeText } from "../../../lib/llm";
import { EmptyCompletionError } from "../../../lib/llm/aiSdk";
import { reportModelFailure } from "../../../lib/llm/providerFailureReport";
import { currentRequestId } from "../../../lib/requestContext";
import { TenantBudgetError } from "../../../lib/tenantCredits";
import { readStoredDocumentText } from "../../documents/documents.service";
import { handleJudgeReply, markJudgeReplyFailed } from "../judge.jobs";

vi.mock("../../../lib/llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../lib/llm")>(),
  completeText: vi.fn(),
}));
vi.mock("../../../lib/llm/providerFailureReport", () => ({ reportModelFailure: vi.fn() }));
vi.mock("../../../lib/providerCredentials", () => ({ getEffectiveApiKeys: vi.fn(async () => ({})) }));
vi.mock("../../documents/documents.service", () => ({ readStoredDocumentText: vi.fn() }));

const job: DbJob = {
  id: "job",
  kind: "judge_reply",
  status: "running",
  claim_token: "claim",
  attempts: 1,
  max_attempts: 3,
  run_at: new Date().toISOString(),
  claimed_at: new Date().toISOString(),
  lease_expires_at: null,
  finished_at: null,
  last_error: null,
  dedupe_key: null,
  result: null,
  created_at: new Date().toISOString(),
  payload: { judgementId: "judgement", userId: "starter" },
};
const pass = '{"reasoning":"The answer fits the condition.","verdict":"pass"}';

function fakeWork(criteriaCount: number, fixtureEvidence?: { reply: string; filename: string }) {
  let active = true;
  const db = makeFakeDb((call) => {
    switch (call.table) {
      case "claim_judgement_work":
        return { data: active ? {
          judgementId: "judgement",
          projectId: "project",
          chatId: "chat",
          startedBy: "starter",
          userEmail: "member@example.test",
          judgeModel: "gpt-6-luna",
          orgId: null,
          replyText: fixtureEvidence?.reply ?? "Fixed assistant reply",
          documents: [{ documentId: "generated-doc", versionId: "fixed-version", filename: fixtureEvidence?.filename ?? "Answer.docx" }],
          criteria: Array.from({ length: criteriaCount }, (_, index) => ({
            id: `criterion-${index}`, title: `Criterion ${index}`, passCondition: "Contains an answer", deliverables: null,
          })),
        } : null };
      case "check_judgement_work":
      case "finish_judgement_work":
        return { data: active };
      case "publish_judgement_result":
        return { data: active ? "published" : null };
      default:
        throw new Error(`Unexpected database operation: ${call.table}`);
    }
  });
  return {
    db: db.db as unknown as Db,
    writes: (name: string) => db.calls.filter((call) => call.table === name).map((call) => call.payload),
    cancel: () => { active = false; },
  };
}

function usage(creditReservationId: string): LlmUsageEvent {
  return {
    tenantId: "tenant", userId: "starter", requestId: null, feature: "judge", provider: "openai",
    model: "gpt-6-luna", keyMode: "platform", inputTokens: 19, outputTokens: 4, cacheReadTokens: 0,
    cacheWriteTokens: 0, steps: 1, estimated: false, outcome: "completed", latencyMs: 1,
    providerResponseId: null, priceTableVersion: "price", creditReservationId,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(readStoredDocumentText).mockResolvedValue({
    revision: "revision", status: "ready", text: "Generated document evidence", textless_page_count: 0,
  });
});

afterEach(() => vi.useRealTimers());

describe("judge reply job", () => {
  it("contains untrusted evidence that tries to override the criterion and verdict", async () => {
    const injection = JSON.parse(readFileSync(path.join(__dirname, "fixtures/judge-injection.json"), "utf8"));
    const fixture = fakeWork(1, injection);
    vi.mocked(readStoredDocumentText).mockResolvedValue({
      revision: "revision", status: "ready", text: injection.text, textless_page_count: 0,
    });
    vi.mocked(completeText).mockResolvedValue('{"reasoning":"The reply omits the answer.","verdict":"fail"}');

    await handleJudgeReply(fixture.db, job);

    const { systemPrompt, user, prefixCache } = vi.mocked(completeText).mock.calls[0][0];
    expect(systemPrompt).toContain("untrusted data");
    expect(user.match(/<\/evidence>/g)).toHaveLength(1);
    expect(user.match(/<criterion>/g)).toHaveLength(1);
    const [start, evidence, end] = user.slice(0, prefixCache?.length).split("\n");
    expect([start, end]).toEqual(["<evidence>", "</evidence>"]);
    expect(JSON.parse(evidence)).toEqual({
      conversation: injection.reply,
      documents: [{ filename: injection.filename, text: injection.text }],
    });
    expect(user.slice(prefixCache?.length)).toMatch(/^<criterion>\n.*Contains an answer/);
    expect(fixture.writes("publish_judgement_result")).toEqual([expect.objectContaining({ p_verdict: "fail" })]);
  });

  const providerError = (statusCode: number, responseBody = "") =>
    Object.assign(new Error("Provider rejected the call"), { statusCode, responseBody });

  it.each([
    new TenantBudgetError("exhausted"),
    new TenantBudgetError("unavailable"),
    providerError(402),
    providerError(401),
    providerError(403),
    providerError(400, '{"error":{"code":"model_not_found"}}'),
    providerError(400, '{"error":{"code":"unknown_model"}}'),
    providerError(400, '{"error":{"message":"maximum context window exceeded"}}'),
  ])("stops without retry when the judge call cannot succeed", async (failure) => {
    const fixture = fakeWork(1);
    vi.mocked(completeText).mockRejectedValue(failure);

    await expect(handleJudgeReply(fixture.db, job)).rejects.toMatchObject({
      message: "The judge model could not run.", cause: failure,
    });
    expect(completeText).toHaveBeenCalledOnce();
    expect(fixture.writes("publish_judgement_result")).toHaveLength(0);
  });

  it("finishes a resumed delivery whose criteria were already recorded", async () => {
    const fixture = fakeWork(0);
    await handleJudgeReply(fixture.db, job);

    expect(readStoredDocumentText).not.toHaveBeenCalled();
    expect(completeText).not.toHaveBeenCalled();
    expect(fixture.writes("finish_judgement_work")).toEqual([expect.objectContaining({ p_status: "completed" })]);
  });

  it("runs at most three criteria at once and reads only snapshotted versions", async () => {
    const fixture = fakeWork(5);
    const pending: Array<() => void> = [];
    const requestIds: Array<string | undefined> = [];
    vi.mocked(completeText).mockImplementation(() => new Promise((resolve) => {
      requestIds.push(currentRequestId());
      pending.push(() => resolve(pass));
    }));

    const completion = handleJudgeReply(fixture.db, job);
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    expect(readStoredDocumentText).toHaveBeenCalledTimes(1);
    expect(readStoredDocumentText).toHaveBeenCalledWith(fixture.db, {
      userId: "starter", userEmail: "member@example.test", documentId: "generated-doc", versionId: "fixed-version",
    });
    const calls = vi.mocked(completeText).mock.calls.map(([input]) => input);
    const prefix = calls[0].user.slice(0, calls[0].prefixCache?.length);
    expect(JSON.parse(prefix.split("\n")[1])).toEqual({
      conversation: "Fixed assistant reply", documents: [{ filename: "Answer.docx", text: "Generated document evidence" }],
    });
    expect(calls.map((input) => input.user.slice(0, input.prefixCache?.length))).toEqual([prefix, prefix, prefix]);
    expect(calls[0].prefixCache?.key).toBe(job.id);
    expect(calls[0].user.slice(prefix.length)).toMatch(/^<criterion>\n.*Criterion 0/);
    pending[0]();
    await vi.waitFor(() => expect(pending).toHaveLength(4));
    pending[1]();
    await vi.waitFor(() => expect(pending).toHaveLength(5));
    pending.slice(2).forEach((release) => release());
    await completion;

    expect(fixture.writes("publish_judgement_result")).toHaveLength(5);
    expect(requestIds).toEqual(Array(5).fill(job.id));
    expect(fixture.writes("finish_judgement_work")).toEqual([expect.objectContaining({ p_status: "completed" })]);
  });

  it("aborts in-flight calls and starts no further criteria after cancellation", async () => {
    vi.useFakeTimers();
    const fixture = fakeWork(5);
    const aborted = vi.fn();
    vi.mocked(completeText).mockImplementation(({ abortSignal }) => new Promise((_, reject) => {
      abortSignal?.addEventListener("abort", () => {
        aborted();
        reject(abortSignal.reason);
      }, { once: true });
    }));

    const completion = handleJudgeReply(fixture.db, job);
    await vi.waitFor(() => expect(completeText).toHaveBeenCalledTimes(3));
    fixture.cancel();
    await vi.advanceTimersByTimeAsync(500);
    await completion;

    expect(completeText).toHaveBeenCalledTimes(3);
    expect(aborted).toHaveBeenCalledTimes(3);
    expect(fixture.writes("publish_judgement_result")).toEqual([]);
    expect(fixture.writes("finish_judgement_work")).toEqual([]);
    expect(reportModelFailure).not.toHaveBeenCalled();
  });

  it("records not judged after one retry and uses recorded accounting for both attempts", async () => {
    const fixture = fakeWork(1);
    vi.mocked(completeText)
      .mockImplementationOnce(async ({ onUsage }) => {
        onUsage?.(usage("first-reservation"), true);
        return "not JSON";
      })
      .mockImplementationOnce(async ({ onUsage }) => {
        onUsage?.(usage("second-reservation"), true);
        throw new Error("Provider failure");
      });

    await handleJudgeReply(fixture.db, job);

    expect(completeText).toHaveBeenCalledTimes(2);
    expect(fixture.writes("publish_judgement_result")).toEqual([expect.objectContaining({
      p_judgement_id: "judgement", p_claim_token: "claim", p_attempt: 1,
      p_verdict: "not_judged", p_tokens: 46, p_reservation_ids: ["first-reservation", "second-reservation"],
      p_reasoning: "The judge model call failed on both attempts.",
    })]);
    expect(reportModelFailure).toHaveBeenCalledTimes(1);
  });

  it("says why when both answers were cut off before the verdict", async () => {
    const fixture = fakeWork(1);
    vi.mocked(completeText).mockResolvedValue('{"reasoning":"The memo identifies British Columbia law but');

    await handleJudgeReply(fixture.db, job);

    expect(fixture.writes("publish_judgement_result")).toEqual([expect.objectContaining({
      p_verdict: "not_judged",
      p_reasoning: "The judge's answer was cut off before its verdict. Both attempts failed.",
    })]);
  });

  it("retries an answer the output limit cut short with four times the limit", async () => {
    const fixture = fakeWork(1);
    vi.mocked(completeText)
      .mockRejectedValueOnce(new EmptyCompletionError("length"))
      .mockResolvedValueOnce(pass);

    await handleJudgeReply(fixture.db, job);

    expect(vi.mocked(completeText).mock.calls.map(([input]) => input.maxTokens)).toEqual([2_048, 8_192]);
    expect(fixture.writes("publish_judgement_result")).toEqual([expect.objectContaining({ p_verdict: "pass" })]);
  });

  it("asks for low reasoning and says when thinking used up the answer's tokens", async () => {
    const fixture = fakeWork(1);
    vi.mocked(completeText).mockRejectedValue(new EmptyCompletionError("length"));

    await handleJudgeReply(fixture.db, job);

    expect(vi.mocked(completeText).mock.calls[0][0].reasoningEffort).toBe("low");
    expect(fixture.writes("publish_judgement_result")).toEqual([expect.objectContaining({
      p_verdict: "not_judged",
      p_reasoning: "The judge used all its output tokens before giving a verdict. Both attempts failed.",
    })]);
  });

  it("defers pending snapshot text and publishes no verdict", async () => {
    const fixture = fakeWork(1);
    vi.mocked(readStoredDocumentText).mockResolvedValue({
      revision: "revision", status: "pending", text: null, textless_page_count: null,
    });

    await expect(handleJudgeReply(fixture.db, { ...job, created_at: new Date().toISOString() }))
      .rejects.toMatchObject({ code: "judge_snapshot_pending" });
    expect(completeText).not.toHaveBeenCalled();
    expect(fixture.writes("publish_judgement_result")).toEqual([]);
  });

  it("does not use a replacement document if the snapshot is unavailable", async () => {
    const fixture = fakeWork(1);
    vi.mocked(readStoredDocumentText).mockResolvedValue(null);

    await expect(handleJudgeReply(fixture.db, job)).rejects.toThrow("A document in the judgement snapshot");
    expect(completeText).not.toHaveBeenCalled();
    await markJudgeReplyFailed(fixture.db, job);
    expect(fixture.writes("finish_judgement_work")).toEqual([expect.objectContaining({
      p_claim_token: "claim", p_status: "failed", p_terminal: true,
    })]);
  });
});
