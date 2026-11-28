"use client";

import { useSyncExternalStore } from "react";
import type { Judgement } from "@mike/contracts";
import { getJudgementStatus, MikeApiError } from "@/app/lib/mikeApi";
import { currentAuthEpoch, subscribeAuthEpoch } from "@/app/lib/authEvents";
import { notifyInfo, notifySuccess } from "@/app/lib/userFacingError";
import { showToast } from "@/app/components/ui/toast";

export function judgementIsActive(status: Judgement["status"]) {
    return status === "queued" || status === "running";
}

const activity = new Map<string, Judgement>();
const listeners = new Set<() => void>();
const watchers = new Map<string, AbortController>();
const publish = () => listeners.forEach((listener) => listener());

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

// A monitor belongs to the signed-in member, including when they navigate to
// another page while the judgement continues on the server.
if (typeof window !== "undefined") {
    subscribeAuthEpoch(() => {
        for (const controller of watchers.values()) controller.abort();
        watchers.clear();
        activity.clear();
        publish();
    });
}

export function useJudgementActivity(judgementId: string | undefined) {
    return useSyncExternalStore(
        subscribe,
        () => judgementId ? activity.get(judgementId) : undefined,
        () => undefined,
    );
}

export function rememberJudgement(judgement: Judgement) {
    const previous = activity.get(judgement.id);
    if (previous && !judgementIsActive(previous.status) && judgementIsActive(judgement.status)) return;
    activity.set(judgement.id, judgement);
    publish();
}

export function forgetJudgement(judgementId: string) {
    watchers.get(judgementId)?.abort();
    watchers.delete(judgementId);
    activity.delete(judgementId);
    publish();
}

export function monitorJudgementInBackground(judgement: Judgement) {
    if (!judgementIsActive(judgement.status) || watchers.has(judgement.id)) return;
    const { id, projectId } = judgement;
    const controller = new AbortController();
    const epoch = currentAuthEpoch();
    watchers.set(id, controller);
    rememberJudgement(judgement);
    const stillCurrent = () => !controller.signal.aborted && currentAuthEpoch() === epoch;

    const poll = async () => {
        if (!stillCurrent()) return;
        try {
            const updated = await getJudgementStatus(projectId, id, controller.signal);
            if (!stillCurrent()) return;
            rememberJudgement(updated);
            if (judgementIsActive(updated.status)) {
                window.setTimeout(poll, 3_000);
                return;
            }
            watchers.delete(id);
            if (updated.status === "completed") {
                notifySuccess("Judgement completed");
            } else if (updated.status === "failed") {
                showToast({
                    tone: "error",
                    title: "Judgement failed",
                    message: "Open the judgement to review the results available so far.",
                    durationMs: null,
                });
            } else if (updated.status === "cancelled") {
                notifyInfo("Judgement cancelled");
            }
        } catch (error) {
            if (!stillCurrent()) return;
            if (error instanceof MikeApiError && (error.status === 403 || error.status === 404)) {
                forgetJudgement(id);
                return;
            }
            // Keep the last known state during a temporary interruption.
            window.setTimeout(poll, 10_000);
        }
    };
    window.setTimeout(poll, 1_000);
}
