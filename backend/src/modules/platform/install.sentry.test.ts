import express, { type RequestHandler } from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { InstallSessionSource } from "../../lib/install/installAuth";

const { getKeyVaultConfig, setConfig } = vi.hoisted(() => ({
    getKeyVaultConfig: vi.fn(),
    setConfig: vi.fn(),
}));

vi.mock("../../lib/config", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../lib/config")>()),
    getConfig: async () => "",
    getKeyVaultConfig,
    setConfig,
}));

let source: InstallSessionSource;
let storedSettings: string | undefined;

vi.mock("../../lib/install/installAuth", async (importOriginal) => {
    const loadInstallSession: RequestHandler = (_req, res, next) => {
        res.locals.installSession = {
            id: "test-install-session",
            source,
            issuedAt: Date.now(),
            expiresAt: Date.now() + 60_000,
        };
        next();
    };

    return { ...(await importOriginal<typeof import("../../lib/install/installAuth")>()), loadInstallSession };
});

import { installRouter } from "./install.routes";

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use("/install", installRouter);

const itemPath = "/install/items/sentry";
const backendKey = "0123456789abcdef0123456789abcdef";
const frontendKey = "123456789abcdef0123456789abcdef0";
const wordKey = "23456789abcdef0123456789abcdef01";
const backendDsn = `https://${backendKey}@o123.ingest.us.sentry.io/456`;
const frontendDsn = `https://${frontendKey}@o124.ingest.eu.sentry.io/457`;
const wordDsn = `https://${wordKey}@o125.ingest.sentry.io/458`;

function save(form: Record<string, string> | string) {
    return request(app).post(itemPath).type("form").send(form);
}

function expectSavedSettings(expected: { enabled: boolean; backend: string; frontend: string; word: string }) {
    expect(setConfig).toHaveBeenCalledTimes(1);
    const [name, value] = setConfig.mock.calls[0];
    expect(name).toBe("sentry-settings");
    expect(JSON.parse(value)).toEqual(expected);
}

describe("/install Sentry settings", () => {
    beforeEach(() => {
        source = "entra";
        for (const name of ["SENTRY_DISABLED", "SENTRY_DSN", "SENTRY_FRONTEND_DSN", "SENTRY_WORD_DSN"]) {
            vi.stubEnv(name, "");
        }
        storedSettings = undefined;
        getKeyVaultConfig.mockReset().mockImplementation(async (name: string) => {
            if (name === "sentry-settings" && storedSettings !== undefined) return storedSettings;
            throw { statusCode: 404 };
        });
        setConfig.mockReset().mockResolvedValue("settings-id");
    });
    afterEach(() => { vi.unstubAllEnvs(); });

    it("links the optional item from the checklist and shows restart guidance on save", async () => {
        const page = await request(app).get("/install?saved=sentry").expect(200);
        expect(page.text).toContain('href="/install/items/sentry"');
        expect(page.text).toContain("Error reporting (Sentry)");
        expect(page.text).toContain("Off. No Sentry projects configured.");
        expect(page.text).toContain("Restart the backend and standalone worker");
    });

    it("rejects cross-origin form submissions", async () => {
        await request(app).post(itemPath).set("Sec-Fetch-Site", "same-site")
            .type("form").send({ enabled: "On", backend: backendDsn }).expect(403);
        expect(setConfig).not.toHaveBeenCalled();
    });

    it("requires an Entra session for both viewing and saving", async () => {
        source = "bootstrap";
        const form = await request(app).get(itemPath);
        const saved = await save({ enabled: "On", backend: backendDsn });

        expect(form.status).toBe(403);
        expect(saved.status).toBe(403);
        expect(getKeyVaultConfig).not.toHaveBeenCalled();
        expect(setConfig).not.toHaveBeenCalled();
    });

    it("defaults to Off with password fields when Key Vault has no settings", async () => {
        const form = await request(app).get(itemPath);

        expect(form.status).toBe(200);
        expect(getKeyVaultConfig).toHaveBeenCalledWith("sentry-settings");
        expect(form.text).toContain("Enable Sentry");
        expect(form.text).toContain("outside your Azure environment");
        expect(form.text).toMatch(/<select\b[^>]*\bname="enabled"/);
        expect(form.text).toMatch(/<option\b(?=[^>]*\bvalue="Off")(?=[^>]*\bselected\b)[^>]*>/);
        expect(form.text).toMatch(/<option\b[^>]*\bvalue="On"/);
        for (const name of ["backend", "frontend", "word"]) {
            const input = new RegExp(`<input\\b(?=[^>]*\\bname="${name}")(?=[^>]*\\btype="password")[^>]*>`);
            expect(form.text).toMatch(input);
        }
    });

    it("shows saved enablement without echoing any of the stored DSN keys", async () => {
        storedSettings = JSON.stringify({
            enabled: true,
            backend: backendDsn,
            frontend: frontendDsn,
            word: wordDsn,
        });

        const form = await request(app).get(itemPath);

        expect(form.status).toBe(200);
        expect(form.text).toMatch(/<option\b(?=[^>]*\bvalue="On")(?=[^>]*\bselected\b)[^>]*>/);
        for (const key of [backendKey, frontendKey, wordKey]) {
            expect(form.text).not.toContain(key);
        }
    });

    it("saves the three supported Sentry Cloud host formats with one write", async () => {
        const saved = await save({
            enabled: "On",
            backend: backendDsn,
            frontend: frontendDsn,
            word: wordDsn,
        });

        expect(saved.status).toBe(303);
        expectSavedSettings({
            enabled: true,
            backend: backendDsn,
            frontend: frontendDsn,
            word: wordDsn,
        });
    });

    it("replaces previously stored DSNs when targets are left blank", async () => {
        storedSettings = JSON.stringify({
            enabled: true,
            backend: backendDsn,
            frontend: frontendDsn,
            word: wordDsn,
        });
        const saved = await save({ enabled: "On", backend: "", frontend: frontendDsn, word: "" });

        expect(saved.status).toBe(303);
        expectSavedSettings({
            enabled: true,
            backend: "",
            frontend: frontendDsn,
            word: "",
        });
    });

    it("clears every DSN when switching Off even if submitted fields contain stale values", async () => {
        storedSettings = JSON.stringify({
            enabled: true,
            backend: backendDsn,
            frontend: frontendDsn,
            word: wordDsn,
        });
        const saved = await save({
            enabled: "Off",
            backend: "stale-malformed-value",
            frontend: frontendDsn,
            word: wordDsn,
        });

        expect(saved.status).toBe(303);
        expectSavedSettings({
            enabled: false,
            backend: "",
            frontend: "",
            word: "",
        });
    });

    it.each<Record<string, string>>([
        { backend: backendDsn },
        { enabled: "", backend: backendDsn },
        { enabled: "yes", backend: backendDsn },
        { enabled: "On", backend: "", frontend: "", word: "" },
    ])("rejects missing or invalid enablement or DSNs %#", async (form) => {
        const response = await save(form);

        expect(response.status).toBe(400);
        expect(setConfig).not.toHaveBeenCalled();
    });

    it.each([
        ["uses a private host", `https://${backendKey}@127.0.0.1/456`],
        ["uses a lookalike host", `https://${backendKey}@o123.ingest.us.sentry.io.example.test/456`],
        ["uses HTTP", `http://${backendKey}@o123.ingest.us.sentry.io/456`],
        ["contains a password", `https://${backendKey}:dummy@o123.ingest.us.sentry.io/456`],
        ["contains a query string", `${backendDsn}?dummy=1`],
        ["contains a fragment", `${backendDsn}#dummy`],
        ["contains a malformed project ID", `https://${backendKey}@o123.ingest.us.sentry.io/project`],
        ["contains a malformed key", "https://malformed-test-key@o123.ingest.us.sentry.io/456"],
    ])("rejects a DSN that %s even when another target is valid", async (_problem, backend) => {
        const response = await save({ enabled: "On", backend, frontend: frontendDsn });

        expect(response.status).toBe(400);
        expect(response.text).not.toContain(backend);
        expect(response.text).not.toContain(backendKey);
        expect(response.text).not.toContain(frontendKey);
        expect(setConfig).not.toHaveBeenCalled();
    });

    it.each([
        "enabled=On&enabled=Off",
        "enabled=On&backend=first-value&backend=second-value",
    ])("rejects duplicate fields %#", async (body) => {
        const response = await save(`${body}&frontend=${encodeURIComponent(frontendDsn)}`);

        expect(response.status).toBe(400);
        expect(setConfig).not.toHaveBeenCalled();
    });

    it("keeps submitted DSNs, stored DSNs and provider error details out of the save error", async () => {
        storedSettings = JSON.stringify({
            enabled: true,
            backend: "",
            frontend: frontendDsn,
            word: "",
        });
        setConfig.mockRejectedValue(new Error(`test provider failure: ${backendDsn}`));

        const response = await save({ enabled: "On", backend: backendDsn });

        expect(response.status).toBe(500);
        expect(response.text).not.toContain("test provider failure");
        expect(response.text).not.toContain(backendKey);
        expect(response.text).not.toContain(frontendKey);
        expect(setConfig).toHaveBeenCalledTimes(1);
    });
});
