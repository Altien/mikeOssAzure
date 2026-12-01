import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { createCatalogueIslandClient } from "../demoCatalogue.island";

const id = "harvey-labs/antitrust-competition/draft-antitrust-complaint";
const task = {
    id, taskVersion: 2, title: "Draft an antitrust complaint",
    catalogueSource: { id: "harvey-labs", name: "Harvey Labs" },
    labels: [{ dimension: "jurisdiction", value: "US federal" }],
    documentCount: 1, totalDocumentBytes: 5, criteriaCount: 1,
};
const list = { tasks: [task], total: 1, facets: { practice_area: [], jurisdiction: ["US federal"], work_type: [] } };
const version = {
    ...task,
    prompt: { title: task.title, body: "Draft the complaint." },
    rubric: { criteria: [{ externalId: "C-001", title: "State the claim", passCondition: "Pass if the complaint states the claim" }] },
    licence: "MIT", attribution: "Harvey Labs",
    documents: [{ id: "facts", filename: "facts.txt", relativePath: "facts.txt", size: 5, contentType: "text/plain", sha256: "a".repeat(64) }],
};

function client(request: (url: URL, init: RequestInit) => Promise<Response>) {
    return createCatalogueIslandClient({ baseUrl: "https://island.example/api", readKey: "fixture-read-key", request });
}

describe("catalogue island client against a fake island", () => {
    it("authenticates lists and caches equal searches and filters briefly", async () => {
        const request = vi.fn(async (url: URL, init: RequestInit) => {
            expect(url.pathname).toBe("/api/v1/tasks");
            expect(Object.fromEntries(url.searchParams)).toEqual({ search: "federal & state", jurisdiction: "US federal", offset: "0", limit: "50" });
            expect(new Headers(init.headers).get("Authorization")).toBe("Bearer fixture-read-key");
            return Response.json(list);
        });
        const island = client(request);
        const now = vi.spyOn(Date, "now").mockReturnValue(1000);
        try {
            const query = { search: "federal & state", jurisdiction: "US federal", offset: 0, limit: 50 };
            expect(await Promise.all([island.list(query), island.list({ ...query })])).toEqual([list, list]);
            expect(request).toHaveBeenCalledTimes(1);
            now.mockReturnValue(31_001);
            expect(await island.list(query)).toEqual(list);
            expect(request).toHaveBeenCalledTimes(2);
        } finally {
            now.mockRestore();
        }
    });

    it("pins preview and streamed bytes to the selected task version", async () => {
        const request = vi.fn(async (url: URL, init: RequestInit) => {
            expect(new Headers(init.headers).get("Authorization")).toBe("Bearer fixture-read-key");
            const path = `/api/v1/tasks/${encodeURIComponent(id)}/versions/2`;
            if (url.pathname === path) return Response.json(version);
            expect(url.pathname).toBe(`${path}/documents/facts`);
            return new Response(new TextEncoder().encode("facts"), { headers: { "Content-Type": "text/plain" } });
        });
        const island = client(request);
        expect(await island.getVersion(id, 2)).toEqual(version);
        expect(await (await island.openDocument(id, 2, "facts")).text()).toBe("facts");
        expect(request).toHaveBeenCalledTimes(2);
        await expect(island.openDocument(id, 2, "..")).rejects.toMatchObject({ kind: "not_found" });
        expect(request).toHaveBeenCalledTimes(2);
    });

    it("rejects malformed or mismatched results, then retries an unavailable list", async () => {
        const request = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>()
            .mockImplementationOnce(async () => Response.json({ ...list, tasks: [{ ...task, taskVersion: -1 }] }))
            .mockImplementationOnce(async () => Response.json(list))
            .mockImplementationOnce(async () => Response.json({ ...version, taskVersion: 3 }))
            .mockImplementationOnce(async () => new Response("private detail", { status: 404 }));
        const island = client(request);
        await expect(island.list()).rejects.toMatchObject({ kind: "unavailable", message: "Catalogue island unavailable" });
        await expect(island.list()).resolves.toEqual(list);
        await expect(island.getVersion(id, 2)).rejects.toMatchObject({ kind: "unavailable" });
        await expect(island.getVersion(id, 2)).rejects.toMatchObject({ kind: "not_found", message: "Demo task not found" });
    });

    it("accepts a diligence-scale version with nested paths", async () => {
        const documents = Array.from({ length: 4061 }, (_, index) => ({
            ...version.documents[0], id: `file-${index}`, filename: `Fixture ${index}.pdf`,
            relativePath: `Transactions/Exhibits/Fixture ${index}.pdf`, size: 82_000, contentType: "application/pdf",
        }));
        const criteria = Array.from({ length: 1114 }, (_, index) => ({ ...version.rubric.criteria[0], externalId: `C-${index}` }));
        const island = client(async () => Response.json({ ...version, documents, rubric: { criteria },
            documentCount: documents.length, criteriaCount: criteria.length, totalDocumentBytes: documents.length * 82_000 }));
        await expect(island.getVersion(id, 2)).resolves.toMatchObject({ documentCount: 4061, criteriaCount: 1114 });
    });

    it.each(["/facts.txt", "Deals/../facts.txt", "Deals\\facts.txt", "Deals/other.txt"])("rejects invalid relative path %s", async relativePath => {
        const island = client(async () => Response.json({ ...version, documents: [{ ...version.documents[0], relativePath }] }));
        await expect(island.getVersion(id, 2)).rejects.toMatchObject({ kind: "unavailable" });
    });

    it("passes unknown text versions through for normal extraction without downloading them", async () => {
        const document = { ...version.documents[0], text: { formatVersion: "future-format", size: 10, sha256: "c".repeat(64) } };
        const request = vi.fn(async () => Response.json({
            fileUrl: `https://example.blob.core.windows.net/documents/sha256/${document.sha256}?sp=r&sr=b&sig=x`,
            textUrl: "https://example.blob.core.windows.net/text-address", textFormatVersion: document.text.formatVersion,
            expiresAt: "2099-01-01T00:00:00Z",
        }));
        const source = await client(request).getDocumentSource(id, 2, document, new AbortController().signal);
        expect(source.text).toBeUndefined();
        expect(request).toHaveBeenCalledTimes(1);
    });

    it("verifies linked text bytes and preserves the exact search offsets", async () => {
        const document = version.documents[0];
        const text = "\uFEFFFacts\0 and evidence";
        const contents = new TextEncoder().encode(text);
        const textSha256 = createHash("sha256").update(contents).digest("hex");
        const textFormatVersion = "mike-extracted-text-v1";
        const source = { taskId: id, taskVersion: 2, documentId: document.id, sha256: document.sha256,
            textSha256, textFormatVersion, textSize: contents.length };
        const request = vi.fn(async (url: URL, init: RequestInit) => {
            const blob = `https://example.blob.core.windows.net/documents/sha256/${document.sha256}`;
            if (url.hostname === "island.example") {
                expect(url.pathname).toBe(`/api/v1/tasks/${encodeURIComponent(id)}/versions/2/documents/facts/links`);
                return Response.json({ fileUrl: `${blob}?sp=r&sr=b&sig=x`,
                    textUrl: `${blob}/text/${textFormatVersion}/${textSha256}?sp=r&sr=b&sig=x`,
                    textFormatVersion, expiresAt: "2099-01-01T00:00:00Z" });
            }
            expect(new Headers(init.headers).has("authorization")).toBe(false);
            return new Response(contents);
        });
        const island = client(request);
        const signal = new AbortController().signal;
        await expect(island.readLinkedText(source, signal)).resolves.toBe(text);
        await expect(island.readLinkedText({ ...source, textSha256: "b".repeat(64) }, signal)).rejects.toMatchObject({ kind: "unavailable" });
        expect(request).toHaveBeenCalledTimes(3);
    });

    it.each(["https://example.test", "https://example.blob.core.windows.net.evil.test", "http://example.blob.core.windows.net"])(
        "does not open file links at %s", async origin => {
            const document = version.documents[0];
            const request = vi.fn(async () => Response.json({
                fileUrl: `${origin}/documents/sha256/${document.sha256}?sp=r&sr=b&sig=x`,
                textUrl: null, textFormatVersion: null, expiresAt: "2099-01-01T00:00:00Z",
            }));
            await expect(client(request).getDocumentSource(id, 2, document, new AbortController().signal)).rejects.toMatchObject({ kind: "unavailable" });
            expect(request).toHaveBeenCalledTimes(1);
        },
    );
});
