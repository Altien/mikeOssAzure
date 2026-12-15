import { Transform } from "node:stream";
import { AppError } from "./appError";

const CONVERSION_CODES = {
  "conversion.unavailable": "conversion_unavailable",
  "conversion.timeout": "conversion_timeout",
  "conversion.failed": "conversion_failed",
  "conversion.no_output": "conversion_failed",
} as const;
type ConversionKind = keyof typeof CONVERSION_CODES;

export type ConversionLimits = {
  signal?: AbortSignal;
  /** Whole conversion budget. The local default is UPLOAD_CONVERT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** LibreOffice memory, enforced by prlimit on Linux. */
  memoryMb?: number;
  /** Upper bound for output and for any file LibreOffice creates. */
  maxOutputBytes?: number;
};

export class ConversionError extends AppError {
  readonly code: (typeof CONVERSION_CODES)[ConversionKind];

  constructor(kind: ConversionKind, message: string, options?: { cause?: unknown }) {
    super(kind, message, options);
    this.code = CONVERSION_CODES[kind];
  }
}

export const CONVERSION_PATH = "/convert";
export const CONVERSION_DOCUMENT_BYTES = 150 * 1024 * 1024;
export const CONVERSION_TIMEOUT_MS = 600_000;
export const CONVERSION_MAX_MEMORY_MB = 1024;
export const CONVERSION_TIMEOUT_HEADER = "x-mike-conversion-timeout-ms";
export const CONVERSION_MEMORY_HEADER = "x-mike-conversion-memory-mb";

export function converterToken(): string {
  const token = process.env.MIKE_CONVERTER_TOKEN?.trim();
  if (!token || !/^[A-Za-z0-9_-]{32,256}$/.test(token)) {
    throw new ConversionError("conversion.unavailable", "MIKE_CONVERTER_TOKEN must be a dedicated random token encoded as base64url or hex");
  }
  return token;
}

export function conversionByteLimit(): Transform {
  let bytes = 0;
  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > CONVERSION_DOCUMENT_BYTES) {
        callback(new ConversionError("conversion.failed", "Document exceeds the conversion size limit"));
      } else {
        callback(null, chunk);
      }
    },
  });
}
