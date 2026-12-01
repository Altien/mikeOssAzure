import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { createFileReadStream, downloadFile } from "../storage";
import type { Db } from "../supabase";
import { openCatalogueIsland } from "./config";
import { CatalogueIslandError, type DemoSource } from "./island";

export type { DemoSource } from "./island";

const LINKED_VERSION_PREFIX = "demo-catalogue:";
export function isLinkedVersionPath(path: string): boolean {
    return path.startsWith(LINKED_VERSION_PREFIX);
}

type VersionContent = { storage_path: string; demo_source?: DemoSource | null; size_bytes?: number | null };

async function requireIsland(db: Db) {
    const opened = await openCatalogueIsland(db);
    if (!opened.ok) throw new CatalogueIslandError("unavailable");
    return opened.data.island;
}

/** Use only for a version whose document access the calling service checked. */
export function openVersionBytes(db: Db, version: VersionContent, signal?: AbortSignal): Readable {
    if (!isLinkedVersionPath(version.storage_path)) return createFileReadStream(version.storage_path);
    return Readable.from((async function* () {
        const source = version.demo_source;
        const size = version.size_bytes;
        if (!source || !size) throw new CatalogueIslandError("unavailable");
        const versionId = version.storage_path.slice(LINKED_VERSION_PREFIX.length);
        const { data, error } = await db.rpc("linked_demo_source_current", { p_version_id: versionId, p_demo_source: source });
        if (error) throw error;
        if (data !== true) throw new CatalogueIslandError("not_found");
        const island = await requireIsland(db);
        const controller = new AbortController();
        const readSignal = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
        const reader = (await island.openLinkedFile(source, readSignal)).getReader();
        const digest = createHash("sha256");
        let bytes = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) break;
                bytes += value.byteLength;
                if (bytes > size) throw new CatalogueIslandError("unavailable");
                digest.update(value);
                // Hold the final chunk until the entire response is verified.
                // A Content-Length download must never complete on a bad hash.
                if (bytes === size) {
                    if (!(await reader.read()).done || digest.digest("hex") !== source.sha256)
                        throw new CatalogueIslandError("unavailable");
                    yield value;
                    return;
                }
                yield value;
            }
            throw new CatalogueIslandError("unavailable");
        } catch {
            signal?.throwIfAborted();
            throw new CatalogueIslandError("unavailable");
        } finally {
            controller.abort();
            await reader.cancel().catch(() => undefined);
            reader.releaseLock();
        }
    })(), { objectMode: false, signal });
}

/** Use only for a version whose document access the calling service checked. */
export async function readVersionBytes(db: Db, version: VersionContent, signal?: AbortSignal): Promise<ArrayBuffer | null> {
    if (!isLinkedVersionPath(version.storage_path)) return downloadFile(version.storage_path);
    const size = version.size_bytes;
    if (!size || size > 100 * 1024 * 1024) throw new CatalogueIslandError("unavailable");
    const result = new Uint8Array(size);
    let offset = 0;
    for await (const chunk of openVersionBytes(db, version, signal)) {
        result.set(chunk, offset);
        offset += chunk.length;
    }
    return result.buffer;
}

/** Use only after resolving the immutable source through an authorized text query. */
export async function readLinkedVersionText(db: Db, source: DemoSource, signal?: AbortSignal): Promise<string | null> {
    const island = await requireIsland(db);
    return island.readLinkedText(source, signal ?? AbortSignal.timeout(120_000));
}
