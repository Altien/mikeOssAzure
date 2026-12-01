"use client";

import { useEffect, useState } from "react";
import { Download } from "lucide-react";
import { PillButtonUI } from "@mike/ui";
import type { DemoCatalogueDocument } from "@mike/contracts";
import { getDemoCatalogueDocument } from "@/app/lib/mikeApi";
import { isTextDocumentFilename, resolveDocumentViewType } from "@/app/lib/documentViewType";
import { DocxView } from "../shared/views/DocxView";
import { PdfView } from "../shared/views/PdfView";
import { SpreadsheetView } from "../shared/views/SpreadsheetView";
import { TextView } from "../shared/views/TextView";

export function CatalogueDocumentPreview({ workspace, taskId, taskVersion, document }: {
    workspace: string;
    taskId: string;
    taskVersion: number;
    document: DemoCatalogueDocument;
}) {
    const [url, setUrl] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);

    useEffect(() => {
        const controller = new AbortController();
        let previewUrl: string | undefined;
        getDemoCatalogueDocument(workspace, taskId, taskVersion, document.id, controller.signal)
            .then((blob) => {
                if (controller.signal.aborted) return;
                previewUrl = URL.createObjectURL(blob);
                setUrl(previewUrl);
            })
            .catch(() => {
                if (!controller.signal.aborted) setFailed(true);
            });
        return () => {
            controller.abort();
            if (previewUrl) URL.revokeObjectURL(previewUrl);
        };
    }, [attempt, document.id, taskId, taskVersion, workspace]);

    if (failed) return (
        <div className="space-y-3 text-sm">
            <p role="status">This source document could not be loaded.</p>
            <PillButtonUI tone="white" size="sm" onClick={() => {
                setFailed(false);
                setAttempt((current) => current + 1);
            }}>Try again</PillButtonUI>
        </div>
    );
    if (!url) return <p role="status" className="text-sm">Loading source document…</p>;

    const { id, filename, contentType } = document;
    const view = resolveDocumentViewType({ filename, fileType: contentType });
    const isPdf = contentType === "application/pdf" || /\.pdf$/i.test(filename);
    return (
        <div className="flex min-h-0 flex-1 flex-col gap-2 pb-3">
            <a
                href={url}
                download={filename}
                className="inline-flex w-fit items-center gap-2 rounded-md px-2 py-1 text-sm font-medium text-gray-700 underline underline-offset-2"
            >
                <Download aria-hidden="true" className="h-4 w-4" /> Download source document
            </a>
            {isTextDocumentFilename(filename) ? (
                <TextView documentId={id} filename={filename} displayUrl={url} />
            ) : view === "docx" ? (
                <DocxView documentId={id} filename={filename} displayUrl={url} cacheBytes={false} canEdit={false} toolbarVisible={false} author="Catalogue" />
            ) : view === "spreadsheet" ? (
                <SpreadsheetView documentId={id} displayUrl={url} />
            ) : isPdf ? (
                <PdfView doc={{ document_id: id }} displayUrl={url} />
            ) : (
                <p className="text-sm text-gray-600">Download this source document to open it in a compatible app.</p>
            )}
        </div>
    );
}
