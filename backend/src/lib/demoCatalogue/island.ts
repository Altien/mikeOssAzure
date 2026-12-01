import { createHash } from "node:crypto";
import { z } from "zod";

const taskId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/_-]{0,239}$/);
const documentId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/);
const taskVersion = z.number().int().positive();
const labelValue = z.string().min(1).max(120);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const formatVersion = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
const documentLinks = z.object({ fileUrl: z.string(), textUrl: z.string().nullable(),
    textFormatVersion: formatVersion.nullable(), expiresAt: z.string().datetime({ offset: true }) });
export const KNOWN_TEXT_FORMAT = "mike-extracted-text-v1";
const MAX_TEXT_BYTES = 16 * 1024 * 1024;
const MAX_DOCUMENTS = 5000;
const MAX_DOCUMENT_BYTES = 100 * 1024 * 1024;
const MAX_TOTAL_DOCUMENT_BYTES = 1024 * 1024 * 1024;
const relativePath = z.string().min(1).max(4096).refine(path => {
    const segments = path.split("/");
    return segments.length <= 100 && segments.every(segment =>
        Boolean(segment.trim()) && segment.length <= 255 && segment !== "." && segment !== ".." && !/[\\\x00-\x1f\x7f]/.test(segment));
});
const summary = z.object({
    id: taskId,
    taskVersion,
    title: z.string().min(1).max(200),
    catalogueSource: z.object({ id: z.string().min(1), name: z.string().min(1) }),
    labels: z.array(z.object({ dimension: z.string().min(1), value: labelValue })).max(100),
    documentCount: z.number().int().min(0).max(MAX_DOCUMENTS),
    totalDocumentBytes: z.number().int().min(0).max(MAX_TOTAL_DOCUMENT_BYTES),
    criteriaCount: z.number().int().nonnegative(),
});
const catalogueList = z.object({
    tasks: z.array(summary).max(100),
    total: z.number().int().nonnegative(),
    facets: z.object({ practice_area: z.array(labelValue), jurisdiction: z.array(labelValue), work_type: z.array(labelValue) }),
});
const catalogueVersion = summary.extend({
    prompt: z.object({ title: z.string().min(1).max(200), body: z.string().min(1).max(100_000) }),
    rubric: z.object({ criteria: z.array(z.object({
        externalId: z.string().nullish(),
        title: z.string().min(1),
        passCondition: z.string().min(1),
        deliverables: z.array(z.string()).nullish(),
    })).min(1) }),
    licence: z.string().min(1),
    attribution: z.string().min(1),
    documents: z.array(z.object({
        id: documentId,
        filename: z.string().min(1).max(255).refine((name) => !/[\\/\x00-\x1f\x7f]/.test(name)),
        relativePath,
        size: z.number().int().positive().max(MAX_DOCUMENT_BYTES),
        contentType: z.string().min(1).max(255),
        sha256,
        text: z.object({ sha256, size: z.number().int().min(0).max(MAX_TEXT_BYTES), formatVersion }).optional(),
    }).refine(document => document.relativePath.split("/").at(-1) === document.filename)).max(MAX_DOCUMENTS),
});

export type CatalogueTaskSummary = z.infer<typeof summary>;
export type CatalogueTaskList = z.infer<typeof catalogueList>;
export type CatalogueTaskVersion = z.infer<typeof catalogueVersion>;
export type CatalogueDocument = CatalogueTaskVersion["documents"][number];
export type DemoSource = {
    taskId: string;
    taskVersion: number;
    documentId: string;
    sha256: string;
    textFormatVersion: string | null;
    textSha256: string | null;
    textSize: number | null;
};

export type CatalogueListQuery = {
    search?: string;
    practice_area?: string;
    jurisdiction?: string;
    work_type?: string;
    offset?: number;
    limit?: number;
};

export class CatalogueIslandError extends Error {
    constructor(readonly kind: "unavailable" | "not_found", cause?: unknown) {
        super(kind === "not_found" ? "Demo task not found" : "Catalogue island unavailable", { cause });
        this.name = "CatalogueIslandError";
    }
}

const MAX_JSON_BYTES = 40 * 1024 * 1024;
const LIST_CACHE_MS = 30_000;
const MAX_LIST_CACHE_ENTRIES = 64;

async function readIslandJson<T>(response: Response, schema: z.ZodType<T>): Promise<T> {
    if (!response.body) throw new CatalogueIslandError("unavailable");
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const chunks: string[] = [];
    let bytes = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > MAX_JSON_BYTES) throw new CatalogueIslandError("unavailable");
            chunks.push(decoder.decode(value, { stream: true }));
        }
        chunks.push(decoder.decode());
        return schema.parse(JSON.parse(chunks.join("")));
    } catch (error) {
        await reader.cancel().catch(() => undefined);
        if (error instanceof CatalogueIslandError) throw error;
        throw new CatalogueIslandError("unavailable", error);
    } finally {
        reader.releaseLock();
    }
}

type IslandRequest = (url: URL, init: RequestInit) => Promise<Response>;

function validatedBlobUrl(raw: string, path: string): URL {
    const url = URL.parse(raw);
    const container = url?.pathname.split("/")[1] ?? "";
    if (!url || url.protocol !== "https:" || url.username || url.password || url.port || url.hash ||
        !/^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/.test(url.hostname) ||
        !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(container) || url.pathname !== `/${container}${path}` ||
        url.searchParams.getAll("sp").join(",") !== "r" || url.searchParams.getAll("sr").join(",") !== "b" ||
        !url.searchParams.get("sig")) throw new CatalogueIslandError("unavailable");
    return url;
}

async function verifiedText(response: Response, expected: NonNullable<CatalogueDocument["text"]>, preserveText = false): Promise<string> {
    const reader = response.body?.getReader();
    const digest = createHash("sha256");
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: preserveText });
    const chunks: string[] = [];
    let bytes = 0;
    try {
        while (reader) {
            const { value, done } = await reader.read();
            if (done) break;
            bytes += value.byteLength;
            if (bytes > expected.size) throw new CatalogueIslandError("unavailable");
            digest.update(value);
            chunks.push(decoder.decode(value, { stream: true }));
        }
        if (bytes !== expected.size || digest.digest("hex") !== expected.sha256) throw new CatalogueIslandError("unavailable");
        chunks.push(decoder.decode());
        const text = chunks.join("");
        return preserveText ? text : text.replaceAll("\0", "");
    } finally {
        if (reader) {
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
        }
    }
}

export function createCatalogueIslandClient(options: { baseUrl: string; readKey: string; request: IslandRequest }) {
    const parsedBase = URL.parse(options.baseUrl);
    if (!parsedBase || parsedBase.protocol !== "https:" || parsedBase.username || parsedBase.password || parsedBase.search || parsedBase.hash || !options.readKey.trim()) {
        throw new CatalogueIslandError("unavailable");
    }
    const base = parsedBase;
    if (!base.pathname.endsWith("/")) base.pathname += "/";
    const lists = new Map<string, { expires: number; result: Promise<CatalogueTaskList> }>();

    async function get(url: URL, accept: string, timeoutMs: number, signal?: AbortSignal) {
        const timeout = AbortSignal.timeout(timeoutMs);
        let response: Response;
        try {
            response = await options.request(url, {
                method: "GET",
                headers: { Authorization: `Bearer ${options.readKey}`, Accept: accept },
                redirect: "error",
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            });
        } catch (error) {
            throw new CatalogueIslandError("unavailable", error);
        }
        if (response.ok) return response;
        await response.body?.cancel().catch(() => undefined);
        throw new CatalogueIslandError(response.status === 404 ? "not_found" : "unavailable");
    }

    function versionUrl(id: string, version: number) {
        if (!taskId.safeParse(id).success || !taskVersion.safeParse(version).success) throw new CatalogueIslandError("not_found");
        return new URL(`v1/tasks/${encodeURIComponent(id)}/versions/${version}`, base);
    }

    function documentUrl(id: string, version: number, document: string) {
        if (!documentId.safeParse(document).success) throw new CatalogueIslandError("not_found");
        const url = versionUrl(id, version);
        url.pathname += `/documents/${encodeURIComponent(document)}`;
        return url;
    }

    async function openBlob(url: URL, signal: AbortSignal) {
        let response: Response;
        try {
            response = await options.request(url, { method: "GET", redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
        } catch {
            // This request URL includes a credential. Keep the failure independent of its URL.
            signal.throwIfAborted();
            throw new CatalogueIslandError("unavailable");
        }
        if (!response.ok || response.redirected) {
            await response.body?.cancel().catch(() => undefined);
            throw new CatalogueIslandError("unavailable");
        }
        return response;
    }

    async function linkedUrls(source: DemoSource, signal: AbortSignal) {
        const url = documentUrl(source.taskId, source.taskVersion, source.documentId);
        url.pathname += "/links";
        const links = await readIslandJson(await get(url, "application/json", 15_000, signal), documentLinks);
        if (Date.parse(links.expiresAt) <= Date.now()) throw new CatalogueIslandError("unavailable");
        const filePath = `/sha256/${source.sha256}`;
        const file = validatedBlobUrl(links.fileUrl, filePath);
        return { links, file, filePath };
    }

    return {
        async postJson<T>(path: string, body: unknown, schema: z.ZodType<T>, signal?: AbortSignal): Promise<T> {
            const url = new URL(path, base);
            if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname)) throw new CatalogueIslandError("unavailable");
            const timeout = AbortSignal.timeout(15_000);
            let response: Response;
            try {
                response = await options.request(url, {
                    method: "POST",
                    headers: { Authorization: `Bearer ${options.readKey}`, Accept: "application/json", "Content-Type": "application/json" },
                    body: JSON.stringify(body),
                    redirect: "error",
                    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
                });
            } catch (error) {
                throw new CatalogueIslandError("unavailable", error);
            }
            if (!response.ok || response.redirected) {
                await response.body?.cancel().catch(() => undefined);
                throw new CatalogueIslandError(response.status === 404 ? "not_found" : "unavailable");
            }
            return readIslandJson(response, schema);
        },
        list(query: CatalogueListQuery = {}): Promise<CatalogueTaskList> {
            const url = new URL("v1/tasks", base);
            for (const key of ["search", "practice_area", "jurisdiction", "work_type", "offset", "limit"] as const) {
                const value = query[key];
                if (value !== undefined && value !== "") url.searchParams.set(key, String(value));
            }
            const key = url.search;
            const current = lists.get(key);
            if (current && current.expires > Date.now()) return current.result;
            lists.delete(key);
            if (lists.size >= MAX_LIST_CACHE_ENTRIES) lists.delete(lists.keys().next().value!);
            const result = get(url, "application/json", 10_000).then((response) => readIslandJson(response, catalogueList));
            lists.set(key, { expires: Date.now() + LIST_CACHE_MS, result });
            void result.catch(() => {
                if (lists.get(key)?.result === result) lists.delete(key);
            });
            return result;
        },
        async getVersion(id: string, version: number, signal?: AbortSignal): Promise<CatalogueTaskVersion> {
            const value = await readIslandJson(await get(versionUrl(id, version), "application/json", 15_000, signal), catalogueVersion);
            if (value.id !== id || value.taskVersion !== version || value.documents.length !== value.documentCount ||
                value.documents.reduce((total, document) => total + document.size, 0) !== value.totalDocumentBytes ||
                value.rubric.criteria.length !== value.criteriaCount || new Set(value.documents.map(({ id }) => id)).size !== value.documents.length) {
                throw new CatalogueIslandError("unavailable");
            }
            return value;
        },
        async openDocument(id: string, version: number, document: string, signal?: AbortSignal): Promise<Response> {
            const url = documentUrl(id, version, document);
            const response = await get(url, "application/octet-stream", 120_000, signal);
            if (!response.body) throw new CatalogueIslandError("unavailable");
            return response;
        },
        async openLinkedFile(source: DemoSource, signal: AbortSignal): Promise<ReadableStream<Uint8Array>> {
            const { file } = await linkedUrls(source, signal);
            const response = await openBlob(file, signal);
            if (!response.body) throw new CatalogueIslandError("unavailable");
            return response.body;
        },
        async readLinkedText(source: DemoSource, signal: AbortSignal): Promise<string | null> {
            if (source.textFormatVersion !== KNOWN_TEXT_FORMAT || !source.textSha256 || source.textSize === null) return null;
            const { links, file, filePath } = await linkedUrls(source, signal);
            if (!links.textUrl || links.textFormatVersion !== source.textFormatVersion) throw new CatalogueIslandError("unavailable");
            const textUrl = validatedBlobUrl(links.textUrl, `${filePath}/text/${source.textFormatVersion}/${source.textSha256}`);
            if (textUrl.origin !== file.origin || textUrl.pathname.split("/")[1] !== file.pathname.split("/")[1])
                throw new CatalogueIslandError("unavailable");
            try {
                return await verifiedText(await openBlob(textUrl, signal), {
                    sha256: source.textSha256, size: source.textSize, formatVersion: source.textFormatVersion,
                }, true);
            } catch {
                signal.throwIfAborted();
                throw new CatalogueIslandError("unavailable");
            }
        },
        async getDocumentSource(id: string, version: number, document: CatalogueDocument, signal: AbortSignal) {
            const url = documentUrl(id, version, document.id);
            url.pathname += "/links";
            const response = await get(url, "application/json", 15_000, signal);
            const links = await readIslandJson(response, documentLinks).catch(() => {
                signal.throwIfAborted();
                throw new CatalogueIslandError("unavailable");
            });
            if (Date.parse(links.expiresAt) <= Date.now()) throw new CatalogueIslandError("unavailable");
            const filePath = `/sha256/${document.sha256}`;
            const file = validatedBlobUrl(links.fileUrl, filePath);
            let text: string | undefined;
            if (document.text?.formatVersion === KNOWN_TEXT_FORMAT) {
                if (!links.textUrl || links.textFormatVersion !== document.text.formatVersion) throw new CatalogueIslandError("unavailable");
                const textUrl = validatedBlobUrl(links.textUrl, `${filePath}/text/${links.textFormatVersion}/${document.text.sha256}`);
                if (textUrl.origin !== file.origin || textUrl.pathname.split("/")[1] !== file.pathname.split("/")[1])
                    throw new CatalogueIslandError("unavailable");
                try {
                    text = await verifiedText(await openBlob(textUrl, signal), document.text);
                } catch {
                    signal.throwIfAborted();
                    throw new CatalogueIslandError("unavailable");
                }
            }
            return { url: file, text, async open(signal: AbortSignal) {
                const response = await openBlob(file, signal);
                if (!response.body) throw new CatalogueIslandError("unavailable");
                return response.body;
            } };
        },
    };
}

export type CatalogueIslandClient = ReturnType<typeof createCatalogueIslandClient>;
