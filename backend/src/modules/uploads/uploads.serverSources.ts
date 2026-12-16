import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { recordAudit } from "../../lib/audit";
import { convertedPdfKey } from "../../lib/convert";
import { documentSuffix, shouldPrecomputePdf } from "../../lib/documentTypes";
import { assertStorageConfigured, copyFileFromTrustedUrl, versionStorageKey } from "../../lib/storage";
import type { Db } from "../../lib/supabase";
import { publishCatalogueDocument, reserveCatalogueDocument } from "../documents/documents.service";

type CatalogueSource = {
    filename: string;
    size: number;
    sha256: string;
    contentType: string;
    url: URL;
    text?: string;
    open(signal: AbortSignal): Promise<ReadableStream<Uint8Array>>;
};

/** Server-owned import of immutable catalogue bytes into an ordinary project document. */
export async function uploadCatalogueSource(db: Db, args: {
    source: CatalogueSource;
    job: { id: string; attempts: number; claim_token: string | null };
    index: number;
    projectId: string;
    userId: string;
    userEmail?: string;
    folderId?: string;
    signal: AbortSignal;
}): Promise<boolean> {
    const { source, job, index, userId, signal } = args;
    const documentId = randomUUID();
    const versionId = randomUUID();
    const slug = versionId.replaceAll("-", "");
    const storagePath = versionStorageKey(userId, documentId, slug, source.filename);
    const fileType = documentSuffix(source.filename);
    const claim = { p_job_id: job.id, p_attempt: job.attempts, p_token: job.claim_token, p_document_index: index };
    assertStorageConfigured();
    const cleanupId = await reserveCatalogueDocument(db, claim, storagePath);
    if (!cleanupId) return false;
    await copyFileFromTrustedUrl(source.url, storagePath, {
        expectedSize: source.size, sha256: source.sha256,
        contentType: source.contentType, signal,
        async open(readSignal) {
            return Readable.from(await source.open(readSignal));
        },
    });
    signal.throwIfAborted();
    const published = await publishCatalogueDocument(db, {
        claim, cleanupId, folderId: args.folderId, text: source.text,
        version: { id: versionId, document_id: documentId, version_number: 1, source: "upload",
            storage_path: storagePath, pdf_storage_path: fileType === "pdf" ? storagePath : null,
            filename: source.filename, file_type: fileType || null, size_bytes: source.size, content_sha256: source.sha256 },
        conversion: shouldPrecomputePdf(fileType) ? { documentId, versionId, userId, storagePath, fileType,
            pdfKey: convertedPdfKey(userId, documentId, slug), finalizeDocumentStatus: false } : undefined,
    });
    if (published) await recordAudit(db, {
        userId, userEmail: args.userEmail, action: "document.uploaded", title: source.filename,
        surface: "project", projectId: args.projectId, documentId,
    });
    return published;
}
