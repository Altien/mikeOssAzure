import { timingSafeEqual } from "node:crypto";
import { constants as fsConstants, createWriteStream, promises as fs } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { localOfficeFileToPdf, sofficeJail } from "../lib/convert";
import {
  CONVERSION_DOCUMENT_BYTES, CONVERSION_MAX_MEMORY_MB, CONVERSION_MEMORY_HEADER,
  CONVERSION_PATH, CONVERSION_TIMEOUT_HEADER, CONVERSION_TIMEOUT_MS,
  conversionByteLimit, converterToken,
} from "../lib/conversionTransport";

const MAX_ACTIVE_CONVERSIONS = 2;

function positiveInteger(value: string | string[] | undefined): number | null {
  if (typeof value !== "string" || !/^\d{1,10}$/.test(value)) return null;
  const integer = Number(value);
  return integer > 0 ? integer : null;
}

function finish(response: ServerResponse, status: number): void {
  response.writeHead(status, { "cache-control": "no-store", connection: "close" }).end();
}

export function createConversionServer(token: string, convert = localOfficeFileToPdf) {
  const expected = Buffer.from(`Bearer ${token}`);
  let active = 0;

  async function perform(request: IncomingMessage, response: ServerResponse, timeoutMs: number, memoryMb: number) {
    const disconnect = new AbortController();
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([disconnect.signal, deadline]);
    const onClose = () => {
      if (!response.writableFinished) disconnect.abort();
    };
    response.once("close", onClose);
    let scratch: string | undefined;
    try {
      scratch = await fs.mkdtemp(path.join(tmpdir(), "mike-converter-"));
      const input = path.join(scratch, "source");
      await pipeline(request, conversionByteLimit(), createWriteStream(input, { flags: "wx", mode: 0o600 }), { signal });
      const pdf = await convert(input, scratch, { timeoutMs, memoryMb, signal, maxOutputBytes: CONVERSION_DOCUMENT_BYTES });
      // Open the parent-owned copy, after the jailed converter output passed
      // the file-descriptor checks in convert.ts.
      const output = await fs.open(pdf, "r");
      try {
        const { size } = await output.stat();
        const header = Buffer.alloc(5);
        await output.read(header, 0, header.length, 0);
        if (!header.equals(Buffer.from("%PDF-")) || size > CONVERSION_DOCUMENT_BYTES) {
          finish(response, 422);
          return;
        }
        signal.throwIfAborted();
        response.writeHead(200, {
          "content-type": "application/pdf", "content-length": size,
          "cache-control": "no-store", connection: "close",
        });
        await pipeline(output.createReadStream({ autoClose: false, start: 0 }), response, { signal });
      } finally {
        await output.close();
      }
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) {
        response.destroy();
        return;
      }
      const kind = (error as { kind?: unknown } | null)?.kind;
      if (deadline.aborted || kind === "conversion.timeout") finish(response, 504);
      else if (kind === "conversion.failed" || kind === "conversion.no_output") finish(response, 422);
      else finish(response, 503);
    } finally {
      response.removeListener("close", onClose);
      try {
        if (scratch) await fs.rm(scratch, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } finally {
        active--;
      }
    }
  }

  return createServer({ requestTimeout: CONVERSION_TIMEOUT_MS, headersTimeout: 10_000, keepAliveTimeout: 2_000, maxHeaderSize: 4096 }, (request, response) => {
    if (request.method === "GET" && request.url === "/health") {
      finish(response, 200);
      return;
    }
    if (request.method !== "POST" || request.url !== CONVERSION_PATH) {
      finish(response, 404);
      return;
    }
    const sent = Buffer.from(request.headers.authorization ?? "");
    if (sent.length !== expected.length || !timingSafeEqual(sent, expected)) {
      finish(response, 401);
      return;
    }
    if (request.headers["content-type"] !== "application/octet-stream") {
      finish(response, 415);
      return;
    }
    const size = positiveInteger(request.headers["content-length"]);
    if (size === null || size > CONVERSION_DOCUMENT_BYTES) {
      finish(response, size === null ? 400 : 413);
      return;
    }
    const requestedTimeout = positiveInteger(request.headers[CONVERSION_TIMEOUT_HEADER]);
    const requestedMemory = positiveInteger(request.headers[CONVERSION_MEMORY_HEADER]);
    if ((request.headers[CONVERSION_TIMEOUT_HEADER] !== undefined && requestedTimeout === null) ||
        (request.headers[CONVERSION_MEMORY_HEADER] !== undefined && requestedMemory === null)) {
      finish(response, 400);
      return;
    }
    if (active >= MAX_ACTIVE_CONVERSIONS) {
      finish(response, 503);
      return;
    }
    active++;
    const timeoutMs = Math.min(requestedTimeout ?? 120_000, CONVERSION_TIMEOUT_MS);
    const memoryMb = Math.min(requestedMemory ?? CONVERSION_MAX_MEMORY_MB, CONVERSION_MAX_MEMORY_MB);
    void perform(request, response, timeoutMs, memoryMb).catch(() => {
      if (!response.destroyed) response.destroy();
    });
  });
}

async function main(): Promise<void> {
  const token = converterToken();
  const port = process.env.PORT === undefined ? 8090 : positiveInteger(process.env.PORT);
  if (port === null || port > 65535) throw new Error("PORT must be a valid TCP port");
  if (process.env.MIKE_CONVERTER_URL !== undefined || process.env.MIKE_REQUIRE_CONVERSION_JAIL !== "1" || !await sofficeJail()) {
    throw new Error("The conversion service requires its local jail and network-denial launcher");
  }
  await fs.access("/usr/local/bin/mike-no-network", fsConstants.X_OK);
  const server = createConversionServer(token);
  server.on("error", () => {
    console.error("Conversion service could not bind its HTTP listener");
    process.exitCode = 1;
  });
  server.listen(port, "0.0.0.0");
}

if (require.main === module) {
  void main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : "Conversion service startup failed");
    process.exitCode = 1;
  });
}
