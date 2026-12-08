"use client";

// Consent dialog for "Share with support" (docs/prd/support-access, issue 001).
// The wording is part of the consent contract: it must say exactly what the
// grant allows. This release is read-only; issue 003 (support copy and
// prompts) and 004 (document reads) must extend it when they land.

import { useState } from "react";
import { Modal } from "@/app/components/modals/Modal";
import {
    shareChatWithSupport,
    type SupportGrant,
    type SupportGrantDuration,
} from "@/app/lib/mikeApi";
import { userFacingApiError } from "@/app/lib/userFacingError";

const DURATIONS: { value: SupportGrantDuration; label: string }[] = [
    { value: "1h", label: "1 hour" },
    { value: "24h", label: "24 hours" },
    { value: "7d", label: "7 days" },
];

interface Props {
    open: boolean;
    chat: { id: string; title?: string | null };
    onClose: () => void;
}

export function ShareWithSupportModal(props: Props) {
    // Mounted only while open, so each opening starts from a fresh choice.
    return props.open ? <ShareWithSupportForm {...props} /> : null;
}

function ShareWithSupportForm({ open, chat, onClose }: Props) {
    const [duration, setDuration] = useState<SupportGrantDuration>("24h");
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [grant, setGrant] = useState<SupportGrant | null>(null);
    const title = chat.title?.trim() || "Untitled chat";
    const breadcrumbs = ["Assistant", "Share with support"];

    const approve = async () => {
        setSaving(true);
        setError(null);
        try {
            setGrant(await shareChatWithSupport(chat.id, duration));
        } catch (err) {
            setError(userFacingApiError(err, "The conversation could not be shared with support. Please try again."));
        } finally {
            setSaving(false);
        }
    };

    if (grant) {
        const until = grant.expires_at ? new Date(grant.expires_at).toLocaleString() : "the time you chose";
        return (
            <Modal open={open} onClose={onClose} size="sm" className="h-auto" breadcrumbs={breadcrumbs}
                cancelAction={false} primaryAction={{ label: "Done", onClick: onClose }}>
                <p className="text-sm text-gray-700">
                    Support can read this conversation until {until}. Give Altien support your
                    ticket reference so they can find it.
                </p>
            </Modal>
        );
    }

    return (
        <Modal
            open={open}
            onClose={onClose}
            size="sm"
            className="h-auto"
            breadcrumbs={breadcrumbs}
            cancelAction={{ label: "Cancel", onClick: onClose, disabled: saving }}
            primaryAction={{
                label: saving ? "Sharing..." : "Allow access",
                onClick: () => void approve(),
                disabled: saving,
            }}
        >
            <div className="space-y-3 text-sm text-gray-700">
                <p>
                    Share <span className="font-medium text-gray-900">{title}</span> with Altien support.
                </p>
                <p>
                    An AI support agent operated by Altien will be able to read this conversation in
                    full: every message, every tool call and its result (including any document text
                    the assistant read), sub-agent work, citations, errors, and the model and settings
                    used.
                </p>
                <p>
                    It cannot change anything, send prompts, or open your other conversations or
                    documents. Access ends automatically after the time you choose.
                </p>
                <fieldset>
                    <legend className="mb-1 font-medium text-gray-900">Allow access for</legend>
                    <div className="flex gap-4">
                        {DURATIONS.map((option) => (
                            <label key={option.value} className="flex items-center gap-1.5">
                                <input
                                    type="radio"
                                    name="support-duration"
                                    value={option.value}
                                    checked={duration === option.value}
                                    disabled={saving}
                                    onChange={() => setDuration(option.value)}
                                />
                                {option.label}
                            </label>
                        ))}
                    </div>
                </fieldset>
                {error && <p role="alert" className="text-red-600">{error}</p>}
            </div>
        </Modal>
    );
}
