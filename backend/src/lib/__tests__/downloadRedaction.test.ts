import { describe, expect, it } from "vitest";
import { redactDownloadPath, redactDownloadSpan } from "../downloadRedaction";

describe("download credential redaction", () => {
  it("redacts relative and absolute paths including error-log fallback paths", () => {
    expect(redactDownloadPath("GET /api/download/payload.signature?other=1")).toBe("GET /api/download/[redacted]?other=1");
    expect(redactDownloadPath("https://app.test/api/download/payload.signature")).toBe("https://app.test/api/download/[redacted]");
    expect(redactDownloadPath("/api/single-documents/doc/file")).toBe("/api/single-documents/doc/file");
  });

  it("redacts App Insights span names, request URLs, targets and event fields", () => {
    const span = { name: "GET /api/download/payload.signature", attributes: { "http.url": "https://app.test/api/download/payload.signature", "url.path": "/api/download/payload.signature", "http.target": "/api/download/payload.signature", "http.status_code": 200 }, events: [{ attributes: { message: "failed /api/download/payload.signature" } }] };
    redactDownloadSpan(span);
    expect(JSON.stringify(span)).not.toContain("payload.signature");
    expect(span.name).toBe("GET /api/download/[redacted]");
    expect(span.attributes["http.status_code"]).toBe(200);
  });

  it("redacts outbound Blob SAS signatures in absolute URLs, query attributes and nested events", () => {
    const source = "https://fixture.blob.core.windows.net/documents/sha256/hash?sr=b&sig=private%2Fsignature&sp=r";
    const span = {
      name: `HEAD ${source}`,
      attributes: { "url.full": source, "url.query": "sig=private%2Fsignature&sp=r", "http.status_code": 200 },
      events: [{ attributes: { "http.request.header.x-ms-copy-source": [source], other: "ordinary value" } }],
    };
    redactDownloadSpan(span);
    expect(JSON.stringify(span)).not.toContain("private%2Fsignature");
    expect(span.attributes["url.query"]).toBe("sig=[redacted]&sp=r");
    expect(span.attributes["http.status_code"]).toBe(200);
    expect(span.events[0].attributes.other).toBe("ordinary value");
  });
});
