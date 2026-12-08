import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

const shareChatWithSupport = vi.hoisted(() => vi.fn());
vi.mock("@/app/lib/mikeApi", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@/app/lib/mikeApi")>()),
    shareChatWithSupport,
}));

import { ShareWithSupportModal } from "./ShareWithSupportModal";

const chat = { id: "chat-1", title: "Lease review" };

it("states what support can read, and that it is read-only and time-limited", () => {
    render(<ShareWithSupportModal open chat={chat} onClose={() => {}} />);
    expect(screen.getByText(/an AI support agent operated by Altien/i)).toBeInTheDocument();
    expect(screen.getByText(/every tool call and its result/i)).toBeInTheDocument();
    expect(screen.getByText(/document text the assistant read/i)).toBeInTheDocument();
    expect(screen.getByText(/cannot change anything/i)).toBeInTheDocument();
    expect(screen.getByText(/Lease review/)).toBeInTheDocument();
});

it("offers exactly 1 hour, 24 hours and 7 days, defaulting to 24 hours", async () => {
    const user = userEvent.setup();
    shareChatWithSupport.mockResolvedValue({ id: "g1", chat_id: "chat-1", status: "active", expires_at: "2026-12-04T10:00:00.000Z" });
    render(<ShareWithSupportModal open chat={chat} onClose={() => {}} />);

    const radios = screen.getAllByRole("radio");
    expect(radios.map((radio) => radio.getAttribute("aria-label") ?? radio.closest("label")?.textContent))
        .toEqual(["1 hour", "24 hours", "7 days"]);
    expect(screen.getByRole("radio", { name: "24 hours" })).toBeChecked();

    await user.click(screen.getByRole("radio", { name: "7 days" }));
    await user.click(screen.getByRole("button", { name: "Allow access" }));

    expect(shareChatWithSupport).toHaveBeenCalledWith("chat-1", "7d");
    expect(await screen.findByText(/Support can read this conversation until/)).toBeInTheDocument();
});

it("creates nothing when the user cancels", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    render(<ShareWithSupportModal open chat={chat} onClose={onClose} />);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalled();
    expect(shareChatWithSupport).not.toHaveBeenCalled();
});

it("shows a generic message when sharing fails", async () => {
    const user = userEvent.setup();
    shareChatWithSupport.mockRejectedValue(new Error("relation support_grants does not exist"));
    render(<ShareWithSupportModal open chat={chat} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Allow access" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("could not be shared"));
    expect(screen.queryByText(/support_grants/)).not.toBeInTheDocument();
});
