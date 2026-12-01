"use client";

import { useEffect, useRef, useState } from "react";
import { modelDisplayName } from "@mike/client";
import { PillButtonUI } from "@mike/ui";
import type { Judgement, JudgementDetail, JudgementPreview, JudgementResultPage } from "@mike/contracts";
import { useAuth } from "@/app/contexts/AuthContext";
import { cancelJudgement, deleteJudgement, getJudgementResults, getJudgementStatus, previewJudgement, startJudgement } from "@/app/lib/mikeApi";
import { notifyError, userFacingApiError } from "@/app/lib/userFacingError";
import { Modal } from "../modals/Modal";
import { ConfirmPopup } from "../popups/ConfirmPopup";
import { forgetJudgement, judgementIsActive, monitorJudgementInBackground, rememberJudgement } from "./judgementActivity";

export type JudgementTarget = { judgementId: string } | { chatId: string; messageId: string; judgementId?: string };

type Body =
    | { kind: "preview"; preview: JudgementPreview; refreshed?: boolean }
    | { kind: "accepted"; judgement: Judgement; observedAt: number }
    | { kind: "detail"; detail: JudgementDetail; observedAt: number };

const VERDICTS = { pass: "Pass", fail: "Fail", not_judged: "Not judged" } as const;
export const JUDGEMENT_STATUS = { queued: "Queued", running: "Running", completed: "Completed", cancelled: "Cancelled", failed: "Failed" } as const;

export function formatJudgementCost(cost: string | null) {
    const numeric = cost === null ? NaN : Number(cost);
    return Number.isFinite(numeric)
        ? `${new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 }).format(numeric)} credits`
        : "Unavailable";
}

function duration(seconds: number) {
    const minutes = Math.ceil(seconds / 60);
    if (minutes < 2) return "about a minute";
    if (minutes < 60) return `about ${minutes} min`;
    return `about ${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
}

function estimatedRemaining(judgement: Judgement, estimate: number | null, observedAt: number) {
    if (judgement.attempted > 0 && judgement.startedAt) {
        const elapsed = Math.max(1, (observedAt - new Date(judgement.startedAt).getTime()) / 1000);
        const remaining = Math.max(0, judgement.criteriaTotal - judgement.attempted);
        return remaining ? duration(elapsed * remaining / judgement.attempted) : null;
    }
    return estimate === null ? null : duration(estimate);
}

export function JudgementDialog({ projectId, target, onClose, onChanged }: {
    projectId: string;
    target: JudgementTarget;
    onClose: () => void;
    onChanged: () => void;
}) {
    const { user } = useAuth();
    const [judgementId, setJudgementId] = useState(target.judgementId);
    const [body, setBody] = useState<Body | null>(null);
    const [estimatedSeconds, setEstimatedSeconds] = useState<number | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    const [busy, setBusy] = useState(false);
    const [confirmDelete, setConfirmDelete] = useState(false);
    const [resultLimit, setResultLimit] = useState(50);
    const pollingGeneration = useRef(0);
    const resultsCache = useRef<{ judgementId: string; page: JudgementResultPage } | null>(null);
    const latest = useRef<Judgement | null>(null);
    const startedHere = useRef(false);
    const active = useRef(false);
    const chatId = "chatId" in target ? target.chatId : undefined;
    const messageId = "messageId" in target ? target.messageId : undefined;

    useEffect(() => {
        active.current = true;
        return () => {
            active.current = false;
            if (startedHere.current && latest.current) monitorJudgementInBackground(latest.current);
        };
    }, []);

    useEffect(() => {
        const controller = new AbortController();
        if (!judgementId) {
            if (!chatId || !messageId) return;
            previewJudgement(projectId, chatId, messageId, controller.signal).then((preview) => {
                if (!controller.signal.aborted) setBody({ kind: "preview", preview });
            }).catch((error) => {
                if (!controller.signal.aborted) setLoadError(userFacingApiError(error, "Judgement details could not be loaded."));
            });
            return () => controller.abort();
        }

        let timer: ReturnType<typeof setTimeout> | undefined;
        const generation = ++pollingGeneration.current;
        const stillCurrent = () => !controller.signal.aborted && pollingGeneration.current === generation;
        const publish = (judgement: Judgement, page: JudgementResultPage) => {
            const observedAt = Date.now();
            setBody(page.rubric
                ? { kind: "detail", detail: { judgement, rubric: page.rubric, results: page.results }, observedAt }
                : { kind: "accepted", judgement, observedAt });
        };
        const poll = async () => {
            try {
                const judgement = await getJudgementStatus(projectId, judgementId, controller.signal);
                if (!stillCurrent()) return;
                setLoadError(null);
                latest.current = judgement;
                rememberJudgement(judgement);
                let page: JudgementResultPage = resultsCache.current?.judgementId === judgementId
                    ? resultsCache.current.page : { cursor: "0", results: [] };
                publish(judgement, page);
                while (!page.rubric || page.results.length < judgement.attempted) {
                    const next = await getJudgementResults(projectId, judgementId, page.cursor, !page.rubric, controller.signal);
                    if (!stillCurrent()) return;
                    page = { cursor: next.cursor, rubric: page.rubric ?? next.rubric, results: [...page.results, ...next.results] };
                    resultsCache.current = { judgementId, page };
                    publish(judgement, page);
                    if (!next.results.length) break;
                }
                if (judgementIsActive(judgement.status)) timer = setTimeout(poll, 2_500);
            } catch (error) {
                if (stillCurrent()) setLoadError(userFacingApiError(error, "Judgement data could not be refreshed."));
            }
        };
        void poll();
        return () => {
            controller.abort();
            clearTimeout(timer);
        };
    }, [attempt, chatId, judgementId, messageId, projectId]);

    const begin = async (preview: JudgementPreview) => {
        if (!chatId || !messageId || busy) return;
        setBusy(true);
        try {
            const result = await startJudgement(projectId, {
                chatId, messageId, rubricVersion: preview.rubricVersion, documentSetToken: preview.documentSetToken,
            });
            if ("preview" in result) {
                if (active.current) setBody({ kind: "preview", preview: result.preview, refreshed: true });
                return;
            }
            const { judgement } = result;
            if (!active.current) {
                monitorJudgementInBackground(judgement);
                return;
            }
            startedHere.current = true;
            latest.current = judgement;
            rememberJudgement(judgement);
            setEstimatedSeconds(preview.estimatedSeconds);
            setJudgementId(judgement.id);
            setBody({ kind: "accepted", judgement, observedAt: Date.now() });
            onChanged();
        } catch (error) {
            if (active.current) notifyError(error, { action: "start judging" });
        } finally {
            if (active.current) setBusy(false);
        }
    };

    const cancel = async (id: string) => {
        setBusy(true);
        try {
            const { judgement } = await cancelJudgement(projectId, id);
            if (!active.current) return;
            pollingGeneration.current += 1;
            latest.current = judgement;
            rememberJudgement(judgement);
            setLoadError(null);
            setBody((previous) => previous?.kind === "detail"
                ? { ...previous, detail: { ...previous.detail, judgement }, observedAt: Date.now() }
                : { kind: "accepted", judgement, observedAt: Date.now() });
            setAttempt((current) => current + 1);
            onChanged();
        } catch (error) {
            if (active.current) notifyError(error, { action: "cancel the judgement" });
        } finally {
            if (active.current) setBusy(false);
        }
    };

    const remove = async (id: string) => {
        setBusy(true);
        try {
            await deleteJudgement(projectId, id);
            forgetJudgement(id);
            if (active.current) {
                onChanged();
                onClose();
            }
        } catch (error) {
            if (active.current) notifyError(error, { action: "delete the judgement" });
        } finally {
            if (active.current) setBusy(false);
        }
    };

    const restart = () => {
        latest.current = null;
        startedHere.current = false;
        setJudgementId(undefined);
        setBody(null);
        setLoadError(null);
        setResultLimit(50);
    };

    const data = body?.kind === "detail" || body?.kind === "accepted" ? body : null;
    const visibleJudgement = data?.kind === "detail" ? data.detail.judgement : data?.judgement ?? null;
    const running = visibleJudgement ? judgementIsActive(visibleJudgement.status) : false;
    const canManage = visibleJudgement !== null && !!user?.id && visibleJudgement.startedBy === user.id;
    const close = () => {
        if (!busy) onClose();
    };
    const runInBackground = () => {
        if (visibleJudgement && canManage) monitorJudgementInBackground(visibleJudgement);
        onClose();
    };

    return (
        <>
            <Modal
                open
                size="xl"
                onClose={close}
                breadcrumbs={["Judgement"]}
                primaryAction={body?.kind === "preview" ? {
                    label: "Start judging", disabled: busy || !!loadError, onClick: () => void begin(body.preview),
                } : running ? {
                    label: "Run in background", disabled: busy, onClick: runInBackground,
                } : undefined}
                cancelAction={visibleJudgement && running && canManage ? {
                    label: "Cancel judgement", disabled: busy, onClick: () => void cancel(visibleJudgement.id),
                } : { label: "Close", disabled: busy, onClick: close }}
            >
                <div data-modal-scroll="vertical" className="min-h-0 flex-1 overflow-y-auto">
                {!body && !loadError && <p role="status" className="text-sm">Loading judgement…</p>}
                {loadError && (
                    <div className="mb-4 flex items-center justify-between gap-3 text-sm">
                        <p role="status">{loadError}</p>
                        <PillButtonUI tone="white" size="sm" onClick={() => {
                            setLoadError(null);
                            setAttempt((current) => current + 1);
                        }}>Try again</PillButtonUI>
                    </div>
                )}
                {body?.kind === "preview" && (
                    <>
                        {body.refreshed && <p role="status" className="mb-3 text-sm">
                            The generated documents changed. Review the updated estimate before starting.
                        </p>}
                        <Preview preview={body.preview} />
                    </>
                )}
                {visibleJudgement && data && (
                    <div className="space-y-5 py-1 text-sm">
                        <JudgementProgress judgement={visibleJudgement} estimate={estimatedSeconds} observedAt={data.observedAt} />
                        {body?.kind === "detail" && (
                            <CriterionResults detail={body.detail} limit={resultLimit} onShowMore={() => setResultLimit((current) => current + 50)} />
                        )}
                        {!running && (canManage || (chatId && messageId)) && (
                            <div className="flex flex-wrap gap-2">
                                {chatId && messageId && <PillButtonUI tone="white" size="sm" onClick={restart}>Judge again</PillButtonUI>}
                                {canManage && <PillButtonUI tone="danger" size="sm" onClick={() => setConfirmDelete(true)}>Delete judgement</PillButtonUI>}
                            </div>
                        )}
                    </div>
                )}
                </div>
            </Modal>
            {visibleJudgement && (
                <ConfirmPopup
                    open={confirmDelete}
                    title="Delete this judgement?"
                    message="The results of this judgement will be removed."
                    confirmLabel="Delete"
                    confirmVariant="danger"
                    confirmStatus={busy ? "loading" : "idle"}
                    onConfirm={() => void remove(visibleJudgement.id)}
                    onCancel={() => { if (!busy) setConfirmDelete(false); }}
                />
            )}
        </>
    );
}

function Preview({ preview }: { preview: JudgementPreview }) {
    return (
        <div className="space-y-4 py-1 text-sm">
            <dl className="grid gap-3 sm:grid-cols-2">
                <div><dt className="text-gray-500">Criteria</dt><dd>{preview.criteriaTotal.toLocaleString()}</dd></div>
                <div><dt className="text-gray-500">Estimated time</dt><dd>{duration(preview.estimatedSeconds)}</dd></div>
                {preview.estimatedCost === null
                    ? <div><dt className="text-gray-500">Estimated tokens</dt><dd>{preview.estimatedTokens.toLocaleString()}</dd></div>
                    : <div><dt className="text-gray-500">Estimated cost</dt><dd>{formatJudgementCost(preview.estimatedCost)}</dd></div>}
                <div><dt className="text-gray-500">Judge model</dt><dd>{modelDisplayName(preview.judgeModel)}</dd></div>
            </dl>
            {preview.answerModel === preview.judgeModel && <p>The judge model also generated this reply.</p>}
        </div>
    );
}

function JudgementProgress({ judgement, estimate, observedAt }: { judgement: Judgement; estimate: number | null; observedAt: number }) {
    const running = judgementIsActive(judgement.status);
    const timeLeft = running ? estimatedRemaining(judgement, estimate, observedAt) : null;
    const cost = judgement.cost === null ? "Cost unavailable" : `${formatJudgementCost(judgement.cost)} cost`;
    return (
        <section aria-label="Judgement progress" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="font-medium text-gray-950">{JUDGEMENT_STATUS[judgement.status]}</h2>
                <p>{judgement.startedByName ? `Started by ${judgement.startedByName}` : "Starter unavailable"}</p>
            </div>
            <p role="status">
                {`${judgement.attempted.toLocaleString()} / ${judgement.criteriaTotal.toLocaleString()} judged · ${judgement.passed.toLocaleString()} pass`}
                {timeLeft && ` · ${timeLeft} left`}
            </p>
            {running && <progress className="h-2 w-full accent-blue-600" aria-label="Criteria judged" max={judgement.criteriaTotal} value={judgement.attempted} />}
            <p className="text-gray-600">
                {`${judgement.failed.toLocaleString()} fail · ${judgement.notJudged.toLocaleString()} not judged · ${cost}`}
            </p>
        </section>
    );
}

const RESULT_FILTERS = { all: "All criteria", fail: "Fail", not_judged: "Not judged", pass: "Pass" } as const;

function CriterionResults({ detail, limit, onShowMore }: { detail: JudgementDetail; limit: number; onShowMore: () => void }) {
    const [filter, setFilter] = useState<keyof typeof RESULT_FILTERS>("all");
    const byCriterion = new Map(detail.results.map((result) => [result.criterionId, result]));
    const running = judgementIsActive(detail.judgement.status);
    // Pending criteria show only under "All": they have no verdict yet.
    const shown = filter === "all" ? detail.rubric.criteria : detail.rubric.criteria.filter((criterion) => {
        const result = byCriterion.get(criterion.id);
        const verdict = result ? result.verdict : running ? "pending" : "not_judged";
        return verdict === filter;
    });
    return (
        <section aria-label="Criterion results" className="space-y-2">
            <label className="flex items-center gap-2 text-gray-700">
                Show
                <select
                    className="rounded-md border border-gray-300 px-2 py-1 text-gray-900"
                    value={filter}
                    onChange={(event) => setFilter(event.target.value as keyof typeof RESULT_FILTERS)}
                >
                    {Object.entries(RESULT_FILTERS).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
            </label>
            {!shown.length && <p className="text-gray-600">No criteria match this filter.</p>}
            {shown.slice(0, limit).map((criterion) => {
                const result = byCriterion.get(criterion.id);
                return (
                    <details key={criterion.id} className="rounded-lg border border-gray-200 px-3 py-2">
                        <summary className="cursor-pointer text-gray-900">
                            <span className="font-medium">{criterion.title}</span>
                            <span className="ml-2 text-gray-600">{result ? VERDICTS[result.verdict] : running ? "Pending" : "Not judged"}</span>
                        </summary>
                        <p className="mt-2 whitespace-pre-wrap text-gray-700">{criterion.passCondition}</p>
                        {result?.reasoning && <p className="mt-2 whitespace-pre-wrap text-gray-900">{result.reasoning}</p>}
                    </details>
                );
            })}
            {shown.length > limit && <PillButtonUI tone="white" size="sm" onClick={onShowMore}>Show more criteria</PillButtonUI>}
        </section>
    );
}
