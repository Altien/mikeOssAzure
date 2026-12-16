import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { docxToPdf, officeFileToPdf, type localOfficeFileToPdf } from "../convert";
import { CONVERSION_DOCUMENT_BYTES } from "../conversionTransport";
import { createConversionServer } from "../../scripts/serveConversions";

const token = "test-only-0123456789-ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const pdf = Buffer.from("%PDF-1.7\noutput");
const source = Buffer.from("{\\rtf1 input}");

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("remote document conversion", () => {
  it("uses a single authenticated endpoint for buffer and streaming file conversions", async () => {
    const convert = vi.fn<typeof localOfficeFileToPdf>(async (input, directory) => {
      expect(path.basename(input)).toBe("source");
      expect(await readFile(input)).toEqual(source);
      const output = path.join(directory, "internal.pdf");
      await writeFile(output, pdf);
      return output;
    });
    const server = createConversionServer(token, convert);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("missing TCP address");
    const localOrigin = `http://127.0.0.1:${address.port}`;
    const nativeFetch = fetch;
    const fetchMock = vi.fn<typeof fetch>((input, init) => {
      const url = new URL(String(input));
      expect(url.href).toBe("https://converter.example/convert");
      expect(init?.redirect).toBe("error");
      const headers = new Headers(init?.headers);
      expect(headers.get("authorization")).toBe(`Bearer ${token}`);
      expect([...headers.values()].join(" ")).not.toContain("private-filename");
      return nativeFetch(new URL(url.pathname, localOrigin), init);
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("MIKE_CONVERTER_URL", "https://converter.example");
    vi.stubEnv("MIKE_CONVERTER_TOKEN", token);

    const scratch = await mkdtemp(path.join(tmpdir(), "mike-conversion-test-"));
    try {
      expect((await nativeFetch(`${localOrigin}/health`)).status).toBe(200);
      const rejectsAnonymous = await nativeFetch(`${localOrigin}/convert`, { method: "POST", body: source });
      expect(rejectsAnonymous.status).toBe(401);
      const oversizeStatus = await new Promise<number | undefined>((resolve, reject) => {
        const req = request(`${localOrigin}/convert`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream", "content-length": CONVERSION_DOCUMENT_BYTES + 1 },
        }, (response) => {
          response.resume();
          resolve(response.statusCode);
        });
        req.on("error", reject);
        req.end();
      });
      expect(oversizeStatus).toBe(413);
      expect(convert).not.toHaveBeenCalled();

      await expect(docxToPdf(source, { memoryMb: 512, timeoutMs: 10_000 })).resolves.toEqual(pdf);
      const input = path.join(scratch, "private-filename.doc");
      await writeFile(input, source);
      const output = await officeFileToPdf(input, scratch);
      expect(await readFile(output)).toEqual(pdf);
      expect(convert).toHaveBeenCalledTimes(2);
      expect(convert.mock.calls[0][2]).toMatchObject({ memoryMb: 512, timeoutMs: 10_000 });
      // The server above requires a valid length on the wire for both paths.
      // Only a streamed request needs a manually supplied length.
      expect(new Headers(fetchMock.mock.calls[0][1]?.headers).has("content-length")).toBe(false);
      expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get("content-length")).toBe(String(source.length));
      expect(fetchMock.mock.calls[1][1]).toHaveProperty("duplex", "half");
    } finally {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
      await rm(scratch, { recursive: true, force: true });
    }
  });

  it("fails closed on partial configuration and never follows redirects or falls back locally", async () => {
    const fetchMock = vi.fn<typeof fetch>().mockRejectedValue(new Error("unreachable"));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubEnv("MIKE_CONVERTER_TOKEN", token);
    vi.stubEnv("MIKE_CONVERTER_URL", undefined);
    await expect(docxToPdf(source)).rejects.toMatchObject({ kind: "conversion.unavailable" });
    vi.stubEnv("MIKE_CONVERTER_URL", "http://converter.example");
    await expect(docxToPdf(source)).rejects.toMatchObject({ kind: "conversion.unavailable" });
    expect(fetchMock).not.toHaveBeenCalled();
    vi.stubEnv("MIKE_CONVERTER_URL", "https://converter.example");
    await expect(docxToPdf(source)).rejects.toMatchObject({ kind: "conversion.unavailable" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves the caller's cancellation reason during remote conversion", async () => {
    vi.stubEnv("MIKE_CONVERTER_URL", "https://converter.example");
    vi.stubEnv("MIKE_CONVERTER_TOKEN", token);
    const cancel = new AbortController();
    const reason = new Error("cancelled");
    vi.stubGlobal("fetch", vi.fn<typeof fetch>(async (_input, init) => {
      cancel.abort(reason);
      init?.signal?.throwIfAborted();
      throw new Error("expected cancellation");
    }));
    await expect(docxToPdf(source, { signal: cancel.signal })).rejects.toBe(reason);
  });
});
