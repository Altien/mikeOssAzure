import express from "express";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { Document, Packer, Paragraph } from "docx";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createFileReadStream: vi.fn(),
  downloadFile: vi.fn(),
  ensureDocAccess: vi.fn(),
  headFile: vi.fn(),
  loadActiveVersion: vi.fn(),
  openCatalogueIsland: vi.fn(),
  convert: vi.fn(),
}));

const database = {
  rpc: vi.fn(),
  from: vi.fn(() => {
    const query: Record<string, unknown> = {};
    for (const method of ["select", "eq"]) {
      query[method] = vi.fn(() => query);
    }
    query.single = vi.fn(async () => ({
      data: {
        id: "document-1",
        user_id: "user-1",
        project_id: null,
        org_id: null,
        workflow_id: null,
      },
      error: null,
    }));
    return query;
  }),
};

vi.mock("../../lib/demoCatalogue/config", () => ({ openCatalogueIsland: mocks.openCatalogueIsland }));
vi.mock("../../lib/convert", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/convert")>()),
  docxToPdf: mocks.convert,
}));

vi.mock("../../middleware/auth", () => ({
  requireAuth: (
    _req: unknown,
    res: { locals: Record<string, unknown> },
    next: () => void,
  ) => {
    res.locals.userId = "user-1";
    res.locals.userEmail = "user@example.com";
    next();
  },
}));

vi.mock("../../lib/supabase", () => ({
  createServerSupabase: vi.fn(() => database),
}));

vi.mock("../../lib/access", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/access")>()),
  ensureDocAccess: mocks.ensureDocAccess,
}));

vi.mock("../../lib/documentVersions", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/documentVersions")>()),
  loadActiveVersion: mocks.loadActiveVersion,
}));

vi.mock("../../lib/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../lib/storage")>()),
  createFileReadStream: mocks.createFileReadStream,
  downloadFile: mocks.downloadFile,
  headFile: mocks.headFile,
}));

import { documentsRouter } from "../../modules/documents/documents.routes";
import { createCatalogueIslandClient } from "../../lib/demoCatalogue/island";

const app = express();
// Sentry's http integration puts 4 'close' listeners on every production
// response before the route runs (measured with the SDK loaded first, as
// src/instrument.ts does); vitest loads http before any SDK could patch it.
app.use((_req, res, next) => {
  for (let i = 0; i < 4; i++) res.on("close", () => {});
  next();
});
app.use("/single-documents", documentsRouter);

describe("GET /single-documents/:documentId/file", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.ensureDocAccess.mockResolvedValue({ ok: true, isCreator: true });
    mocks.loadActiveVersion.mockResolvedValue({
      id: "version-2",
      storage_path: "documents/user-1/document-1/source.xlsx",
      pdf_storage_path: "converted-pdfs/user-1/document-1/version-2.pdf",
      version_number: 2,
      filename: "financials.xlsx",
      source: "user_upload",
      file_type: "xlsx",
      size_bytes: 3,
      page_count: null,
    });
    mocks.headFile.mockResolvedValue({
      size: 3,
      etag: '"etag"',
      contentType:
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    mocks.createFileReadStream.mockImplementation(() =>
      Readable.from([Buffer.from([0x50, 0x4b, 0x03])]),
    );
  });

  it("streams the requested version's source bytes with its actual file type", async () => {
    const response = await request(app)
      .get("/single-documents/document-1/file?version_id=version-2")
      .set("Authorization", "Bearer test");

    expect(response.status).toBe(200);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.headers["content-type"]).toBe(
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    expect(response.headers["content-disposition"]).toContain("inline");
    expect(response.headers["content-disposition"]).toContain(
      "financials.xlsx",
    );
    expect(response.headers["content-length"]).toBe("3");
    expect(mocks.loadActiveVersion).toHaveBeenCalledWith(
      "document-1",
      database,
      "version-2",
    );
    expect(mocks.headFile).toHaveBeenCalledWith(
      "documents/user-1/document-1/source.xlsx",
    );
    expect(mocks.createFileReadStream).toHaveBeenCalledWith(
      "documents/user-1/document-1/source.xlsx",
    );
    expect(mocks.downloadFile).not.toHaveBeenCalled();
  });

  it("serves a linked historical version through authenticated file and PDF display routes", async () => {
    const bytes = await Packer.toBuffer(new Document({
      sections: [{ children: [new Paragraph("Linked Word source")] }],
    }));
    const versionId = "00000000-0000-4000-8000-000000000007";
    const demoSource = {
      taskId: "catalogue/contracts", taskVersion: 7, documentId: "contract-a",
      sha256: createHash("sha256").update(bytes).digest("hex"),
      textFormatVersion: null, textSha256: null, textSize: null,
    };
    const filePath = `/single-documents/document-1/file?version_id=${versionId}`;
    const islandFetch = vi.fn(async (url: URL, init: RequestInit) => {
      if (url.hostname === "catalogue.example.test") {
        expect(url.pathname).toBe("/v1/tasks/catalogue%2Fcontracts/versions/7/documents/contract-a/links");
        expect(new Headers(init.headers).get("authorization")).toBe("Bearer fake-installation-key");
        return Response.json({
          fileUrl: `https://fixtures.blob.core.windows.net/docs/sha256/${demoSource.sha256}?sp=r&sr=b&sig=fixture`,
          textUrl: null, textFormatVersion: null, expiresAt: "2099-01-01T00:00:00Z",
        });
      }
      expect(new Headers(init.headers).has("authorization")).toBe(false);
      expect(init.redirect).toBe("error");
      return new Response(new Uint8Array(bytes));
    });
    const island = createCatalogueIslandClient({
      readKey: "fake-installation-key", baseUrl: "https://catalogue.example.test/", request: islandFetch,
    });
    mocks.openCatalogueIsland.mockResolvedValue({ ok: true, data: { island } });
    database.rpc.mockResolvedValue({ data: true });
    mocks.loadActiveVersion.mockResolvedValue({
      id: versionId, storage_path: `demo-catalogue:${versionId}`, pdf_storage_path: null,
      version_number: 1, filename: "Agreement.docx", source: "upload", file_type: "docx",
      size_bytes: bytes.length, demo_source: demoSource,
    });
    mocks.convert.mockResolvedValue(Buffer.from("%PDF-demo"));

    const download = await request(app).get(filePath).responseType("blob");
    expect(download.status).toBe(200);
    expect(download.body).toEqual(bytes);
    expect(download.headers["content-length"]).toBe(String(bytes.length));
    expect(download.headers["content-disposition"]).toContain("Agreement.docx");
    expect(download.headers.location).toBeUndefined();
    const display = await request(app).get(`/single-documents/document-1/display?version_id=${versionId}`).responseType("blob");
    expect(display.status).toBe(200);
    expect(display.headers["content-type"]).toBe("application/pdf");
    expect(display.headers["content-disposition"]).toContain("Agreement.pdf");
    expect(display.body).toEqual(Buffer.from("%PDF-demo"));
    expect(mocks.convert).toHaveBeenCalledExactlyOnceWith(bytes);
    expect(database.rpc).toHaveBeenCalledWith("linked_demo_source_current", { p_version_id: versionId, p_demo_source: demoSource });
    expect(islandFetch).toHaveBeenCalledTimes(4);
    expect(mocks.headFile).not.toHaveBeenCalled();
    expect(mocks.createFileReadStream).not.toHaveBeenCalled();
    expect(mocks.downloadFile).not.toHaveBeenCalled();

    const url = await request(app).get(`/single-documents/document-1/url?version_id=${versionId}`);
    expect(url.body).toMatchObject({ url: `/api${filePath}`, version_id: versionId, authenticated_proxy: true });
    expect(JSON.stringify(url.body)).not.toContain("sig=");
    expect(islandFetch).toHaveBeenCalledTimes(4);

    mocks.ensureDocAccess.mockResolvedValue({ ok: false });
    expect((await request(app).get(filePath)).status).toBe(404);
    expect(islandFetch).toHaveBeenCalledTimes(4);

    mocks.ensureDocAccess.mockResolvedValue({ ok: true, isCreator: true });
    mocks.openCatalogueIsland.mockResolvedValue({ ok: false, kind: "unavailable" });
    const unavailable = await request(app).get(filePath);
    expect(unavailable.status).toBe(503);
    expect(unavailable.body).toEqual({ detail: "The demo catalogue is temporarily unavailable." });
    expect(mocks.headFile).not.toHaveBeenCalled();
    expect(mocks.createFileReadStream).not.toHaveBeenCalled();
    expect(mocks.downloadFile).not.toHaveBeenCalled();
  });

  it("streams without a MaxListenersExceededWarning on the response", async () => {
    const warnings: Error[] = [];
    const onWarning = (warning: Error) => {
      if (warning.name === "MaxListenersExceededWarning") warnings.push(warning);
    };
    process.on("warning", onWarning);
    try {
      const response = await request(app)
        .get("/single-documents/document-1/file")
        .set("Authorization", "Bearer test");
      expect(response.status).toBe(200);
      // Node emits the warning on a later tick.
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      process.off("warning", onWarning);
    }
    expect(warnings).toEqual([]);
  });

  it("does not read storage when the caller cannot access the document", async () => {
    mocks.ensureDocAccess.mockResolvedValue({ ok: false });

    const response = await request(app)
      .get("/single-documents/document-1/file")
      .set("Authorization", "Bearer test");

    expect(response.status).toBe(404);
    expect(response.headers["cache-control"]).toBe("private, no-store");
    expect(response.body).toEqual({ detail: "Document not found" });
    expect(mocks.loadActiveVersion).not.toHaveBeenCalled();
    expect(mocks.headFile).not.toHaveBeenCalled();
    expect(mocks.createFileReadStream).not.toHaveBeenCalled();
    expect(mocks.downloadFile).not.toHaveBeenCalled();
  });

  it("returns 404 without opening a stream when the source object is missing", async () => {
    mocks.headFile.mockResolvedValue(null);

    const response = await request(app)
      .get("/single-documents/document-1/file")
      .set("Authorization", "Bearer test");

    expect(response.status).toBe(404);
    expect(response.body).toEqual({ detail: "Document bytes not available" });
    expect(mocks.createFileReadStream).not.toHaveBeenCalled();
    expect(mocks.downloadFile).not.toHaveBeenCalled();
  });

  it("does not retain the old format-specific route", async () => {
    const response = await request(app)
      .get("/single-documents/document-1/docx")
      .set("Authorization", "Bearer test");

    expect(response.status).toBe(404);
    expect(mocks.loadActiveVersion).not.toHaveBeenCalled();
  });
});
