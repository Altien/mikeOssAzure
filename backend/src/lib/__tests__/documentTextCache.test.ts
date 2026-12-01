import { describe, expect, it, vi } from "vitest";
import { scriptedDb } from "../../__tests__/helpers/scriptedDb";
const readLinkedVersionText = vi.hoisted(() => vi.fn());
vi.mock("../demoCatalogue/versionContent", async load => ({
    ...(await load<typeof import("../demoCatalogue/versionContent")>()),
    readLinkedVersionText,
}));
import { loadVersionTextState, cachedTextForModel } from "../documentTextCache";
const linked = {
    storage_path: "demo-catalogue:version",
    text_revision: "revision",
    demo_source: { taskId: "harvey-labs/sample", taskVersion: 2, documentId: "source" },
};
describe("revision-bound text cache", () => {
    it("uses ready text only from the same live document/version/revision/path", async () => {
        const fake = scriptedDb([{ table: "document_versions", data: { text_revision: "new", document_version_texts: { extractor_version: 1, source_revision: "new", status: "ready", text_content: "clause", textless_page_count: 2 } } }]);
        const state = await loadVersionTextState(fake.db, "doc", "version", "source");
        expect(state).toEqual({ revision: "new", text: "clause", textlessPageCount: 2 });
        expect(fake.calls[0].filters).toEqual([["eq", "id", "version"], ["eq", "document_id", "doc"], ["is", "deleted_at", null], ["eq", "storage_path", "source"]]);
        expect(cachedTextForModel(state!)).toContain("need OCR"); fake.done();
    });
    it.each([['old', 'ready'], ['new', 'pending'], ['new', 'failed']])("refuses %s/%s text", async (revision, status) => {
        const fake = scriptedDb([{ table: "document_versions", data: { text_revision: "new", document_version_texts: { extractor_version: 1, source_revision: revision, status, text_content: "stale" } } }]);
        expect((await loadVersionTextState(fake.db, "doc", "version"))?.text).toBeNull();
    });
    it("refuses ready text produced by an obsolete extractor", async () => {
        const fake = scriptedDb([{ table: "document_versions", data: { text_revision: "new", document_version_texts: { extractor_version: 0, source_revision: "new", status: "ready", text_content: "old interpretation" } } }]);
        expect((await loadVersionTextState(fake.db, "doc", "version"))?.text).toBeNull();
    });
    it("distinguishes ready empty text from a missing cache entry", async () => {
        const fake = scriptedDb([{ table: "document_versions", data: { text_revision: "new", document_version_texts: [{ extractor_version: 1, source_revision: "new", status: "ready", text_content: "" }] } }]);
        expect((await loadVersionTextState(fake.db, "doc", "version"))?.text).toBe("");
    });
    it("reads linked text only when the live version still has the same catalogue pin", async () => {
        readLinkedVersionText.mockReset().mockResolvedValue("");
        const granted = scriptedDb([
            { table: "document_versions", data: linked },
            { rpc: "linked_demo_source_current", data: true },
        ]);
        expect(await loadVersionTextState(granted.db, "doc", "version", linked.storage_path)).toEqual({
            revision: "revision", text: "", textlessPageCount: 0,
        });
        expect(granted.calls[1].args).toEqual({ p_version_id: "version", p_demo_source: linked.demo_source });
        const replaced = scriptedDb([
            { table: "document_versions", data: linked },
            { rpc: "linked_demo_source_current", data: false },
        ]);
        await expect(loadVersionTextState(replaced.db, "doc", "version", linked.storage_path)).rejects.toMatchObject({ kind: "not_found" });
        expect(readLinkedVersionText).toHaveBeenCalledExactlyOnceWith(granted.db, linked.demo_source);
        granted.done();
        replaced.done();
    });
});
