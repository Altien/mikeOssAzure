import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NonRetryableJobError } from "../../../lib/dbq/runner";
import { DbJobDeferredError, type Db, type DbJob } from "../../../lib/dbq/types";
import { completeText } from "../../../lib/llm";
import { reportModelFailure } from "../../../lib/llm/providerFailureReport";
import { makeFakeDb } from "../../../test/helpers/fakeDb";
import { handleJudgeReply } from "../judge.jobs";

vi.mock("../../../lib/llm", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../lib/llm")>(),
  completeText: vi.fn(),
}));
vi.mock("../../../lib/llm/providerFailureReport", () => ({ reportModelFailure: vi.fn() }));
vi.mock("../../../lib/providerCredentials", () => ({ getEffectiveApiKeys: vi.fn(async () => ({})) }));
vi.mock("../../documents/documents.service", () => ({ readStoredDocumentText: vi.fn() }));

const startedAt = "2026-01-01T00:00:00.000Z";
const firstClaim: DbJob = {
  id: "job",
  kind: "judge_reply",
  payload: { judgementId: "judgement" },
  status: "running",
  attempts: 1,
  max_attempts: 3,
  run_at: startedAt,
  claimed_at: startedAt,
  claim_token: "first-claim",
  lease_expires_at: null,
  finished_at: null,
  last_error: null,
  dedupe_key: null,
  result: null,
  created_at: startedAt,
};
const pass = '{"reasoning":"The answer fits the condition.","verdict":"pass"}';

type ClaimArgs = { p_attempt: number; p_claim_token: string | null };
type PublishArgs = ClaimArgs & { p_criterion_id: string; p_verdict: string };

function judgement(criterionCount: number) {
  let owner = firstClaim;
  let deleted = false;
  let consecutiveFailures = 0;
  const published = new Map<string, PublishArgs>();
  const criteria = Array.from({ length: criterionCount }, (_, index) => ({
    id: `criterion-${index}`,
    title: `Criterion ${index}`,
    passCondition: "Contains an answer",
    deliverables: null,
  }));
  const fake = makeFakeDb(({ table, payload }) => {
    const claim = payload as ClaimArgs;
    const current = !deleted && consecutiveFailures < 5
      && claim.p_claim_token === owner.claim_token && claim.p_attempt === owner.attempts;
    switch (table) {
      case "claim_judgement_work":
        return { data: current ? {
          judgementId: "judgement",
          projectId: "project",
          chatId: "chat",
          startedBy: "starter",
          userEmail: null,
          judgeModel: "gpt-6-luna",
          orgId: null,
          replyText: "Fixed assistant reply",
          documents: [],
          criteria: criteria.filter(({ id }) => !published.has(id)),
        } : null };
      case "check_judgement_work":
      case "finish_judgement_work":
        return { data: current };
      case "publish_judgement_result": {
        if (!current) return { data: null };
        const result = payload as PublishArgs;
        if (published.has(result.p_criterion_id)) throw new Error("A criterion was published twice");
        published.set(result.p_criterion_id, result);
        consecutiveFailures = result.p_verdict === "not_judged" ? consecutiveFailures + 1 : 0;
        return { data: consecutiveFailures === 5 ? "failed" : "published" };
      }
      default:
        throw new Error(`Unexpected database operation: ${table}`);
    }
  });
  return {
    db: fake.db as unknown as Db,
    rpcArgs: (name: string) => fake.callsFor(name, "rpc").map(({ payload }) => payload),
    published,
    delete: () => { deleted = true; },
    reclaim: () => {
      owner = { ...firstClaim, claim_token: "next-claim" };
      return owner;
    },
  };
}

function holdProviderCalls({ ignoreFirstAbort = false } = {}) {
  const pending: Array<{ resolve: () => void; reject: (error: unknown) => void }> = [];
  const aborted = vi.fn();
  vi.mocked(completeText).mockImplementation(({ abortSignal }) => new Promise((resolve, reject) => {
    const index = pending.length;
    abortSignal?.addEventListener("abort", () => {
      aborted(index);
      if (!ignoreFirstAbort || index !== 0) reject(abortSignal.reason);
    }, { once: true });
    pending.push({ resolve: () => resolve(pass), reject });
  }));
  return { pending, aborted };
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(startedAt));
});

afterEach(() => vi.useRealTimers());

describe("judge delivery", () => {
  it("aborts on deletion and discards a late provider response", async () => {
    const fixture = judgement(6);
    const { pending, aborted } = holdProviderCalls({ ignoreFirstAbort: true });

    const delivery = handleJudgeReply(fixture.db, firstClaim);
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    fixture.delete();
    await vi.advanceTimersByTimeAsync(500);
    expect(aborted).toHaveBeenCalledTimes(3);
    pending[0].resolve();
    await delivery;

    expect(completeText).toHaveBeenCalledTimes(3);
    expect(reportModelFailure).not.toHaveBeenCalled();
    expect(fixture.rpcArgs("publish_judgement_result")).toEqual([]);
    expect(fixture.rpcArgs("finish_judgement_work")).toEqual([]);
  });

  it("stops the old delivery when a new claim token fences its publish", async () => {
    const fixture = judgement(6);
    const { pending, aborted } = holdProviderCalls();

    const delivery = handleJudgeReply(fixture.db, firstClaim);
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    // A deferral can preserve the attempt number, so token rotation alone must fence the write.
    fixture.reclaim();
    pending[0].resolve();
    await delivery;

    expect(fixture.rpcArgs("publish_judgement_result")).toEqual([expect.objectContaining({
      p_job_id: firstClaim.id, p_attempt: firstClaim.attempts, p_claim_token: firstClaim.claim_token,
    })]);
    expect(fixture.published.size).toBe(0);
    expect(aborted).toHaveBeenCalledWith(1);
    expect(aborted).toHaveBeenCalledWith(2);
    expect(completeText).toHaveBeenCalledTimes(3);
    expect(fixture.rpcArgs("finish_judgement_work")).toEqual([]);
  });

  it("fails immediately on provider authentication rejection and aborts sibling criteria", async () => {
    const fixture = judgement(6);
    const { pending, aborted } = holdProviderCalls();
    const failure = Object.assign(new Error("Provider rejected the credentials"), { statusCode: 401 });

    const delivery = handleJudgeReply(fixture.db, firstClaim);
    const rejection = expect(delivery).rejects.toMatchObject({ cause: failure });
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    pending[0].reject(failure);
    await rejection;

    await expect(delivery).rejects.toBeInstanceOf(NonRetryableJobError);
    expect(aborted).toHaveBeenCalledWith(1);
    expect(aborted).toHaveBeenCalledWith(2);
    expect(completeText).toHaveBeenCalledTimes(3);
    expect(fixture.rpcArgs("publish_judgement_result")).toEqual([]);
    expect(fixture.rpcArgs("finish_judgement_work")).toEqual([]);
  });

  it("stops the delivery after five consecutive criteria exhaust their retries", async () => {
    const fixture = judgement(12);
    vi.mocked(completeText).mockRejectedValue(new Error("Temporary provider failure"));

    await expect(handleJudgeReply(fixture.db, firstClaim)).rejects.toBeInstanceOf(NonRetryableJobError);

    expect([...fixture.published.values()].map(({ p_verdict }) => p_verdict)).toEqual(Array(5).fill("not_judged"));
    expect(vi.mocked(completeText).mock.calls.length).toBeGreaterThanOrEqual(10);
    expect(vi.mocked(completeText).mock.calls.length).toBeLessThan(24);
    expect(fixture.rpcArgs("finish_judgement_work")).toEqual([]);
  });

  it("defers at the delivery deadline and resumes only unpublished criteria under the next claim", async () => {
    const fixture = judgement(5);
    const { pending } = holdProviderCalls();

    const delivery = handleJudgeReply(fixture.db, firstClaim);
    const rejection = expect(delivery).rejects.toMatchObject({ code: "judge_delivery_continues" });
    await vi.waitFor(() => expect(pending).toHaveLength(3));
    vi.setSystemTime(new Date(Date.parse(startedAt) + 25 * 60_000));
    pending.forEach(({ resolve }) => resolve());
    await rejection;

    await expect(delivery).rejects.toBeInstanceOf(DbJobDeferredError);
    expect(fixture.rpcArgs("finish_judgement_work")).toEqual([]);
    expect(completeText).toHaveBeenCalledTimes(3);
    const firstResults = [...fixture.published.keys()];
    expect(firstResults).toHaveLength(3);

    const nextClaim = fixture.reclaim();
    vi.mocked(completeText).mockResolvedValue(pass);
    await handleJudgeReply(fixture.db, nextClaim);

    expect(completeText).toHaveBeenCalledTimes(5);
    expect(fixture.published.size).toBe(5);
    for (const [id, result] of fixture.published) {
      const owningClaim = firstResults.includes(id) ? firstClaim : nextClaim;
      expect(result).toMatchObject({ p_claim_token: owningClaim.claim_token, p_attempt: owningClaim.attempts });
    }
    expect(fixture.rpcArgs("finish_judgement_work")).toEqual([expect.objectContaining({
      p_job_id: nextClaim.id,
      p_claim_token: nextClaim.claim_token,
      p_attempt: nextClaim.attempts,
      p_status: "completed",
    })]);
  });
});
