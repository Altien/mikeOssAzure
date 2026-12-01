import { randomUUID } from "node:crypto";
import path from "node:path";
import { createClient } from "@supabase/supabase-js";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveProjectPromptProvenance } from "../../modules/prompts/prompts.service";
import { runMigrationCommand } from "../../scripts/migrationLedger";

const adminUrl = process.env.MIKE_TENANT_RLS_TEST_ADMIN_URL;
const quiet = { info: () => {}, warn: () => {}, error: console.error };

const setTenant = (client: Client, tenantId: string) => client.query("select set_config('request.jwt.claims', $1, true)", [
    JSON.stringify({ role: "tenant_app", tenant_id: tenantId }),
]);

async function createPrompt(client: Client, projectId: string, userId: string, title: string) {
    const { rows } = await client.query(
        "select public.mutate_project_prompts($1, 'create', $2, p_title => $3, p_body => 'Read the draft') as prompt",
        [projectId, userId, title],
    );
    return rows[0].prompt;
}

describe.skipIf(!adminUrl)("project prompts on a disposable PostgreSQL server", () => {
    const database = `mike_prompt_test_${randomUUID().replaceAll("-", "")}`;
    let databaseUrl: string;
    let admin: Client | undefined;
    let db: Client;

    beforeAll(async () => {
        admin = new Client({ connectionString: adminUrl });
        await admin.connect();
        await admin.query(`do $$ begin
            if not exists (select 1 from pg_roles where rolname = 'web_anon') then create role web_anon nologin; end if;
            if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated nologin; end if;
            if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role nologin bypassrls; end if;
        end $$`);
        await admin.query(`create database ${database}`);
        const url = new URL(adminUrl!);
        url.pathname = `/${database}`;
        databaseUrl = url.toString();
        db = new Client({ connectionString: databaseUrl });
        await db.connect();
        await expect(runMigrationCommand(db, { kind: "up" }, path.resolve(__dirname, "../../../migrations"), quiet)).resolves.toBe(0);
    }, 600_000);

    afterAll(async () => {
        await db?.end().catch(() => {});
        await admin?.query(`drop database if exists ${database} with (force)`).catch(() => {});
        await admin?.end();
    });

    it("reorders prompts without changing their revision, fences other tenants, and cascades on project deletion", async () => {
        const project = randomUUID();
        const member = randomUUID();
        await db.query("begin");
        try {
            await db.query("set local role service_role");
            await db.query("select set_config('request.jwt.claims', '{\"role\":\"service_role\"}', true)");
            await db.query("insert into public.tenants (tenant_id, status) values ('prompt-a', 'active'), ('prompt-b', 'active')");

            await db.query("set local role tenant_app");
            await setTenant(db, "prompt-a");
            await db.query("insert into public.user_profiles (tenant_id, user_id) values ('prompt-a', $1)", [member]);
            await db.query("insert into public.projects (id, tenant_id, name, user_id) values ($1, 'prompt-a', 'Example project', 'owner-a')", [project]);
            const create = (title: string) => createPrompt(db, project, member, title);
            const first = await create("First");
            const second = await create("Second");
            expect([first.position, second.position]).toEqual([0, 1]);
            expect(first).toMatchObject({ tenant_id: "prompt-a", owner_type: "project", created_by: member });

            const ordered = await db.query(
                "select public.mutate_project_prompts($1, 'reorder', $2, p_order => $3) as prompts",
                [project, member, [second.id, first.id]],
            );
            expect(ordered.rows[0].prompts).toMatchObject([
                { id: second.id, position: 0, updated_at: second.updated_at },
                { id: first.id, position: 1, updated_at: first.updated_at },
            ]);

            const third = await create("Third");
            await db.query("savepoint stale_order");
            await expect(db.query("select public.mutate_project_prompts($1, 'reorder', $2, p_order => $3)", [
                project, member, [first.id, second.id],
            ])).rejects.toMatchObject({ code: "22023" });
            await db.query("rollback to savepoint stale_order");
            expect((await db.query("select id from public.project_prompts where project_id = $1 order by position", [project])).rows).toEqual([
                { id: second.id }, { id: first.id }, { id: third.id },
            ]);

            await setTenant(db, "prompt-b");
            expect((await db.query("select id from public.project_prompts where project_id = $1", [project])).rows).toEqual([]);
            expect(await create("Cross-tenant write")).toBeNull();
            await setTenant(db, "prompt-a");

            await db.query("delete from public.user_profiles where user_id = $1", [member]);
            expect((await db.query("select created_by from public.project_prompts where project_id = $1", [project])).rows).toEqual([
                { created_by: null }, { created_by: null }, { created_by: null },
            ]);
            await db.query("delete from public.projects where id = $1", [project]);
            expect((await db.query("select id from public.project_prompts where project_id = $1", [project])).rows).toEqual([]);
        } finally {
            await db.query("rollback");
        }
    });

    it("resolves provenance only in the requested project even when another project in the tenant owns the prompt", async () => {
        const [project, otherProject] = [randomUUID(), randomUUID()];
        await db.query("begin");
        try {
            await db.query("set local role service_role");
            await db.query("insert into public.tenants (tenant_id, status) values ('prompt-scope', 'active')");
            await db.query("set local role tenant_app");
            await setTenant(db, "prompt-scope");
            await db.query(`insert into public.projects (id, tenant_id, name, user_id)
                values ($1, 'prompt-scope', 'First project', 'owner-a'), ($2, 'prompt-scope', 'Second project', 'owner-a')`, [project, otherProject]);
            const prompt = await createPrompt(db, otherProject, "owner-a", "Another project’s prompt");

            // PostgREST only translates this read. Pass its actual equality
            // filters into PostgreSQL under the same tenant role.
            const client = createClient("http://localhost", "fixture-key", {
                auth: { persistSession: false },
                global: { fetch: async (input) => {
                    const url = new URL(String(input));
                    expect(url.pathname).toBe("/rest/v1/project_prompts");
                    const projectFilter = url.searchParams.get("project_id")?.slice(3) ?? null;
                    const id = url.searchParams.get("id")?.slice(3) ?? null;
                    const { rows } = await db.query(`select id, updated_at from public.project_prompts
                        where id = $1 and ($2::uuid is null or project_id = $2)`, [id, projectFilter]);
                    return Response.json(rows);
                } },
            });
            const selection = { promptId: prompt.id, promptUpdatedAt: new Date(prompt.updated_at).toISOString() };
            await expect(resolveProjectPromptProvenance(client, project, selection)).resolves.toEqual({ ok: true, data: null });
            await expect(resolveProjectPromptProvenance(client, otherProject, selection)).resolves.toEqual({
                ok: true, data: { prompt_id: prompt.id, prompt_updated_at: selection.promptUpdatedAt },
            });
        } finally {
            await db.query("rollback");
        }
    });

    it("serializes concurrent creates to assign distinct positions", async () => {
        const project = randomUUID();
        await db.query("insert into public.tenants (tenant_id, status) values ('prompt-concurrent', 'active')");
        await db.query(`insert into public.projects (id, tenant_id, name, user_id)
            values ($1, 'prompt-concurrent', 'Concurrent project', 'owner-a')`, [project]);
        const secondDb = new Client({ connectionString: databaseUrl });
        await secondDb.connect();
        try {
            const { rows: [{ pid }] } = await secondDb.query("select pg_backend_pid() as pid");
            for (const client of [db, secondDb]) {
                await client.query("begin");
                await client.query("set local role tenant_app");
                await setTenant(client, "prompt-concurrent");
            }
            const first = await createPrompt(db, project, "owner-a", "First");
            const second = Promise.allSettled([createPrompt(secondDb, project, "owner-a", "Second")]);
            await vi.waitFor(async () => {
                const { rows } = await admin!.query("select cardinality(pg_blocking_pids($1)) as blockers", [pid]);
                expect(rows[0].blockers).toBe(1);
            }, { timeout: 5000 });
            await db.query("commit");
            expect(first.position).toBe(0);
            expect(await second).toEqual([{ status: "fulfilled", value: expect.objectContaining({ position: 1 }) }]);
            await secondDb.query("commit");
        } finally {
            await db.query("rollback");
            await secondDb.end();
        }
    });
});
