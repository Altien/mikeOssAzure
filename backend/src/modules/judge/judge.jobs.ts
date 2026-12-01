import { NonRetryableJobError } from "../../lib/dbq/runner";
import { DbJobDeferredError, type Db, type DbJob } from "../../lib/dbq/types";
import { asReportableError } from "../../lib/httpError";
import { completeText, isAllowedModelId } from "../../lib/llm";
import { ContextTooLargeError, estimateTokens } from "../../lib/llm/contextBudget";
import { isContextLengthRejection, providerFailureKind, providerFailureLevel, providerFailureStatus, ProviderConfigurationError } from "../../lib/llm/providerErrors";
import { reportModelFailure } from "../../lib/llm/providerFailureReport";
import { setOperation } from "../../lib/observability/sentry";
import { getEffectiveApiKeys } from "../../lib/providerCredentials";
import { runWithRequestId } from "../../lib/requestContext";
import { TenantBudgetError } from "../../lib/tenantCredits";
import { readStoredDocumentText } from "../documents/documents.service";
import { EmptyCompletionError } from "../../lib/llm/aiSdk";
import { JUDGE_CONCURRENCY, JUDGE_INSTRUCTION, JUDGE_MAX_OUTPUT_TOKENS, JUDGE_REASONING, JUDGE_VERDICT_SCHEMA, judgeInputFits, JudgeOutputError, parseJudgeVerdict, type JudgeModelCriterion } from "./judge.model";

const JUDGE_RETRY_TOKEN_MULTIPLIER = 4;

function ranOutOfRoom(error: unknown): boolean {
  return (error instanceof EmptyCompletionError && error.finishReason === "length")
    || (error instanceof JudgeOutputError && error.cutOff);
}

/** Shown on a criterion that was not judged; static text only, never the model's output. */
function notJudgedReason(reason: unknown): string {
  if (reason instanceof EmptyCompletionError) {
    if (reason.finishReason === "length") return "The judge used all its output tokens before giving a verdict. Both attempts failed.";
    if (reason.finishReason === "content-filter") return "The judge model declined to answer. Both attempts failed.";
    return "The judge returned an empty answer. Both attempts failed.";
  }
  if (reason instanceof JudgeOutputError) return `${reason.message} Both attempts failed.`;
  return "The judge model call failed on both attempts.";
}

const CANCEL_POLL_MS = 500;
const CALL_TIMEOUT_MS = 90_000;
// Queue workers stop renewing a claim after 30 minutes. Leave time for all
// active criteria at the end of this delivery to finish or time out.
const DELIVERY_WORK_MS = 25 * 60_000;
const WAIT_FOR_TEXT_MS = 5 * 60_000;
const WAIT_FOR_TEXT_RETRY_MS = 15_000;

type Criterion = JudgeModelCriterion & { id: string };
type DocumentReference = { documentId: string; versionId: string; filename: string };

type JudgeWork = {
  judgementId: string;
  projectId: string;
  chatId: string;
  startedBy: string;
  userEmail: string | null;
  judgeModel: string;
  orgId: string | null;
  replyText: string;
  documents: DocumentReference[];
  criteria: Criterion[];
};

function jobIdentity(job: DbJob) {
  const judgementId = job.payload.judgementId;
  if (typeof judgementId !== "string" || !job.claim_token)
    throw new NonRetryableJobError("The judge job is missing its identity.");
  return {
    p_job_id: job.id,
    p_attempt: job.attempts,
    p_claim_token: job.claim_token,
    p_judgement_id: judgementId,
  };
}

type JobIdentity = ReturnType<typeof jobIdentity>;

function superviseClaim(db: Db, identity: JobIdentity) {
  const controller = new AbortController();
  let checkInFlight: Promise<boolean> | undefined;
  let failure: { error: unknown } | undefined;

  function fail(error: unknown) {
    if (controller.signal.aborted) return;
    failure = { error };
    controller.abort();
  }

  function check(): Promise<boolean> {
    if (controller.signal.aborted) return Promise.resolve(false);
    checkInFlight ??= (async () => {
      try {
        const { data, error } = await db.rpc("check_judgement_work", identity);
        if (error) throw error;
        if (data !== true) controller.abort();
        return !controller.signal.aborted;
      } catch (error) {
        fail(error);
        return false;
      } finally {
        checkInFlight = undefined;
      }
    })();
    return checkInFlight;
  }

  const timer = setInterval(() => { void check(); }, CANCEL_POLL_MS);
  timer.unref?.();
  return {
    signal: controller.signal,
    check,
    fail,
    lose: () => controller.abort(),
    dispose: () => clearInterval(timer),
    throwOnFailure: () => { if (failure) throw failure.error; },
  };
}

type Claim = ReturnType<typeof superviseClaim>;

async function readSnapshot(db: Db, job: DbJob, work: JudgeWork, claim: Claim) {
  const documents: { filename: string; text: string }[] = [];
  for (const document of work.documents) {
    if (!await claim.check()) return null;
    const stored = await readStoredDocumentText(db, {
      userId: work.startedBy,
      userEmail: work.userEmail,
      documentId: document.documentId,
      versionId: document.versionId,
    });
    if (claim.signal.aborted) return null;
    if (stored?.status === "ready" && typeof stored.text === "string") {
      documents.push({ filename: document.filename, text: stored.text });
      continue;
    }
    if ((stored?.status === "pending" || stored?.status === "processing")
        && Date.now() - Date.parse(job.created_at) < WAIT_FOR_TEXT_MS) {
      throw new DbJobDeferredError(new Date(Date.now() + WAIT_FOR_TEXT_RETRY_MS).toISOString(), "judge_snapshot_pending");
    }
    throw new NonRetryableJobError("A document in the judgement snapshot has no available extracted text.", { reportLevel: "warning" });
  }
  // replyText holds the conversation transcript up to the judged reply (0263).
  return { conversation: work.replyText, documents };
}

function isFatalJudgeError(error: unknown): boolean {
  if (error instanceof TenantBudgetError || error instanceof ProviderConfigurationError
      || error instanceof ContextTooLargeError || isContextLengthRejection(error)) return true;
  const status = providerFailureStatus(error);
  const kind = providerFailureKind(error);
  return status === 401 || status === 403 || kind === "chat.provider_rejected" || kind === "chat.provider_out_of_credits";
}

async function evaluateCriterion(
  work: JudgeWork,
  criterion: Criterion,
  evidencePrefix: string,
  cacheKey: string,
  apiKeys: Awaited<ReturnType<typeof getEffectiveApiKeys>>,
  claim: Claim,
) {
  let reason: unknown;
  let tokens = 0;
  const reservationIds: string[] = [];
  const criteriaJson = JSON.stringify({
    title: criterion.title, passCondition: criterion.passCondition, deliverables: criterion.deliverables,
  });
  const user = `${evidencePrefix}<criterion>\n${criteriaJson}\n</criterion>`;
  let maxTokens = JUDGE_MAX_OUTPUT_TOKENS;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!await claim.check()) return null;
    try {
      const text = await completeText({
        model: work.judgeModel,
        systemPrompt: JUDGE_INSTRUCTION,
        user,
        prefixCache: { length: evidencePrefix.length, key: cacheKey },
        jsonSchema: JUDGE_VERDICT_SCHEMA,
        maxTokens,
        reasoningEffort: JUDGE_REASONING,
        maxRetries: 0,
        apiKeys,
        feature: "judge",
        abortSignal: AbortSignal.any([claim.signal, AbortSignal.timeout(CALL_TIMEOUT_MS)]),
        onUsage: (event, recorded) => {
          tokens += event.inputTokens + event.outputTokens;
          if (recorded && event.creditReservationId) reservationIds.push(event.creditReservationId);
        },
      });
      return { ...parseJudgeVerdict(text), tokens, reservationIds };
    } catch (error) {
      if (claim.signal.aborted) return null;
      if (isFatalJudgeError(error)) {
        throw new NonRetryableJobError("The judge model could not run.", { cause: error, reportLevel: providerFailureLevel(error) });
      }
      reason = error;
      // An answer the output limit cut short gets a larger limit, not the same call again.
      if (ranOutOfRoom(error)) maxTokens = JUDGE_MAX_OUTPUT_TOKENS * JUDGE_RETRY_TOKEN_MULTIPLIER;
    }
  }

  const failure = asReportableError(reason, evaluateCriterion);
  reportModelFailure(failure, { tags: { component: "judge", stage: "criterion" } }, "[judge] criterion could not be judged");
  return {
    verdict: "not_judged" as const,
    reasoning: notJudgedReason(reason),
    tokens,
    reservationIds,
  };
}

export async function handleJudgeReply(db: Db, job: DbJob): Promise<void> {
  setOperation("judge.reply");
  const identity = jobIdentity(job);
  const deadline = Date.now() + DELIVERY_WORK_MS;
  const { data, error } = await db.rpc("claim_judgement_work", identity);
  if (error) throw error;
  if (!data) return;
  const work = data as JudgeWork;
  if (!work.criteria.length) {
    // A previous delivery may have stored the last result before it exited.
    const { error: finishError } = await db.rpc("finish_judgement_work", { ...identity, p_status: "completed" });
    if (finishError) throw finishError;
    return;
  }
  const claim = superviseClaim(db, identity);

  async function runWork() {
    const evidence = await readSnapshot(db, job, work, claim);
    if (evidence === null || !await claim.check()) return;
    if (!isAllowedModelId(work.judgeModel)) throw new NonRetryableJobError("The configured judge model is invalid.");
    // Escape tag starts inside the JSON data so evidence cannot close its block.
    const evidenceJson = JSON.stringify(evidence).replaceAll("<", "\\u003c");
    const evidencePrefix = `<evidence>\n${evidenceJson}\n</evidence>\n\n`;
    if (!judgeInputFits(work.judgeModel, estimateTokens(evidencePrefix), work.criteria)) {
      throw new NonRetryableJobError("The judgement evidence is too large for the judge model.", { reportLevel: "warning" });
    }
    const apiKeys = await getEffectiveApiKeys(work.startedBy, work.orgId, db);
    let nextCriterion = 0;

    async function runLane() {
      try {
        while (!claim.signal.aborted && Date.now() < deadline && nextCriterion < work.criteria.length) {
          const criterion = work.criteria[nextCriterion++];
          const result = await runWithRequestId(job.id, () =>
            evaluateCriterion(work, criterion, evidencePrefix, job.id, apiKeys, claim),
          );
          if (!result || claim.signal.aborted) return;
          const { data: published, error: publishError } = await db.rpc("publish_judgement_result", {
            ...identity,
            p_criterion_id: criterion.id,
            p_verdict: result.verdict,
            p_reasoning: result.reasoning,
            p_tokens: result.tokens,
            p_reservation_ids: result.reservationIds,
          });
          if (publishError) throw publishError;
          if (published === "failed") {
            throw new NonRetryableJobError("Five consecutive criteria could not be judged.", { reportLevel: "warning" });
          }
          if (published !== "published") claim.lose();
        }
      } catch (error) {
        claim.fail(error);
      }
    }

    await Promise.all(Array.from({ length: Math.min(JUDGE_CONCURRENCY, work.criteria.length) }, runLane));
    if (claim.signal.aborted) return;
    if (nextCriterion < work.criteria.length)
      throw new DbJobDeferredError(new Date().toISOString(), "judge_delivery_continues");

    const { error: finishError } = await db.rpc("finish_judgement_work", { ...identity, p_status: "completed" });
    if (finishError) throw finishError;
  }

  try {
    await runWork();
    claim.throwOnFailure();
  } finally {
    claim.dispose();
  }
}

export async function markJudgeReplyFailed(db: Db, job: DbJob): Promise<void> {
  const { error } = await db.rpc("finish_judgement_work", {
    ...jobIdentity(job),
    p_status: "failed",
    p_terminal: true,
  });
  if (error) throw error;
}
