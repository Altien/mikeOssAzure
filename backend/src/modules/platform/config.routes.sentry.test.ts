import express from "express";
import request from "supertest";
import { afterEach, expect, it, vi } from "vitest";

const vault = vi.hoisted(() => vi.fn());
vi.mock("../../lib/config", () => ({
  getConfig: async () => "",
  getKeyVaultConfig: vault,
}));
import { configRouter } from "./config.routes";

afterEach(() => {
  vault.mockReset();
  vi.unstubAllEnvs();
  delete process.env.SENTRY_FRONTEND_DSN;
  delete process.env.SENTRY_WORD_DSN;
});

it("serves only deployment-configured public Sentry DSNs, vault first", async () => {
  const app = express().use("/config", configRouter);
  vault.mockImplementation(async (name: string) =>
    name === "sentry-frontend-dsn" ? "https://frontend@example.invalid/1" :
      name === "sentry-word-dsn" ? "https://word@example.invalid/2" : undefined,
  );
  process.env.SENTRY_FRONTEND_DSN = "https://stale@example.invalid/3";
  const configured = await request(app).get("/config").expect(200);
  expect(configured.body.sentryDsn).toBe("https://frontend@example.invalid/1");
  expect(configured.body.wordSentryDsn).toBe("https://word@example.invalid/2");

  vault.mockRejectedValue(new Error("No vault configured"));
  delete process.env.SENTRY_FRONTEND_DSN;
  delete process.env.SENTRY_WORD_DSN;
  const disabled = await request(app).get("/config").expect(200);
  expect(disabled.body.sentryDsn).toBe("");
  expect(disabled.body.wordSentryDsn).toBe("");
});

it("publishes only the two client destinations and honors the deployment kill switch", async () => {
  const app = express().use("/config", configRouter);
  const dsn = (id: number) => `https://${"a".repeat(32)}@o1.ingest.us.sentry.io/${id}`;
  vault.mockResolvedValue(JSON.stringify({ enabled: true, backend: dsn(1), frontend: dsn(2), word: dsn(3) }));
  vi.stubEnv("SENTRY_DISABLED", "false");
  const configured = await request(app).get("/config").expect(200);
  expect(configured.body).toMatchObject({ sentryDsn: dsn(2), wordSentryDsn: dsn(3) });
  expect(configured.text).not.toContain(dsn(1));
  vi.stubEnv("SENTRY_DISABLED", "true");
  const disabled = await request(app).get("/config").expect(200);
  expect(disabled.body).toMatchObject({ sentryDsn: "", wordSentryDsn: "" });
});

it("serves the image's release identity for the browser SDK", async () => {
  const app = express().use("/config", configRouter);
  vault.mockRejectedValue(new Error("No vault configured"));
  vi.stubEnv("MIKE_VERSION", "2.1.0");
  vi.stubEnv("GIT_SHA", "0123456789abcdef0123");
  vi.stubEnv("SENTRY_RELEASE", "");
  try {
    const res = await request(app).get("/config").expect(200);
    expect(res.body.sentryRelease).toBe("mike@2.1.0+0123456789ab");
  } finally {
    vi.unstubAllEnvs();
  }
});
