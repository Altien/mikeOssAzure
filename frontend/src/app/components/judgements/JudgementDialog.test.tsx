import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Judgement, JudgementDetail } from "@mike/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cancelJudgement, getJudgementResults, getJudgementStatus, previewJudgement, startJudgement } from "@/app/lib/mikeApi";
import { JudgementDialog } from "./JudgementDialog";
import { monitorJudgementInBackground } from "./judgementActivity";

const auth = vi.hoisted(() => ({ userId: "member-1" }));
vi.mock("@/app/contexts/AuthContext", () => ({ useAuth: () => ({ user: { id: auth.userId } }) }));
vi.mock("@/app/lib/mikeApi", () => ({
    previewJudgement: vi.fn(), startJudgement: vi.fn(), getJudgementStatus: vi.fn(), getJudgementResults: vi.fn(),
    cancelJudgement: vi.fn(), deleteJudgement: vi.fn(),
}));
vi.mock("./judgementActivity", () => ({
    judgementIsActive: (status: string) => status === "running" || status === "queued",
    rememberJudgement: vi.fn(), forgetJudgement: vi.fn(), monitorJudgementInBackground: vi.fn(),
}));

const running: Judgement = {
    id: "run-1", projectId: "project-1", chatId: "chat-1", messageId: "message-1",
    promptId: "prompt-1", rubricId: "rubric-1", rubricVersion: 2, latestRubricVersion: 2,
    judgeModel: "claude-sonnet-4-6", answerModel: "claude-sonnet-4-6", status: "running",
    startedBy: "member-1", startedByName: "Sam Lee", createdAt: "2026-11-28T12:00:00.000Z",
    startedAt: "2026-11-28T12:00:00.000Z", completedAt: null,
    criteriaTotal: 2, attempted: 1, passed: 1, failed: 0, notJudged: 0, cost: "0.25",
};
const documentSetToken = "a".repeat(64);

function detail(judgement: Judgement): JudgementDetail {
    return {
        judgement,
        rubric: {
            id: "rubric-1", promptId: "prompt-1", version: 2, createdBy: "member-1", createdAt: "2026-11-28T10:00:00.000Z",
            criteria: [
                { id: "c1", position: 0, title: "Key dates", passCondition: "Lists all key dates", externalId: null, deliverables: null },
                { id: "c2", position: 1, title: "Parties", passCondition: "Identifies the parties", externalId: null, deliverables: null },
            ],
        },
        results: [{ criterionId: "c1", verdict: "pass", reasoning: "The required dates are present.", attempted: true, tokens: 20, cost: "0.25" }],
    };
}

describe("JudgementDialog", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        auth.userId = "member-1";
        vi.mocked(previewJudgement).mockResolvedValue({
            promptId: "prompt-1", rubricVersion: 2, criteriaTotal: 2,
            judgeModel: running.judgeModel, answerModel: running.answerModel,
            estimatedCost: "0.5", estimatedSeconds: 120, estimatedTokens: 10000, documentSetToken,
        });
        vi.mocked(startJudgement).mockResolvedValue({ judgement: { ...running, status: "queued" } });
        vi.mocked(getJudgementStatus).mockResolvedValue(running);
        vi.mocked(getJudgementResults).mockResolvedValue({
            cursor: "1", rubric: detail(running).rubric, results: detail(running).results,
        });
    });

    it("confirms the estimated run, loads live progress and keeps judged results on cancellation", async () => {
        const user = userEvent.setup();
        vi.mocked(cancelJudgement).mockImplementation(async () => {
            const judgement = { ...running, status: "cancelled" as const, notJudged: 1 };
            vi.mocked(getJudgementStatus).mockResolvedValue(judgement);
            return { judgement };
        });
        render(<JudgementDialog
            projectId="project-1"
            target={{ chatId: "chat-1", messageId: "message-1" }}
            onClose={vi.fn()}
            onChanged={vi.fn()}
        />);

        expect(await screen.findByText("The judge model also generated this reply.")).toBeInTheDocument();
        expect(screen.getByText("0.5 credits")).toBeInTheDocument();
        expect(startJudgement).not.toHaveBeenCalled();
        await user.click(screen.getByRole("button", { name: "Start judging" }));
        expect(startJudgement).toHaveBeenCalledWith("project-1", { chatId: "chat-1", messageId: "message-1", rubricVersion: 2, documentSetToken });

        await screen.findByText("Key dates");
        expect(screen.getByRole("progressbar", { name: "Criteria judged" })).toHaveAttribute("value", "1");
        expect(screen.getByRole("button", { name: "Run in background" })).toBeInTheDocument();
        await user.click(screen.getByRole("button", { name: "Cancel judgement" }));
        expect(await screen.findByRole("heading", { name: "Cancelled" })).toBeInTheDocument();
        expect(screen.getByText("Not judged", { selector: "span" })).toBeInTheDocument();
        expect(screen.getByText("Pass", { selector: "span" })).toBeInTheDocument();
        expect(getJudgementResults).toHaveBeenCalledOnce();

        const show = screen.getByRole("combobox", { name: "Show" });
        await user.selectOptions(show, "not_judged");
        expect(screen.getByText("Parties")).toBeInTheDocument();
        expect(screen.queryByText("Key dates")).not.toBeInTheDocument();
        await user.selectOptions(show, "fail");
        expect(screen.getByText("No criteria match this filter.")).toBeInTheDocument();
        await user.selectOptions(show, "all");
        expect(screen.getByText("Key dates")).toBeInTheDocument();
    });

    it("polls status and asks only for results published after the previous page", async () => {
        vi.mocked(getJudgementStatus)
            .mockResolvedValueOnce(running)
            .mockResolvedValue({ ...running, status: "completed", attempted: 2, failed: 1 });
        vi.mocked(getJudgementResults)
            .mockResolvedValueOnce({ cursor: "5", rubric: detail(running).rubric, results: detail(running).results })
            .mockResolvedValueOnce({ cursor: "8", results: [{
                criterionId: "c2", verdict: "fail", reasoning: "A party is missing.", attempted: true, tokens: 20, cost: null,
            }] });
        render(<JudgementDialog projectId="project-1" target={{ judgementId: "run-1" }} onClose={vi.fn()} onChanged={vi.fn()} />);

        expect(await screen.findByText("Pass", { selector: "span" })).toBeInTheDocument();
        expect(await screen.findByText("Fail", { exact: true, selector: "span" }, { timeout: 4_000 })).toBeInTheDocument();
        expect(screen.getByText("Pass", { selector: "span" })).toBeInTheDocument();
        expect(getJudgementStatus).toHaveBeenCalledTimes(2);
        expect(getJudgementResults).toHaveBeenNthCalledWith(1, "project-1", "run-1", "0", true, expect.any(AbortSignal));
        expect(getJudgementResults).toHaveBeenNthCalledWith(2, "project-1", "run-1", "5", false, expect.any(AbortSignal));
    });

    it("shows the estimated token total if credit prices are unavailable", async () => {
        vi.mocked(previewJudgement).mockResolvedValue({
            promptId: "prompt-1", rubricVersion: 2, criteriaTotal: 2,
            judgeModel: running.judgeModel, answerModel: running.answerModel,
            estimatedCost: null, estimatedSeconds: 120, estimatedTokens: 10000, documentSetToken,
        });
        render(<JudgementDialog projectId="project-1" target={{ chatId: "chat-1", messageId: "message-1" }}
            onClose={vi.fn()} onChanged={vi.fn()} />);
        expect(await screen.findByText("Estimated tokens")).toBeInTheDocument();
        expect(screen.getByText((10000).toLocaleString())).toBeInTheDocument();
    });

    it("asks for confirmation again when Start reports changed documents", async () => {
        const user = userEvent.setup();
        const updated = "b".repeat(64);
        vi.mocked(startJudgement).mockResolvedValueOnce({
            preview: { promptId: "prompt-1", rubricVersion: 2, criteriaTotal: 2,
                judgeModel: running.judgeModel, answerModel: running.answerModel,
                estimatedCost: "2.5", estimatedSeconds: 120, estimatedTokens: 50000, documentSetToken: updated },
        });
        render(<JudgementDialog projectId="project-1" target={{ chatId: "chat-1", messageId: "message-1" }}
            onClose={vi.fn()} onChanged={vi.fn()} />);
        await user.click(await screen.findByRole("button", { name: "Start judging" }));
        expect(await screen.findByText(/The generated documents changed/)).toBeInTheDocument();
        expect(screen.getByText("2.5 credits")).toBeInTheDocument();
        expect(getJudgementStatus).not.toHaveBeenCalled();
        await user.click(screen.getByRole("button", { name: "Start judging" }));
        expect(startJudgement).toHaveBeenNthCalledWith(2, "project-1", expect.objectContaining({ documentSetToken: updated }));
        expect(await screen.findByText("Key dates")).toBeInTheDocument();
    });

    it("continues a live judgement in the background and closes the popup", async () => {
        const user = userEvent.setup();
        const onClose = vi.fn();
        render(<JudgementDialog projectId="project-1" target={{ judgementId: "run-1" }} onClose={onClose} onChanged={vi.fn()} />);
        await user.click(await screen.findByRole("button", { name: "Run in background" }));
        expect(monitorJudgementInBackground).toHaveBeenCalledWith(running);
        expect(onClose).toHaveBeenCalledOnce();
    });

    it("shows another member's live judgement without cancellation or deletion controls", async () => {
        auth.userId = "viewer";
        render(<JudgementDialog projectId="project-1" target={{ judgementId: "run-1" }} onClose={vi.fn()} onChanged={vi.fn()} />);
        expect(await screen.findByText("Started by Sam Lee")).toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Cancel judgement" })).not.toBeInTheDocument();
        expect(screen.queryByRole("button", { name: "Delete judgement" })).not.toBeInTheDocument();
    });
});
