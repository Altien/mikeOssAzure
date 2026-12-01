"use client";

import { useEffect, useState } from "react";
import { FileText } from "lucide-react";
import { PillButtonUI, LIQUID_GLASS_HOVER_CLASS } from "@mike/ui";
import type { DemoCatalogueDocument, DemoCatalogueStart, DemoCatalogueStartStatus, DemoCatalogueTask, DemoCatalogueTaskPreview } from "@mike/contracts";
import { useRequestOwner } from "@/app/hooks/useRequestOwner";
import { formatBytes } from "@/app/lib/formatFileSize";
import { getDemoCatalogueStartStatus, getDemoCatalogueTask, startDemoCatalogueTask } from "@/app/lib/mikeApi";
import { notifyError, userFacingApiError } from "@/app/lib/userFacingError";
import { Modal } from "../modals/Modal";
import { CatalogueDocumentPreview } from "./CatalogueDocumentPreview";
import { isLargeDataRoom } from "./catalogueTaskSize";

export function CatalogueTaskPreview({ workspace, task, onClose, onStarted }: {
    workspace: string;
    task: DemoCatalogueTask;
    onClose: () => void;
    onStarted: (started: DemoCatalogueStart) => void;
}) {
    const { capture } = useRequestOwner(workspace);
    const [preview, setPreview] = useState<DemoCatalogueTaskPreview | null>(null);
    const [selectedDocument, setSelectedDocument] = useState<DemoCatalogueDocument | null>(null);
    const [loadError, setLoadError] = useState<string | null>(null);
    const [attempt, setAttempt] = useState(0);
    const [starting, setStarting] = useState(false);
    const [progress, setProgress] = useState<DemoCatalogueStartStatus | null>(null);
    const [criterionLimit, setCriterionLimit] = useState(50);

    useEffect(() => {
        const controller = new AbortController();
        const isCurrent = capture();
        getDemoCatalogueTask(workspace, task.id, task.taskVersion, controller.signal).then((loaded) => {
            if (!controller.signal.aborted && isCurrent()) setPreview(loaded);
        }).catch((error) => {
            if (!controller.signal.aborted && isCurrent()) {
                setLoadError(userFacingApiError(error, "This example could not be loaded."));
            }
        });
        return () => controller.abort();
    }, [attempt, capture, task.id, task.taskVersion, workspace]);

    const jobId = progress?.jobId;
    useEffect(() => {
        if (!jobId) return;
        const controller = new AbortController();
        const isCurrent = capture();
        let timer: ReturnType<typeof setTimeout>;
        const poll = async () => {
            try {
                const status = await getDemoCatalogueStartStatus(workspace, jobId, controller.signal);
                if (controller.signal.aborted || !isCurrent()) return;
                if (status.status === "completed") {
                    setProgress(null);
                    setStarting(false);
                    onStarted(status.result);
                } else if (status.status === "failed") {
                    setProgress(status);
                    setStarting(false);
                } else {
                    setProgress(status);
                    timer = setTimeout(() => void poll(), 1_000);
                }
            } catch (error) {
                if (controller.signal.aborted || !isCurrent()) return;
                notifyError(error, { action: "check demo preparation", dedupeKey: `demo-catalogue-start:${jobId}` });
                timer = setTimeout(() => void poll(), 3_000);
            }
        };
        void poll();
        return () => { controller.abort(); clearTimeout(timer); };
    }, [capture, jobId, onStarted, workspace]);

    const start = async () => {
        if (!preview || starting) return;
        const isCurrent = capture();
        if (!isCurrent()) return;
        setStarting(true);
        setProgress(null);
        try {
            const started = await startDemoCatalogueTask(workspace, task.id, task.taskVersion, isCurrent);
            if (isCurrent()) setProgress(started);
        } catch (error) {
            if (isCurrent()) {
                notifyError(error, { action: "start the demo" });
                setStarting(false);
            }
        }
    };

    return (
        <Modal
            open
            size="xl"
            className="h-[min(760px,calc(100dvh-2rem))]"
            breadcrumbs={selectedDocument ? ["Examples", task.title, selectedDocument.filename] : ["Examples", task.title]}
            onClose={() => { if (!starting) onClose(); }}
            primaryAction={{ label: starting ? "Preparing demo…" : "Start", disabled: starting || !preview, onClick: () => void start() }}
            secondaryAction={selectedDocument ? { label: "Back to example", onClick: () => setSelectedDocument(null), disabled: starting } : undefined}
        >
            {starting && <p role="status" className="mb-2 text-sm text-gray-700">Preparing demo… {progress && `${progress.documentsDone.toLocaleString()}/${progress.documentsTotal.toLocaleString()} documents`}</p>}
            {progress?.status === "failed" && <p role="alert" className="mb-2 text-sm text-gray-700">Mike couldn’t prepare this demo. You can try starting it again.</p>}
            {selectedDocument ? (
                <CatalogueDocumentPreview
                    key={selectedDocument.id}
                    workspace={workspace}
                    taskId={task.id}
                    taskVersion={task.taskVersion}
                    document={selectedDocument}
                />
            ) : (
                <div data-modal-scroll="vertical" className="min-h-0 flex-1 space-y-5 overflow-y-auto py-1 text-sm">
                    {!preview && !loadError && <p role="status">Loading example…</p>}
                    {loadError && (
                        <div className="flex items-center justify-between gap-3">
                            <p role="status">{loadError}</p>
                            <PillButtonUI tone="white" size="sm" onClick={() => {
                                setLoadError(null);
                                setAttempt((current) => current + 1);
                            }}>Try again</PillButtonUI>
                        </div>
                    )}
                    {preview && (
                        <>
                            <section aria-label="Source documents" className="space-y-2">
                                <h2 className="font-medium text-gray-950">Source documents</h2>
                                {isLargeDataRoom(preview.documentCount) && (
                                    <p className="text-gray-600">Large data room · {preview.documentCount.toLocaleString()} documents · {formatBytes(preview.totalDocumentBytes)}</p>
                                )}
                                {preview.documents.length === 0 && <p className="text-gray-600">This example has no source documents.</p>}
                                <ul className="space-y-1">
                                    {preview.documents.map((document) => (
                                        <li key={document.id}>
                                            <button
                                                type="button"
                                                className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left ${LIQUID_GLASS_HOVER_CLASS}`}
                                                onClick={() => setSelectedDocument(document)}
                                            >
                                                <FileText aria-hidden="true" className="h-4 w-4 shrink-0 text-gray-500" />
                                                <span className="min-w-0 break-words">{document.filename}</span>
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                            </section>
                            <section aria-label="Prompt" className="space-y-2">
                                <h2 className="font-medium text-gray-950">Prompt</h2>
                                <p className="whitespace-pre-wrap break-words text-gray-700">{preview.prompt.body}</p>
                            </section>
                            <details className="space-y-3 rounded-lg border border-gray-200 p-3">
                                <summary className="cursor-pointer font-medium text-gray-950">
                                    Rubric ({preview.rubric.criteria.length.toLocaleString()} {preview.rubric.criteria.length === 1 ? "criterion" : "criteria"})
                                </summary>
                                <ol className="space-y-3">
                                    {preview.rubric.criteria.slice(0, criterionLimit).map((criterion, index) => (
                                        <li key={index}>
                                            <h3 className="font-medium text-gray-900">{criterion.title}</h3>
                                            <p className="whitespace-pre-wrap break-words text-gray-700">{criterion.passCondition}</p>
                                        </li>
                                    ))}
                                </ol>
                                {preview.rubric.criteria.length > criterionLimit && (
                                    <PillButtonUI tone="white" size="sm" onClick={() => setCriterionLimit((current) => current + 50)}>
                                        Show more criteria
                                    </PillButtonUI>
                                )}
                            </details>
                            <dl className="grid gap-3 text-gray-700 sm:grid-cols-2">
                                <div><dt className="font-medium text-gray-950">Licence</dt><dd>{preview.licence}</dd></div>
                                <div><dt className="font-medium text-gray-950">Attribution</dt><dd>{preview.attribution}</dd></div>
                            </dl>
                        </>
                    )}
                </div>
            )}
        </Modal>
    );
}
