import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { downloadFile, downloadFileIfAvailable, uploadFile, docxToPdf, enqueueConversion, loadActiveVersion } = vi.hoisted(
    () => ({
        downloadFile: vi.fn(),
        downloadFileIfAvailable: vi.fn(),
        uploadFile: vi.fn(),
        docxToPdf: vi.fn(),
        enqueueConversion: vi.fn(),
        loadActiveVersion: vi.fn(),
    }),
);

vi.mock("../../../../lib/storage", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../../lib/storage")>();
    return {
        ...actual,
        downloadFile: (...args: unknown[]) => downloadFile(...args),
        downloadFileIfAvailable,
        uploadFile: (...args: unknown[]) => uploadFile(...args),
    };
});

vi.mock("../../../../lib/documentVersions", async (importOriginal) => ({
    ...await importOriginal<typeof import("../../../../lib/documentVersions")>(),
    loadActiveVersion,
}));

vi.mock("../../../../lib/convert", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../../lib/convert")>();
    return {
        ...actual,
        docxToPdf: (...args: unknown[]) => docxToPdf(...args),
    };
});

vi.mock("../../../../lib/queue/conversionQueue", () => ({
    enqueueConversion: (...args: unknown[]) => enqueueConversion(...args),
}));

vi.mock("../../../../lib/downloadTokens", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../../../lib/downloadTokens")>();
    return {
        ...actual,
        buildDownloadUrl: (_storagePath: string, filename: string) =>
            `/download/${encodeURIComponent(filename)}`,
    };
});

import { runToolCalls } from "../tools/toolDispatcher";
import type { DocIndex, DocStore } from "../types";

// Same double as workflowAssetReplication.test.ts: documents echo their
// client-generated ids; versions get deterministic new-version-N ids.
function replicationDb() {
    const versionRows: Record<string, unknown>[][] = [];
    const db = {
        rpc: vi.fn(async (name: string, args: { p_versions: Record<string, unknown>[] }) => {
            expect(name).toBe("create_document_versions");
            versionRows.push(args.p_versions);
            return { data: args.p_versions.map((row, index) => ({ ...row, id: `new-version-${index + 1}` })), error: null };
        }),
        from(table: string) {
            if (table === "documents") {
                return {
                    insert(rows: Record<string, unknown>[]) {
                        return {
                            select: async () => ({
                                data: rows.map((row) => ({ id: row.id })),
                                error: null,
                            }),
                        };
                    },
                    update: () => ({
                        eq: async () => ({ data: null, error: null }),
                    }),
                    delete: () => ({
                        in: async () => ({ data: null, error: null }),
                    }),
                };
            }
            if (table === "document_versions") {
                return {
                    insert(rows: Record<string, unknown>[]) {
                        versionRows.push(rows);
                        return {
                            select: async () => ({
                                data: rows.map((row, index) => ({
                                    id: `new-version-${index + 1}`,
                                    document_id: row.document_id,
                                })),
                                error: null,
                            }),
                        };
                    },
                };
            }
            throw new Error(`Unexpected table: ${table}`);
        },
    };
    return { db, versionRows };
}

const SOURCE_LABEL = "workflow-ref-workflow-1-1";
function makeStore(fileType: string): DocStore {
    return new Map([
        [
            SOURCE_LABEL,
            {
                filename: `Precedent.${fileType}`,
                file_type: fileType,
                storage_path: `workflow-assets/precedent.${fileType}`,
                source_kind: "workflow_asset" as const,
            },
        ],
    ]);
}

async function replicate(db: unknown, index: DocIndex, fileType: string, count?: number) {
    return runToolCalls(
        [
            {
                id: "replicate-1",
                function: {
                    name: "replicate_document",
                    arguments: JSON.stringify({
                        doc_id: SOURCE_LABEL,
                        new_filename: `Client precedent.${fileType}`,
                        ...(count ? { count } : {}),
                    }),
                },
            },
        ],
        makeStore(fileType),
        "user-1",
        db as never,
        () => undefined,
        undefined,
        undefined,
        index,
    );
}

beforeEach(() => {
    vi.clearAllMocks();
    downloadFile.mockResolvedValue(new TextEncoder().encode("office").buffer);
    uploadFile.mockResolvedValue(undefined);
    docxToPdf.mockResolvedValue(Buffer.from("pdf-bytes"));
    enqueueConversion.mockResolvedValue({});
});

afterEach(() => {
    vi.unstubAllEnvs();
});

describe("replicate_document rendition path", () => {
    it("flag off: converts inline once and stores a rendition per copy", async () => {
        vi.stubEnv("ASYNC_DOCUMENT_CONVERSION", "false");
        const { db, versionRows } = replicationDb();

        await replicate(db, {}, "doc", 2);

        expect(docxToPdf).toHaveBeenCalledTimes(1);
        expect(enqueueConversion).not.toHaveBeenCalled();
        expect(versionRows[0].map((row) => row.pdf_storage_path)).toEqual([
            expect.stringMatching(/^converted-pdfs\//),
            expect.stringMatching(/^converted-pdfs\//),
        ]);
    });

    it("flag on: no in-band LibreOffice; one conversion job per copy", async () => {
        vi.stubEnv("ASYNC_DOCUMENT_CONVERSION", "true");
        const { db, versionRows } = replicationDb();

        await replicate(db, {}, "ppt", 2);

        expect(docxToPdf).not.toHaveBeenCalled();
        // Copies are inserted rendition-less; the queue fills them in.
        expect(versionRows[0].map((r) => r.pdf_storage_path)).toEqual([
            null,
            null,
        ]);
        expect(enqueueConversion).toHaveBeenCalledTimes(2);
        for (const [call, versionId] of [
            [enqueueConversion.mock.calls[0][0], "new-version-1"],
            [enqueueConversion.mock.calls[1][0], "new-version-2"],
        ] as [Record<string, unknown>, string][]) {
            expect(call).toMatchObject({
                versionId,
                userId: "user-1",
                fileType: "ppt",
                // Copies are inserted "ready" and usable from raw bytes; a
                // rendition failure must never flip them to "error".
                finalizeDocumentStatus: false,
            });
            expect(call.pdfKey).toBe(
                `converted-pdfs/user-1/${call.documentId as string}.pdf`,
            );
        }
    });

    it("flag on: a failed enqueue still returns usable copies (no rendition)", async () => {
        vi.stubEnv("ASYNC_DOCUMENT_CONVERSION", "true");
        enqueueConversion.mockRejectedValueOnce(new Error("redis down"));
        const { db } = replicationDb();
        const index: DocIndex = {};

        const result = await replicate(db, index, "doc");

        const content = JSON.parse(
            (result.toolResults[0] as { content: string }).content,
        );
        expect(content.ok).toBe(true);
        expect(content.copies).toHaveLength(1);
        expect(index["doc-0"]).toBeDefined();
    });

    describe.each(["docx", "xlsx", "pptx"])("a %s source without a stored rendition", (fileType) => {
        it.each(["false", "true"])("copies only the original with async conversion %s", async (asyncConversion) => {
            vi.stubEnv("ASYNC_DOCUMENT_CONVERSION", asyncConversion);
            const { db, versionRows } = replicationDb();
            const index: DocIndex = {};

            await replicate(db, index, fileType, 2);

            expect(Object.keys(index)).toHaveLength(2);
            expect(versionRows[0].map((row) => row.pdf_storage_path)).toEqual([null, null]);
            expect(uploadFile).toHaveBeenCalledTimes(2);
            expect(docxToPdf).not.toHaveBeenCalled();
            expect(enqueueConversion).not.toHaveBeenCalled();
        });
    });

    it.each(["false", "true"])("copies an existing DOCX rendition with async conversion %s", async (asyncConversion) => {
        vi.stubEnv("ASYNC_DOCUMENT_CONVERSION", asyncConversion);
        const { db, versionRows } = replicationDb();
        const index = { [SOURCE_LABEL]: { document_id: "source", filename: "Precedent.docx" } };
        const storedPdfPath = "workflow-assets/precedent.pdf";
        const storedPdf = new TextEncoder().encode("%PDF-1.7").buffer;
        loadActiveVersion.mockResolvedValueOnce({
            file_type: "docx",
            storage_path: "workflow-assets/precedent.docx",
            pdf_storage_path: storedPdfPath,
        });
        downloadFileIfAvailable.mockResolvedValueOnce(storedPdf);

        await replicate(db, index, "docx");

        expect(downloadFileIfAvailable).toHaveBeenCalledWith(storedPdfPath);
        expect(versionRows[0][0].pdf_storage_path).toMatch(/^converted-pdfs\//);
        expect(uploadFile).toHaveBeenCalledWith(versionRows[0][0].pdf_storage_path, storedPdf, "application/pdf");
        expect(docxToPdf).not.toHaveBeenCalled();
        expect(enqueueConversion).not.toHaveBeenCalled();
    });
});
