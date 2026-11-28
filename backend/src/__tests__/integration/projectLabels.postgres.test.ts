// Set MIKE_TENANT_RLS_TEST_ADMIN_URL to a superuser URL on a disposable
// PostgreSQL server, then run this file with Vitest from backend/.
import { randomBytes } from "node:crypto";
import path from "node:path";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { runMigrationCommand } from "../../scripts/migrationLedger";

const adminUrl = process.env.MIKE_TENANT_RLS_TEST_ADMIN_URL;
const quiet = { info: () => {}, warn: () => {}, error: console.error };
const MIGRATOR = "mike_rls_test_migrator";
const [nonmatch, legacy, labeled, inaccessible, otherTenant] = [1, 2, 3, 4, 5]
  .map((n) => `01941000-0000-4000-8000-00000000000${n}`);
const actor = "label-owner";
const filters = JSON.stringify({ jurisdiction: "uK", work_type: "REVIEW" });

describe.skipIf(!adminUrl)("project grouping labels on PostgreSQL", () => {
  const database = `mike_labels_test_${process.pid}_${Date.now()}`;
  const password = randomBytes(12).toString("hex");
  let admin: Client;
  let db: Client;

  beforeAll(async () => {
    admin = new Client({ connectionString: adminUrl });
    await admin.connect();
    await admin.query(`do $$ declare role_name text; begin
      if not exists (select 1 from pg_roles where rolname='web_anon') then create role web_anon nologin; end if;
      if not exists (select 1 from pg_roles where rolname='authenticated') then create role authenticated nologin; end if;
      if not exists (select 1 from pg_roles where rolname='service_role') then create role service_role nologin bypassrls; end if;
      if not exists (select 1 from pg_roles where rolname='${MIGRATOR}') then
        create role ${MIGRATOR} login nosuperuser nobypassrls createrole createdb;
      end if;
      -- Earlier runs can leave migration roles on this disposable server.
      for role_name in select rolname from pg_roles
        where rolname in ('tenant_definer', 'tenant_app', 'control_plane')
      loop
        execute format('grant %I to ${MIGRATOR} with admin option', role_name);
      end loop;
    end $$`);
    await admin.query(`alter role ${MIGRATOR} with login password '${password}' nosuperuser nobypassrls createrole createdb`);
    await admin.query(`grant web_anon, authenticated, service_role to ${MIGRATOR} with admin option`);
    await admin.query(`create database ${database} owner ${MIGRATOR}`);
    const url = new URL(adminUrl!);
    url.username = MIGRATOR;
    url.password = password;
    url.pathname = `/${database}`;
    db = new Client({ connectionString: url.toString() });
    await db.connect();
    await expect(runMigrationCommand(db, { kind: "up" }, path.resolve(__dirname, "../../../migrations"), quiet)).resolves.toBe(0);
    await admin.query(`grant tenant_app to ${MIGRATOR} with set true`);
  }, 600_000);

  afterAll(async () => {
    await db?.end().catch(() => {});
    if (admin) {
      await admin.query(`revoke set option for tenant_app from ${MIGRATOR}`).catch(() => {});
      await admin.query(`drop database if exists ${database} with (force)`).catch(() => {});
      await admin.end();
    }
  });

  beforeEach(async () => {
    await db.query("begin");
    await db.query("set local role service_role");
    await db.query("insert into public.tenants (tenant_id, status) values ('labels-a', 'active'), ('labels-b', 'active')");
    await db.query(`insert into public.projects (id, tenant_id, user_id, name, practice, created_at) values
      ($1, 'labels-a', $6, 'A nonmatch', 'Employment', '2026-01-03'),
      ($2, 'labels-a', $6, 'B legacy practice', 'Employment', '2026-01-02'),
      ($3, 'labels-a', $6, 'C labelled practice', null, '2026-01-01'),
      ($4, 'labels-a', 'other-owner', 'D inaccessible', null, '2026-01-01'),
      ($5, 'labels-b', $6, 'E other tenant', null, '2026-01-01')`,
      [nonmatch, legacy, labeled, inaccessible, otherTenant, actor]);
    await db.query(`insert into public.project_labels (tenant_id, project_id, dimension, value) values
      ('labels-a', $1, 'jurisdiction', 'uk'), ('labels-a', $1, 'work_type', 'Drafting'),
      ('labels-a', $2, 'jurisdiction', 'UK'), ('labels-a', $2, 'work_type', 'Review'),
      ('labels-a', $3, 'practice_area', 'employment'), ('labels-a', $3, 'practice_area', 'Commercial'),
      ('labels-a', $3, 'jurisdiction', 'UK'), ('labels-a', $3, 'work_type', 'Review'),
      ('labels-a', $4, 'jurisdiction', 'Inaccessible'), ('labels-b', $5, 'jurisdiction', 'Other tenant')`,
      [nonmatch, legacy, labeled, inaccessible, otherTenant]);
  });

  afterEach(async () => {
    await db.query("rollback");
  });

  async function asTenant() {
    await db.query("set local role tenant_app");
    await db.query("select set_config('request.jwt.claims', $1, true)", [
      JSON.stringify({ role: "tenant_app", tenant_id: "labels-a", sub: actor }),
    ]);
  }

  async function expectRejectedQuery(sql: string, args: unknown[], code: string) {
    await db.query("savepoint rejected_write");
    try {
      await expect(db.query(sql, args)).rejects.toMatchObject({ code });
    } finally {
      await db.query("rollback to savepoint rejected_write");
      await db.query("release savepoint rejected_write");
    }
  }

  it("filters before pagination and applies the same filters to bulk IDs", async () => {
    await asTenant();
    const firstPage = await db.query(`select id, labels from public.get_projects_overview(
      $1, null, 'all', 1, 0, null, 'name', 'asc', 'employment', null, 'personal', p_label_filters => $2)`, [actor, filters]);
    expect(firstPage.rows).toEqual([{ id: legacy, labels: expect.any(Array) }]);
    const secondPage = await db.query(`select id, labels from public.get_projects_overview(
      $1, null, 'all', 1, 1, null, 'name', 'asc', 'EMPLOYMENT', null, 'personal', p_label_filters => $2)`, [actor, filters]);
    expect(secondPage.rows).toEqual([{ id: labeled, labels: [
      { dimension: "jurisdiction", value: "UK" }, { dimension: "practice_area", value: "Commercial" },
      { dimension: "practice_area", value: "employment" }, { dimension: "work_type", value: "Review" },
    ] }]);
    const ids = await db.query(`select id from public.get_project_ids_overview(
      $1, null, 'all', null, 'Employment', null, 100, 0, 'personal', $2)`, [actor, filters]);
    expect(ids.rows).toEqual([{ id: legacy }, { id: labeled }]);
    const defaults = await db.query(`select id from public.get_projects_overview(
      $1, null, 'all', 10, 0, null, 'name', 'asc', null, null)`, [actor]);
    expect(defaults.rows).toEqual([{ id: nonmatch }, { id: legacy }, { id: labeled }]);
    const picker = await db.query("select id from public.get_projects_overview($1, null) order by name", [actor]);
    expect(picker.rows).toEqual(defaults.rows);
  });

  it("offers each case-insensitive option once and only from visible projects", async () => {
    await asTenant();
    const options = await db.query("select practices, label_options from public.get_project_filter_options($1, null, 'personal')", [actor]);
    expect(options.rows).toEqual([{
      practices: ["Commercial", "Employment"],
      label_options: { jurisdiction: ["UK"], work_type: ["Drafting", "Review"] },
    }]);
    const narrowed = await db.query("select label_options from public.get_project_filter_options($1, null, 'personal', $2)", [actor, filters]);
    expect(narrowed.rows).toEqual([{ label_options: { jurisdiction: ["UK"], work_type: ["Review"] } }]);
  });

  it("keeps the first spelling and applies the label replacement with the metadata update", async () => {
    await asTenant();
    const replace = "select * from public.set_project_labels($1, $2, null, $3, $4)";
    const updated = await db.query(replace, [labeled, actor, JSON.stringify([
      { dimension: "work_type", value: "Review" }, { dimension: "work_type", value: "REVIEW" },
    ]), JSON.stringify({ name: "Updated project" })]);
    expect(updated.rows).toEqual([{
      project_data: expect.objectContaining({ id: labeled, name: "Updated project" }),
      labels: [{ dimension: "work_type", value: "Review" }],
    }]);
    await expectRejectedQuery(replace, [labeled, actor, JSON.stringify([
      { dimension: "invalid dimension", value: "Review" },
    ]), JSON.stringify({ name: "Should not persist" })], "23514");
    const project = await db.query(`select p.name, l.value from public.projects p
      join public.project_labels l on l.project_id = p.id where p.id = $1`, [labeled]);
    expect(project.rows).toEqual([{ name: "Updated project", value: "Review" }]);
    await db.query("delete from public.projects where id = $1", [labeled]);
    expect((await db.query("select value from public.project_labels where project_id = $1", [labeled])).rows).toEqual([]);
  });

  it("fences direct writes and prevents unauthorized replacements", async () => {
    const add = `insert into public.project_labels (tenant_id, project_id, dimension, value)
      values ('labels-a', $1, 'jurisdiction', $2)`;
    await expectRejectedQuery(add, [nonmatch, "UK"], "23505");
    await expectRejectedQuery(add, [otherTenant, "Wrong tenant"], "23503");
    await asTenant();
    expect((await db.query("select value from public.project_labels where project_id = $1", [otherTenant])).rows).toEqual([]);
    const replace = "select * from public.set_project_labels($1, $2, null, '[]')";
    expect((await db.query(replace, [otherTenant, actor])).rows).toEqual([]);
    expect((await db.query(replace, [inaccessible, actor])).rows).toEqual([]);

    await db.query("set local role service_role");
    await db.query("update public.tenants set status = 'offboarding' where tenant_id = 'labels-a'");
    await expectRejectedQuery(add, [nonmatch, "Blocked"], "42501");
  });
});
