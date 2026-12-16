import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { ConversionJobData } from "../../../../../lib/queue/conversionQueue";

// Generated Office documents are available directly from their source bytes.
const uploadFile =
  vi.fn<(key: string, content: ArrayBuffer, contentType: string) => Promise<void>>(
    async () => {},
  );
vi.mock("../../../../../lib/storage", () => ({
  uploadFile: (key: string, content: ArrayBuffer, contentType: string) =>
    uploadFile(key, content, contentType),
  downloadFile: vi.fn(async () => null),
  generatedDocKey: (userId: string, docId: string, filename: string) =>
    `generated/${userId}/${docId}/${filename}`,
}));

const docxToPdf = vi.fn<(buffer: Buffer) => Promise<Buffer>>(async () =>
  Buffer.from("pdf-bytes"),
);
vi.mock("../../../../../lib/convert", () => ({
  docxToPdf: (buffer: Buffer) => docxToPdf(buffer),
  convertedPdfKey: (userId: string, docId: string) =>
    `converted-pdfs/${userId}/${docId}.pdf`,
}));

const enqueueConversion = vi.fn<(data: ConversionJobData) => Promise<unknown>>(
  async () => ({}),
);
vi.mock("../../../../../lib/queue/conversionQueue", () => ({
  enqueueConversion: (data: ConversionJobData) => enqueueConversion(data),
}));

vi.mock("../../../../../lib/downloadTokens", () => ({
  buildDownloadUrl: (key: string) => `https://dl.test/${key}`,
}));

vi.mock("../../../../../lib/supabase", () => ({
  createServerSupabase: vi.fn(),
}));

import { generateDocx, generateExcel, generatePpt } from "../documentOps";

type Insert = { table: string; payload: Record<string, unknown> };

// Chainable Supabase double: records inserts, returns fixed ids.
function makeDb() {
  const inserts: Insert[] = [];
  function from(table: string) {
    const b: Record<string, unknown> = {
      insert(payload: Record<string, unknown>) {
        inserts.push({ table, payload });
        return b;
      },
      update() {
        return b;
      },
      select() {
        return b;
      },
      eq() {
        return b;
      },
      single() {
        return Promise.resolve({
          data: { id: table === "documents" ? "doc-db-1" : "ver-db-1" },
          error: null,
        });
      },
      then(onF: (v: unknown) => unknown) {
        return Promise.resolve({ data: null, error: null }).then(onF);
      },
    };
    return b;
  }
  return { inserts, from, rpc: vi.fn(async (name: string, args: { p_document_id: string; p_version: Record<string, unknown>; p_activate: boolean }) => {
    expect(name).toBe("create_document_version");
    expect(args.p_activate).toBe(true);
    inserts.push({ table: "document_versions", payload: { ...args.p_version, document_id: args.p_document_id } });
    return { data: { ...args.p_version, id: "ver-db-1" }, error: null };
  }) };
}

const formats = [
  ["docx", generateDocx, []],
  ["xlsx", generateExcel, []],
  ["pptx", generatePpt, [{ title: "One", bullets: ["a"] }]],
] as const;

beforeEach(() => {
  uploadFile.mockClear();
  docxToPdf.mockClear();
  enqueueConversion.mockClear();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each(formats)("generated %s", (extension, generate, content) => {
  it.each(["false", "true"])("stores only the source when async conversion is %s", async (asyncConversion) => {
    vi.stubEnv("ASYNC_DOCUMENT_CONVERSION", asyncConversion);
    const db = makeDb();

    const out = await generate("Draft", [...content], "user-1", db as never);

    expect(out).toMatchObject({ document_id: "doc-db-1", version_id: "ver-db-1" });
    expect(docxToPdf).not.toHaveBeenCalled();
    expect(enqueueConversion).not.toHaveBeenCalled();
    expect(uploadFile).toHaveBeenCalledOnce();
    expect(db.inserts).toContainEqual({
      table: "documents",
      payload: expect.objectContaining({ status: "ready" }),
    });
    expect(db.inserts).toContainEqual({
      table: "document_versions",
      payload: expect.objectContaining({
        file_type: extension,
        storage_path: uploadFile.mock.calls[0][0],
        pdf_storage_path: null,
      }),
    });
  });
});
