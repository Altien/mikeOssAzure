"use client";

import { useEffect, useState } from "react";
import { Loader2, Scale } from "lucide-react";
import { GlassIconButtonUI } from "@mike/ui";
import type { JudgementEligibility } from "@mike/contracts";
import { getProjectJudgementEligibility } from "@/app/lib/mikeApi";
import { notifyError } from "@/app/lib/userFacingError";
import type { JudgementTarget } from "./JudgementDialog";
import { judgementIsActive, useJudgementActivity } from "./judgementActivity";

const listeners = new Set<(projectId: string) => void>();
const NO_ELIGIBLE_REPLIES: ReadonlyMap<string, JudgementEligibility> = new Map();

export function notifyProjectJudgementsChanged(projectId: string) {
    listeners.forEach((listener) => listener(projectId));
}

export function useProjectJudgementEligibility({ projectId, chatId, latestReplyId, hasPrompt }: {
    projectId: string;
    chatId?: string | null;
    latestReplyId?: string;
    hasPrompt: boolean;
}): ReadonlyMap<string, JudgementEligibility> {
    const [snapshot, setSnapshot] = useState<{
        projectId: string;
        chatId: string;
        replies: ReadonlyMap<string, JudgementEligibility>;
    } | null>(null);

    useEffect(() => {
        if (!chatId || !hasPrompt) return;
        let controller: AbortController | undefined;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const refresh = () => {
            controller?.abort();
            clearTimeout(timer);
            const request = new AbortController();
            controller = request;
            getProjectJudgementEligibility(projectId, chatId, request.signal).then((replies) => {
                if (request.signal.aborted) return;
                setSnapshot({ projectId, chatId, replies: new Map(replies.map((reply) => [reply.messageId, reply])) });
                if (replies.some(({ judgementStatus }) => judgementStatus && judgementIsActive(judgementStatus))) {
                    timer = setTimeout(refresh, 8_000);
                }
            }).catch((error) => {
                if (request.signal.aborted) return;
                notifyError(error, { action: "load the available judgements", dedupeKey: "project-judgements-eligibility" });
            });
        };
        const onChanged = (changedProjectId: string) => {
            if (changedProjectId === projectId) refresh();
        };
        listeners.add(onChanged);
        refresh();
        return () => {
            listeners.delete(onChanged);
            clearTimeout(timer);
            controller?.abort();
        };
    }, [chatId, hasPrompt, latestReplyId, projectId]);

    return snapshot?.projectId === projectId && snapshot.chatId === chatId
        ? snapshot.replies
        : NO_ELIGIBLE_REPLIES;
}

export function JudgementReplyAction({ chatId, reply, onOpen }: {
    chatId: string;
    reply: JudgementEligibility;
    onOpen: (target: JudgementTarget) => void;
}) {
    const activity = useJudgementActivity(reply.judgementId);
    const status = activity?.status ?? reply.judgementStatus;
    const running = status ? judgementIsActive(status) : false;
    const label = running ? "View running judgement" : reply.judgementId ? "View judgement" : "Judge reply";
    return (
        <GlassIconButtonUI
            aria-label={label}
            title={label}
            className="h-6 w-6"
            onClick={() => onOpen({ chatId, messageId: reply.messageId, judgementId: reply.judgementId })}
        >
            {running
                ? <Loader2 aria-hidden="true" className="h-3.5 w-3.5 motion-safe:animate-spin" />
                : <Scale aria-hidden="true" className="h-3.5 w-3.5" />}
        </GlassIconButtonUI>
    );
}
