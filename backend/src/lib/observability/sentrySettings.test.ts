import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { runtimeSentrySettings, sentryProjects } from "./sentrySettings";

const vault = vi.hoisted(() => vi.fn());
vi.mock("../config", () => ({ getKeyVaultConfig: vault }));

const empty = { enabled: false, backend: "", frontend: "", word: "" };
const dsn = `https://${"b".repeat(32)}@o123.ingest.eu.sentry.io/1234`;
beforeEach(() => {
    vault.mockReset();
    vi.stubEnv("KEY_VAULT_NAME", "test-vault");
    vi.stubEnv("SENTRY_DISABLED", "");
    vi.stubEnv("SENTRY_DSN", "old-backend");
    vi.stubEnv("SENTRY_FRONTEND_DSN", "old-web");
    vi.stubEnv("SENTRY_WORD_DSN", "old-word");
});
afterEach(() => { vi.unstubAllEnvs(); });

it("uses the legacy settings only when the new secret is absent", async () => {
    vault.mockImplementation(async (name: string) => {
        if (name === "sentry-dsn") return dsn;
        throw { code: "SecretNotFound" };
    });
    expect(await runtimeSentrySettings(sentryProjects)).toEqual({
        enabled: true, backend: dsn, frontend: "old-web", word: "old-word",
    });
});

it("disables every destination on an unreadable, corrupt or disabled configuration", async () => {
    vault.mockRejectedValueOnce({ statusCode: 403 })
        .mockResolvedValueOnce("{")
        .mockResolvedValueOnce(JSON.stringify({ enabled: true, backend: "invalid", frontend: dsn, word: "" }))
        .mockResolvedValueOnce(JSON.stringify({ enabled: false, backend: dsn, frontend: dsn, word: dsn }));
    for (let i = 0; i < 4; i++) expect(await runtimeSentrySettings(sentryProjects)).toEqual(empty);
    expect(vault).toHaveBeenCalledTimes(4);
});

it("resolves the saved backend target for API and worker, respecting a deployment override", async () => {
    const settings = { ...empty, enabled: true, backend: dsn };
    vault.mockResolvedValue(JSON.stringify(settings));
    expect(await runtimeSentrySettings(["backend"])).toEqual(settings);
    vi.stubEnv("SENTRY_DISABLED", " TRUE ");
    expect(await runtimeSentrySettings(["backend"])).toEqual(empty);
});
