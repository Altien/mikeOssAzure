/** Strip the credential segment from URLs, request names and log paths. */
export function redactDownloadPath(value: string): string {
  return value.replace(/(\/download\/)[^/?#\s]+/gi, "$1[redacted]");
}

/** The source SAS also appears in outbound HTTP URL and query attributes. */
export function redactBlobSignature(value: string): string {
  return value.replace(/(^|[?&])(sig=)[^&#\s"'<>]+/gi, "$1$2[redacted]");
}

type DownloadSpan = {
  name: string;
  attributes: Record<string, unknown>;
  events?: { attributes?: Record<string, unknown> }[];
};

/** The SDK's ended span is read by exporters after processors run. */
export function redactDownloadSpan(span: DownloadSpan): void {
  const redactValue = (value: string) => redactBlobSignature(redactDownloadPath(value));
  span.name = redactValue(span.name);
  const redact = (attributes: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(attributes)) {
      if (typeof value === "string") attributes[key] = redactValue(value);
      else if (Array.isArray(value)) attributes[key] = value.map(item => typeof item === "string" ? redactValue(item) : item);
    }
  };
  redact(span.attributes);
  for (const event of span.events ?? []) if (event.attributes) redact(event.attributes);
}
