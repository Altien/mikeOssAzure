import { createReadStream, createWriteStream, promises as fs } from "node:fs";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import {
  CONVERSION_DOCUMENT_BYTES, CONVERSION_MEMORY_HEADER, CONVERSION_PATH,
  CONVERSION_TIMEOUT_HEADER, CONVERSION_TIMEOUT_MS, ConversionError,
  conversionByteLimit, converterToken, type ConversionLimits,
} from "./conversionTransport";
import { uploadConversionTimeoutMs } from "./runtimeConfig";

export function remoteConversionEnabled(): boolean {
  return process.env.MIKE_CONVERTER_URL !== undefined || process.env.MIKE_CONVERTER_TOKEN !== undefined;
}

function converterEndpoint(): URL {
  try {
    const origin = new URL(process.env.MIKE_CONVERTER_URL ?? "");
    if (origin.protocol === "https:" && origin.pathname === "/" && !origin.username && !origin.password && !origin.search && !origin.hash) {
      return new URL(CONVERSION_PATH, origin);
    }
  } catch {
    // Report the configuration error without including the environment value.
  }
  throw new ConversionError("conversion.unavailable", "MIKE_CONVERTER_URL must be an HTTPS origin");
}

async function requestConversion(
  source: Buffer | string,
  destination: () => Writable,
  limits: ConversionLimits = {},
): Promise<void> {
  const endpoint = converterEndpoint();
  const token = converterToken();
  limits.signal?.throwIfAborted();
  const size = typeof source === "string" ? (await fs.stat(source)).size : source.length;
  if (size <= 0 || size > CONVERSION_DOCUMENT_BYTES) {
    throw new ConversionError("conversion.failed", "Document exceeds the conversion size limit or is empty");
  }

  const timeoutMs = Math.min(CONVERSION_TIMEOUT_MS, limits.timeoutMs ?? uploadConversionTimeoutMs());
  const deadline = AbortSignal.timeout(timeoutMs);
  const signal = limits.signal ? AbortSignal.any([deadline, limits.signal]) : deadline;
  const sourceStream = typeof source === "string" ? createReadStream(source, { signal }) : undefined;
  const headers = {
    authorization: `Bearer ${token}`,
    "content-type": "application/octet-stream",
    // Node fetch sets the length for buffers. Supplying it again can produce
    // a duplicate header with the app's Undici dispatcher. Streams need it.
    ...(sourceStream ? { "content-length": String(size) } : {}),
    [CONVERSION_TIMEOUT_HEADER]: String(timeoutMs),
    ...(limits.memoryMb === undefined ? {} : { [CONVERSION_MEMORY_HEADER]: String(limits.memoryMb) }),
  };
  try {
    const request: RequestInit & { duplex?: "half" } = {
      method: "POST", redirect: "error", headers, signal,
      ...(sourceStream
        ? { body: Readable.toWeb(sourceStream) as ReadableStream, duplex: "half" }
        : { body: source as Buffer<ArrayBuffer> }),
    };
    const reply = await fetch(endpoint, request);
    if (!reply.ok) {
      await reply.body?.cancel().catch(() => {});
      if (reply.status === 504) throw new ConversionError("conversion.timeout", "Remote document conversion timed out");
      if ([400, 413, 422].includes(reply.status)) throw new ConversionError("conversion.failed", "The conversion service rejected the document");
      throw new ConversionError("conversion.unavailable", "The conversion service could not process the request");
    }
    const size = Number(reply.headers.get("content-length"));
    if (!reply.body || reply.headers.get("content-type") !== "application/pdf" || size <= 0 || size > CONVERSION_DOCUMENT_BYTES) {
      await reply.body?.cancel().catch(() => {});
      throw new ConversionError("conversion.failed", "The conversion service returned an invalid PDF response");
    }
    const body = reply.body as unknown as NodeReadableStream<Uint8Array>;
    await pipeline(Readable.fromWeb(body), conversionByteLimit(), destination(), { signal });
  } catch (error) {
    limits.signal?.throwIfAborted();
    if (deadline.aborted) throw new ConversionError("conversion.timeout", "Remote document conversion timed out");
    if (error instanceof ConversionError) throw error;
    throw new ConversionError("conversion.unavailable", "The conversion service could not be reached", { cause: error });
  } finally {
    sourceStream?.destroy();
  }
}

export async function remoteBufferToPdf(source: Buffer, limits?: ConversionLimits): Promise<Buffer> {
  const chunks: Buffer[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  await requestConversion(source, () => output, limits);
  return Buffer.concat(chunks);
}

export async function remoteFileToPdf(source: string, output: string, limits?: ConversionLimits): Promise<void> {
  const scratch = await fs.mkdtemp(path.join(path.dirname(output), ".mike-conversion-"));
  const temporary = path.join(scratch, "output.pdf");
  try {
    await requestConversion(source, () => createWriteStream(temporary, { flags: "wx", mode: 0o600 }), limits);
    await fs.rename(temporary, output);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}
