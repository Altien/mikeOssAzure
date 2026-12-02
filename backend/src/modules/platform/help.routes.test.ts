import express from "express";
import request from "supertest";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("../../middleware/auth", () => ({
  requireAuth: (_req: unknown, _res: unknown, next: () => void) => next(),
}));
import { helpRouter } from "./help.routes";

afterEach(() => {
  delete process.env.WORD_ADDIN_URL;
});

it("fills the install guide with this installation's add-in manifest address", async () => {
  const app = express().use("/help", helpRouter);
  process.env.WORD_ADDIN_URL = "https://word.example.test/";
  const configured = await request(app).get("/help/articles/word-add-in").expect(200);
  expect(configured.body.markdown).toContain("https://word.example.test/manifest.xml");
  expect(configured.body.markdown).not.toContain("{{");

  delete process.env.WORD_ADDIN_URL;
  const unconfigured = await request(app).get("/help/articles/word-add-in").expect(200);
  expect(unconfigured.body.markdown).toContain("not configured on this installation");
});
