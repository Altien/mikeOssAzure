import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrationCommand } from "../../scripts/migrationLedger";

const adminUrl = process.env.MIKE_TENANT_RLS_TEST_ADMIN_URL;

describe.skipIf(!adminUrl)("demo catalogue on a disposable PostgreSQL server", () => {
    const database = `mike_catalogue_test_${randomUUID().replaceAll("-", "")}`;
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
        db = new Client({ connectionString: url.toString() });
        await db.connect();
        await expect(runMigrationCommand(db, { kind: "up" }, path.resolve(__dirname, "../../../migrations"), {
            info: () => {}, warn: () => {}, error: console.error,
        })).resolves.toBe(0);
    }, 600_000);

    afterAll(async () => {
        await db?.end().catch(() => {});
        await admin?.query(`drop database if exists ${database} with (force)`).catch(() => {});
        await admin?.end();
    });

    it("enforces tenant and claim fences and publishes source text or normal extraction", async () => {
        await db.query(await readFile(path.resolve(__dirname, "../sql/demo-catalogue.sql"), "utf8"));
    });

    it("searches local text and resolves only authorized linked versions at the project pin", async () => {
        await db.query(await readFile(path.resolve(__dirname, "../sql/demo-catalogue-search.sql"), "utf8"));
    });
});
