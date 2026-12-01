import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeFakeDb } from "../../test/helpers/fakeDb";
import { createServerSupabase } from "../../lib/supabase";
import { runWithTenant } from "../../lib/tenantContext";
import { makeApp } from "../../test/helpers/buildTestApp";

const actor = vi.hoisted(() => ({ tenantAdmin: false }));

vi.mock("../../lib/supabase", async (importOriginal) => ({
    ...await importOriginal<typeof import("../../lib/supabase")>(),
    createServerSupabase: vi.fn(),
}));

vi.mock("../../middleware/auth", () => ({
    requireAuth: (req: { method: string }, res: { locals: Record<string, unknown> }, next: () => void) => {
        res.locals.userId = "u1";
        res.locals.userEmail = "viewer@example.com";
        if (!actor.tenantAdmin) return next();
        runWithTenant({ tenantId: "prompt-a", userId: "u1", roles: ["TenantAdmin"], pooled: true, readOnly: req.method === "GET" }, next);
    },
    requireMfaIfEnrolled: (_req: unknown, _res: unknown, next: () => void) => next(),
}));

const projectId = "00000000-0000-4000-8000-000000000001";
const promptId = "00000000-0000-4000-8000-000000000002";
const secondId = "00000000-0000-4000-8000-000000000003";
const root = `/api/projects/${projectId}/prompts`;
const stamp = "2026-11-28T12:00:00.000Z";
const row = {
    id: promptId, project_id: projectId, title: "Review lease", body: "Check the expiry date.",
    position: 0, created_by: "u1", created_at: stamp, updated_at: stamp,
};

describe("project prompts routes", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        actor.tenantAdmin = false;
    });

    it("mounts the CRUD and reorder endpoints for a project viewer", async () => {
        const fake = makeFakeDb((call) => {
            if (call.table === "projects") return { data: { id: projectId, user_id: "project-owner" } };
            if (call.table === "project_access_grants") return { data: { role: "viewer" } };
            if (call.table === "project_prompts") return { data: [row] };
            const { p_action, p_title, p_body } = call.payload as Record<string, string>;
            if (p_action === "reorder") return { data: [{ ...row, id: secondId }, { ...row, position: 1 }] };
            if (p_action === "delete") return { data: row };
            return { data: { ...row, title: p_title, body: p_body } };
        });
        vi.mocked(createServerSupabase).mockReturnValue(fake.db as never);
        const api = request(makeApp());

        const listed = await api.get(root).expect(200);
        expect(listed.body.prompts).toEqual([{
            id: promptId, projectId, title: row.title, body: row.body, position: 0,
            createdBy: "u1", createdAt: stamp, updatedAt: stamp,
        }]);
        const created = await api.post(root).send({ title: " Review lease  ", body: "  Keep formatting\n" }).expect(201);
        expect(created.body.prompt).toMatchObject({ title: "Review lease", body: "  Keep formatting\n" });
        const updated = await api.patch(`${root}/${promptId}`).send({ title: "New title", body: row.body }).expect(200);
        expect(updated.body.prompt.title).toBe("New title");
        const reordered = await api.put(`${root}/reorder`).send({ promptIds: [secondId, promptId] }).expect(200);
        expect(reordered.body.prompts.map(({ id }: { id: string }) => id)).toEqual([secondId, promptId]);
        await api.delete(`${root}/${promptId}`).expect(204);
        expect(fake.callsFor("mutate_project_prompts")[2].payload).toMatchObject({ p_order: [secondId, promptId] });
    });

    it("lets a tenant administrator list prompts through an audited opening but rejects all writes", async () => {
        actor.tenantAdmin = true;
        const fake = makeFakeDb((call) => {
            if (call.table === "projects") return { data: { id: projectId, user_id: "project-owner", tenant_id: "prompt-a" } };
            if (call.table === "project_prompts") return { data: [row] };
            return { data: null };
        });
        vi.mocked(createServerSupabase).mockReturnValue(fake.db as never);
        const api = request(makeApp());

        const { body } = await api.get(root).expect(200);
        expect(body.prompts).toEqual([expect.objectContaining({ id: promptId })]);
        expect(fake.callsFor("audit_events", "insert").map(({ payload }) => payload)).toEqual([
            expect.objectContaining({ action: "tenant_admin.content_read", project_id: projectId }),
        ]);
        const input = { title: row.title, body: row.body };
        await api.post(root).send(input).expect(404);
        await api.patch(`${root}/${promptId}`).send(input).expect(404);
        await api.put(`${root}/reorder`).send({ promptIds: [promptId] }).expect(404);
        await api.delete(`${root}/${promptId}`).expect(404);
        expect(fake.callsFor("mutate_project_prompts")).toHaveLength(0);
    });

    it("rejects duplicate IDs before touching storage and returns a conflict for a stale order", async () => {
        const conflict = { code: "22023", message: "database error should stay private" };
        const fake = makeFakeDb((call) => {
            if (call.table === "projects") return { data: { id: projectId, user_id: "u1" } };
            if (call.table === "mutate_project_prompts") return { error: conflict };
            return { data: null };
        });
        vi.mocked(createServerSupabase).mockReturnValue(fake.db as never);
        const api = request(makeApp());

        await api.put(`${root}/reorder`).send({ promptIds: [promptId, promptId] }).expect(400);
        expect(fake.calls).toHaveLength(0);
        const result = await api.put(`${root}/reorder`).send({ promptIds: [secondId] }).expect(409);
        expect(result.body.code).toBe("project_prompts_changed");
        expect(result.body.detail).not.toContain(conflict.message);
    });
});
