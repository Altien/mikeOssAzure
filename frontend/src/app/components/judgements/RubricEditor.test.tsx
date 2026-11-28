import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PromptRubric } from "@mike/contracts";
import { expect, it, vi } from "vitest";
import { getPromptRubric, updatePromptRubric } from "@/app/lib/mikeApi";
import { RubricEditor } from "./RubricEditor";

vi.mock("@/app/lib/mikeApi", () => ({ getPromptRubric: vi.fn(), updatePromptRubric: vi.fn() }));

it("saves criteria in the chosen order against the loaded rubric version", async () => {
    const user = userEvent.setup();
    const rubric: PromptRubric = {
        id: "rubric", promptId: "prompt", version: 3, createdBy: "member", createdAt: "2026-11-28T14:00:00Z",
        criteria: [{
            id: "criterion", position: 0, title: "Dates", passCondition: "Lists every key date.",
            externalId: "C-001", deliverables: ["Timeline"],
        }],
    };
    vi.mocked(getPromptRubric).mockResolvedValue(rubric);
    vi.mocked(updatePromptRubric).mockResolvedValue({ ...rubric, version: 4 });
    const onSaved = vi.fn();
    render(<RubricEditor projectId="project" promptId="prompt" promptTitle="Review" onClose={vi.fn()} onSaved={onSaved} />);

    await user.click(await screen.findByRole("button", { name: "Add criterion" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Criterion title" }), { target: { value: "Parties" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Pass condition" }), { target: { value: "Names both parties." } });
    await user.click(screen.getByRole("button", { name: "Move criterion 2 up" }));
    await user.click(screen.getByRole("button", { name: "Save rubric" }));

    expect(updatePromptRubric).toHaveBeenCalledWith("project", "prompt", {
        baseVersion: 3,
        criteria: [
            { title: "Parties", passCondition: "Names both parties." },
            { title: "Dates", passCondition: "Lists every key date.", externalId: "C-001", deliverables: ["Timeline"] },
        ],
    });
    expect(onSaved).toHaveBeenCalledOnce();
});
