import { describe, expect, it, vi } from "vitest";
import type { Db } from "../../../lib/supabase";
import { makeFakeDb } from "../../../test/helpers/fakeDb";
import { controlJudgement, judgeEligibility, previewJudgement, startJudgement } from "../judge.judgements";
import { importTaskJson, savePromptRubric } from "../judge.rubrics";

vi.mock("../judge.model", async (importOriginal) => ({
    ...await importOriginal<typeof import("../judge.model")>(),
    resolveJudgeModel: vi.fn(async () => "o3"),
    estimateJudgeUsage: vi.fn(async () => ({ estimatedCost: "1.2", estimatedTokens: 1250 })),
    estimateJudgeSeconds: vi.fn(() => 7),
}));
vi.mock("../../../lib/dbq/driver", () => ({ redisEnabled: () => false }));

const projectId = "00000000-0000-4000-8000-000000000001";
const chatId = "00000000-0000-4000-8000-000000000002";
const messageId = "00000000-0000-4000-8000-000000000003";
const promptId = "00000000-0000-4000-8000-000000000004";
const judgementId = "00000000-0000-4000-8000-000000000005";
const documentSetToken = "a".repeat(64);
const actor = { projectId, userId: "viewer", userEmail: "viewer@example.com" };
const criterion = { title: "Renewal terms", passCondition: "Pass if the answer states the renewal date." };

function viewerDb(rpcResults: Record<string, unknown>) {
    const fake = makeFakeDb(call => {
        if (call.table === "projects") return { data: { id: projectId, user_id: "owner" } };
        if (call.table === "project_access_grants") return { data: { role: "viewer" } };
        return { data: rpcResults[call.table] ?? null };
    });
    return { ...fake, db: fake.db as unknown as Db };
}

describe("rubric judge service", () => {
    it("keeps rubric and task import mutations atomic for a project viewer", async () => {
        const stamp = "2026-11-28T10:00:00.000Z";
        const rubric = { promptId, version: 1 };
        const fake = viewerDb({
            save_prompt_rubric: rubric,
            import_prompt_rubric: {
                rubric,
                prompt: {
                    id: promptId, project_id: projectId, title: "Task", body: "Review",
                    position: 0, created_by: actor.userId, created_at: stamp, updated_at: stamp,
                },
            },
        });
        expect(await savePromptRubric(fake.db, actor, promptId, { baseVersion: null, criteria: [criterion] }))
            .toMatchObject({ ok: true, data: { rubric } });
        expect(await importTaskJson(fake.db, actor, {
            title: "Task", instructions: "Review", criteria: [{ id: "C-001", title: criterion.title, match_criteria: criterion.passCondition }],
        })).toMatchObject({ ok: true, data: { prompt: { id: promptId, projectId, updatedAt: stamp }, rubric } });
        expect(fake.callsFor("import_prompt_rubric", "rpc")).toMatchObject([{
            payload: {
                p_project_id: projectId, p_actor_id: actor.userId, p_title: "Task", p_body: "Review",
                p_criteria: [{ ...criterion, externalId: "C-001", deliverables: null }],
            },
        }]);
    });

    it("gates eligibility and snapshots on project access before querying foreign rows", async () => {
        const fake = makeFakeDb(() => ({ data: null }));
        const db = fake.db as unknown as Db;
        expect(await judgeEligibility(db, actor, chatId)).toMatchObject({ ok: false, kind: "not_found" });
        expect(await startJudgement(db, actor, { chatId, messageId, rubricVersion: 1, documentSetToken }))
            .toMatchObject({ ok: false, kind: "not_found" });
        expect(fake.callsFor("list_judge_eligibility")).toHaveLength(0);
        expect(fake.callsFor("start_judgement")).toHaveLength(0);
    });

    it("sends only an estimate for preview and passes the authenticated actor to cancellation", async () => {
        const fake = viewerDb({
            preview_judgement: {
                promptId, rubricVersion: 1, criteriaTotal: 1, answerModel: "answer",
                replyText: "Confidential reply", criteria: [criterion], documentCharacterCount: 1234, documentSetToken,
            },
        });
        expect(await previewJudgement(fake.db, actor, chatId, messageId)).toEqual({
            ok: true,
            data: { promptId, rubricVersion: 1, criteriaTotal: 1, answerModel: "answer", judgeModel: "o3", estimatedSeconds: 7, estimatedCost: "1.2", estimatedTokens: 1250, documentSetToken },
        });
        expect(await controlJudgement(fake.db, actor, judgementId, "cancel"))
            .toMatchObject({ ok: false, kind: "not_found" });
        expect(fake.callsFor("control_judgement", "rpc")).toMatchObject([{
            payload: { p_project_id: projectId, p_judgement_id: judgementId, p_actor_id: actor.userId, p_action: "cancel", p_summary: false },
        }]);
    });

    it("returns a new estimate for confirmation when documents changed before Start", async () => {
        const updated = "b".repeat(64);
        const fake = viewerDb({
            start_judgement: { documentSetChanged: true },
            preview_judgement: {
                promptId, rubricVersion: 1, criteriaTotal: 1, answerModel: "answer",
                replyText: "An answer", criteria: [criterion], documentCharacterCount: 5000, documentSetToken: updated,
            },
        });
        await expect(startJudgement(fake.db, actor, { chatId, messageId, rubricVersion: 1, documentSetToken }))
            .resolves.toMatchObject({ ok: true, data: { preview: { estimatedTokens: 1250, documentSetToken: updated } } });
        expect(fake.callsFor("start_judgement", "rpc")).toMatchObject([
            { payload: { p_document_set_token: documentSetToken } },
        ]);
    });

    it("refuses a preview when the evidence exceeds the judge model context window", async () => {
        const fake = viewerDb({
            preview_judgement: {
                promptId, rubricVersion: 1, criteriaTotal: 1, answerModel: "answer",
                replyText: "An answer", criteria: [criterion], documentCharacterCount: 20_000_000,
            },
        });
        expect(await previewJudgement(fake.db, actor, chatId, messageId)).toMatchObject({
            ok: false, kind: "validation", code: "judge_context_too_large",
        });
    });
});
