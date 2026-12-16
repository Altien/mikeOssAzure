import { getKeyVaultConfig, setConfig } from "../config";
import { isSecretNotFound } from "../secretNotFound";

// A single vault version commits consent and all destinations together.
// An explicit Off must also suppress any older per-project configuration.
const secret = "sentry-settings";
export const sentryProjects = ["backend", "frontend", "word"] as const;
type Project = typeof sentryProjects[number];
type Settings = Record<Project, string> & { enabled: boolean };
const off: Settings = { enabled: false, backend: "", frontend: "", word: "" };
const legacy = {
    backend: ["sentry-dsn", "SENTRY_DSN"],
    frontend: ["sentry-frontend-dsn", "SENTRY_FRONTEND_DSN"],
    word: ["sentry-word-dsn", "SENTRY_WORD_DSN"],
} as const;

// The web tunnel makes server-side requests. Never let a form point it at
// arbitrary hosts, include private credentials, or add a path or query.
const cloudDsn = /^https:\/\/[a-f0-9]{32}@o\d+\.ingest(?:\.[a-z]{2})?\.sentry\.io\/\d+$/;

function parseSettings(input: Record<string, unknown>): Settings | null {
    if (input.enabled === false) return off;
    if (input.enabled !== true) return null;
    const result = { ...off, enabled: true };
    for (const project of sentryProjects) {
        const value = input[project];
        if (typeof value !== "string") return null;
        const dsn = value.trim();
        if (dsn && !cloudDsn.test(dsn)) return null;
        result[project] = dsn;
    }
    return sentryProjects.some(project => result[project]) ? result : null;
}

export async function saveSentrySettings(body: Record<string, unknown>): Promise<boolean> {
    if (body.enabled !== "On" && body.enabled !== "Off") return false;
    const settings = parseSettings({
        enabled: body.enabled === "On",
        backend: body.backend ?? "", frontend: body.frontend ?? "", word: body.word ?? "",
    });
    if (!settings) return false;
    await setConfig(secret, JSON.stringify(settings));
    return true;
}

async function optionalSecret(name: string): Promise<string | undefined> {
    try {
        return await getKeyVaultConfig(name);
    } catch (error) {
        if (isSecretNotFound(error) || !process.env.KEY_VAULT_NAME) return undefined;
        throw error;
    }
}

export function sentryDisabled(): boolean {
    return process.env.SENTRY_DISABLED?.trim().toLowerCase() === "true";
}

export async function readSentrySettings(projects: readonly Project[] = sentryProjects): Promise<Settings> {
    const raw = await optionalSecret(secret);
    if (raw !== undefined) {
        const settings = parseSettings(JSON.parse(raw));
        if (!settings) throw new Error("Invalid Sentry configuration");
        return settings;
    }
    // Backwards compatibility for installations administered outside /install.
    const settings = { ...off };
    await Promise.all(projects.map(async project => {
        const [name, env] = legacy[project];
        const value = await optionalSecret(name);
        settings[project] = (value || process.env[env] || "").trim();
    }));
    settings.enabled = projects.some(project => settings[project]);
    return settings;
}

export async function runtimeSentrySettings(projects: readonly Project[]): Promise<Settings> {
    if (sentryDisabled()) return off;
    // On a vault failure an explicit opt-out may be unreadable. Never fall
    // through to a stale environment DSN or block application startup.
    return readSentrySettings(projects).catch(() => off);
}
