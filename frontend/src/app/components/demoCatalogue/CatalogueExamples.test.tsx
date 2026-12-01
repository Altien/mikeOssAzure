import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { DemoCatalogueTask, DemoCatalogueTaskPage, DemoCatalogueTaskPreview } from "@mike/contracts";
import { getDemoCatalogueStartStatus, getDemoCatalogueTask, listDemoCatalogueTasks, startDemoCatalogueTask } from "@/app/lib/mikeApi";
import { CatalogueExamples } from "./CatalogueExamples";

const { push, capture } = vi.hoisted(() => ({ push: vi.fn(), capture: () => () => true }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push }) }));
vi.mock("@/app/hooks/useRequestOwner", () => ({ useRequestOwner: () => ({ capture }) }));
vi.mock("@/app/lib/mikeApi", () => ({
    getDemoCatalogueTask: vi.fn(), listDemoCatalogueTasks: vi.fn(), startDemoCatalogueTask: vi.fn(), getDemoCatalogueStartStatus: vi.fn(),
}));
vi.mock("./CatalogueDocumentPreview", () => ({
    CatalogueDocumentPreview: ({ document }: { document: { filename: string } }) => <p>Document viewer: {document.filename}</p>,
}));

const task: DemoCatalogueTask = {
    id: "harvey-labs/corporate/review-agreement", taskVersion: 3, title: "Review agreement",
    catalogueSource: { id: "harvey-labs", name: "Harvey Labs" }, labels: [{ dimension: "jurisdiction", value: "United Kingdom" }],
    documentCount: 1, totalDocumentBytes: 100, criteriaCount: 1, startedProjectId: "previous-project",
};
const page: DemoCatalogueTaskPage = {
    tasks: [task], total: 1,
    facets: { practice_area: [], jurisdiction: ["United Kingdom"], work_type: [] },
};
const preview: DemoCatalogueTaskPreview = {
    ...task,
    prompt: { title: "Review agreement", body: "Summarize the agreement and identify the parties." },
    rubric: { criteria: [{ title: "Parties", passCondition: "Names both parties." }] },
    licence: "MIT", attribution: "Harvey Labs", documents: [{ id: "doc-1", filename: "Agreement.pdf", relativePath: "Agreement.pdf", size: 100, contentType: "application/pdf", sha256: "a".repeat(64) }],
};

it("searches and filters on the server, previews a task and opens a fresh project with its saved prompt", async () => {
    const user = userEvent.setup();
    vi.mocked(listDemoCatalogueTasks).mockResolvedValue(page);
    vi.mocked(getDemoCatalogueTask).mockResolvedValue(preview);
    vi.mocked(startDemoCatalogueTask).mockResolvedValue({ jobId: "new-job", documentsDone: 0, documentsTotal: 1, status: "queued", result: null });
    vi.mocked(getDemoCatalogueStartStatus)
        .mockResolvedValueOnce({ jobId: "new-job", documentsDone: 0, documentsTotal: 1, status: "preparing", result: null })
        .mockResolvedValueOnce({ jobId: "new-job", documentsDone: 1, documentsTotal: 1, status: "completed", result: {
            projectId: "new-project", promptId: "saved-prompt",
            prompt: { id: "saved-prompt", title: preview.prompt.title, body: preview.prompt.body, updatedAt: "2026-11-28T14:00:00Z" },
        } });
    render(<CatalogueExamples workspace="team" search="agreement" />);

    expect(await screen.findByRole("link", { name: "Open started project for Review agreement" })).toHaveAttribute("href", "/projects/previous-project");
    expect(screen.getByText("Harvey Labs")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Filter by jurisdiction" }));
    await user.click(screen.getByRole("menuitem", { name: "United Kingdom" }));
    await waitFor(() => expect(listDemoCatalogueTasks).toHaveBeenLastCalledWith(
        "team", expect.objectContaining({ search: "agreement", jurisdiction: "United Kingdom", offset: 0 }), expect.any(AbortSignal),
    ));

    await user.click(await screen.findByRole("button", { name: task.title }));
    expect(await screen.findByText(preview.prompt.body)).toBeInTheDocument();
    expect(screen.getByText("MIT")).toBeInTheDocument();
    expect(screen.getByText("Rubric (1 criterion)").closest("details")).not.toHaveAttribute("open");
    await user.click(screen.getByRole("button", { name: "Agreement.pdf" }));
    expect(screen.getByText("Document viewer: Agreement.pdf")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Start" }));
    expect(startDemoCatalogueTask).toHaveBeenCalledWith("team", task.id, 3, expect.any(Function));
    expect(await screen.findByText("Preparing demo… 0/1 documents")).toBeInTheDocument();
    await waitFor(() => expect(push).toHaveBeenCalledWith("/projects/new-project/assistant/chat?prompt=saved-prompt"), { timeout: 2_500 });
});

it("offers a retry when the island cannot be reached", async () => {
    const user = userEvent.setup();
    vi.mocked(listDemoCatalogueTasks).mockRejectedValueOnce(new Error("unreachable detail"));
    vi.mocked(listDemoCatalogueTasks).mockResolvedValueOnce(page);
    render(<CatalogueExamples workspace="team" search="" />);

    expect(await screen.findByText("Examples unavailable")).toBeInTheDocument();
    expect(screen.queryByText("unreachable detail")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: task.title })).toBeInTheDocument();
});

it("marks a large data room and shows its size before Start", async () => {
    const user = userEvent.setup();
    const large = { ...task, documentCount: 4061, totalDocumentBytes: 318 * 1024 * 1024 };
    vi.mocked(listDemoCatalogueTasks).mockResolvedValue({ ...page, tasks: [large] });
    vi.mocked(getDemoCatalogueTask).mockResolvedValue({ ...preview, ...large });
    render(<CatalogueExamples workspace="team" search="" />);
    expect(await screen.findByText("Large data room")).toBeInTheDocument();
    expect(screen.getByText("318.0 MB")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: task.title }));
    expect(await screen.findByText("Large data room · 4,061 documents · 318.0 MB")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start" })).toBeEnabled();
});
