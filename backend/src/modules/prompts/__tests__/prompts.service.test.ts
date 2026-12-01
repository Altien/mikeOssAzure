import { describe, expect, it } from "vitest";
import type { Db } from "../../../lib/supabase";
import { makeFakeDb } from "../../../test/helpers/fakeDb";
import { mutateProjectPrompts, readProjectPrompts, resolveProjectPromptProvenance } from "../prompts.service";

const projectId = "00000000-0000-4000-8000-000000000001";
const promptId = "00000000-0000-4000-8000-000000000002";
const actor = { projectId, userId: "member-1", userEmail: "member@example.com" };
const createdAt = "2026-11-28T12:00:00.000Z";
const updatedAt = "2026-11-28T12:05:00.000Z";
const input = { title: "Review a lease", body: "List the renewal options." };
const row = {
    id: promptId, project_id: projectId, ...input, position: 0, created_by: actor.userId,
    created_at: createdAt, updated_at: updatedAt,
};

describe("project prompt library service", () => {
    it.each(["owner", "editor", "viewer"])("allows a project %s to read and manage prompts", async (role) => {
        const fake = makeFakeDb((call) => {
            if (call.table === "projects") return { data: { id: projectId, user_id: "creator" } };
            if (call.table === "project_access_grants") return { data: { role } };
            if (call.table === "project_prompts") return { data: [row] };
            if (call.table === "mutate_project_prompts") {
                return { data: (call.payload as { p_action: string }).p_action === "reorder" ? [row] : row };
            }
            throw new Error(`Unexpected table ${call.table}`);
        });
        const db = fake.db as unknown as Db;
        expect(await readProjectPrompts(db, actor)).toMatchObject({ ok: true, data: { prompts: [{ id: promptId }] } });
        expect(await mutateProjectPrompts(db, actor, { action: "create", input })).toMatchObject({ ok: true });
        expect(await mutateProjectPrompts(db, actor, { action: "update", promptId, input })).toMatchObject({ ok: true });
        expect(await mutateProjectPrompts(db, actor, { action: "reorder", promptIds: [promptId] })).toMatchObject({ ok: true });
        expect(await mutateProjectPrompts(db, actor, { action: "delete", promptId })).toEqual({ ok: true, data: null });
        expect(fake.callsFor("mutate_project_prompts").map(({ payload }) => payload)).toEqual([
            { p_project_id: projectId, p_action: "create", p_actor_id: actor.userId, p_title: input.title, p_body: input.body },
            { p_project_id: projectId, p_action: "update", p_actor_id: actor.userId, p_title: input.title, p_body: input.body, p_prompt_id: promptId },
            { p_project_id: projectId, p_action: "reorder", p_actor_id: actor.userId, p_order: [promptId] },
            { p_project_id: projectId, p_action: "delete", p_actor_id: actor.userId, p_prompt_id: promptId },
        ]);
    });

    it.each([
        { label: "unshared project", project: { id: projectId, user_id: "other-user" } },
        { label: "project hidden by tenant RLS", project: null },
    ])("denies a $label without querying or mutating prompts", async ({ project }) => {
        const fake = makeFakeDb((call) => ({ data: call.table === "projects" ? project : null }));
        const db = fake.db as unknown as Db;
        const denied = { ok: false, kind: "not_found", detail: "Project not found" };
        expect(await readProjectPrompts(db, actor)).toEqual(denied);
        expect(await mutateProjectPrompts(db, actor, { action: "delete", promptId })).toEqual(denied);
        expect(fake.callsFor("project_prompts")).toHaveLength(0);
        expect(fake.callsFor("mutate_project_prompts")).toHaveLength(0);
    });

    it("orders the library by saved position after paging by ID", async () => {
        const anotherId = "00000000-0000-4000-8000-000000000003";
        const fake = makeFakeDb((call) => call.table === "projects"
            ? { data: { id: projectId, user_id: actor.userId } }
            : { data: call.table === "project_prompts" ? [{ ...row, position: 1 }, { ...row, id: anotherId }] : null });
        expect(await readProjectPrompts(fake.db as unknown as Db, actor)).toMatchObject({
            ok: true, data: { prompts: [{ id: anotherId, position: 0 }, { id: promptId, position: 1 }] },
        });
    });

    it("scopes provenance to the project and preserves only the current stamp", async () => {
        const fake = makeFakeDb(() => ({ data: row }));
        expect(await resolveProjectPromptProvenance(fake.db as unknown as Db, projectId, {
            promptId, promptUpdatedAt: updatedAt,
        })).toEqual({ ok: true, data: { prompt_id: promptId, prompt_updated_at: updatedAt } });
        expect(fake.callsFor("project_prompts")[0].filters).toEqual([
            ["eq", "project_id", projectId], ["eq", "id", promptId],
        ]);
        for (const stamp of [createdAt, "2026-11-28T12:06:00.000Z", undefined]) {
            expect(await resolveProjectPromptProvenance(fake.db as unknown as Db, projectId, {
                promptId, promptUpdatedAt: stamp,
            })).toEqual({ ok: true, data: { prompt_id: promptId, prompt_updated_at: null } });
        }
    });
});
