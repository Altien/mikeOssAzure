import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ProjectLabelFields, ProjectLabelFilter } from "./ProjectGroupingLabels";

describe("ProjectLabelFilter", () => {
    it("derives dimension-specific options from external rows", async () => {
        const user = userEvent.setup();
        const onChange = vi.fn();
        render(
            <ProjectLabelFilter
                dimension="practice_area"
                value={null}
                onChange={onChange}
                rows={[
                    { practice: "Tax", labels: [{ dimension: "practice_area", value: "Tax" }] },
                    { labels: [{ dimension: "practice_area", value: "Litigation" }, { dimension: "jurisdiction", value: "England and Wales" }] },
                ]}
            />,
        );

        await user.click(screen.getByRole("button", { name: "Filter by practice area" }));
        expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
            "All practice areas", "Litigation", "Tax",
        ]);
        await user.click(screen.getByRole("menuitem", { name: "Litigation" }));
        expect(onChange).toHaveBeenCalledWith("Litigation");
    });
});

describe("ProjectLabelFields", () => {
    it("adds a dimension-specific value and preserves labels from other dimensions", async () => {
        const user = userEvent.setup();
        const onChange = vi.fn();
        const labels = [
            { dimension: "future_dimension", value: "Keep" },
            { dimension: "jurisdiction", value: "UK" },
        ];
        render(
            <ProjectLabelFields labels={labels} onChange={onChange} readOnly={false} saving={false} />,
        );

        const field = screen.getByRole("textbox", { name: "Jurisdiction" });
        const add = screen.getByRole("button", { name: "Add jurisdiction label" });
        fireEvent.change(field, { target: { value: "uk" } });
        expect(add).toBeDisabled();
        fireEvent.change(field, { target: { value: "  England and Wales  " } });
        await user.click(add);
        expect(onChange).toHaveBeenCalledWith([
            ...labels,
            { dimension: "jurisdiction", value: "England and Wales" },
        ]);
        expect(field).toHaveValue("");
    });
});
