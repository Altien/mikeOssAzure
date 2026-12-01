import { z } from "zod";
import { AppError } from "../../lib/appError";
import { openCatalogueIsland } from "../../lib/demoCatalogue/config";
import { KNOWN_TEXT_FORMAT } from "../../lib/demoCatalogue/island";
import { readLinkedVersionText, type DemoSource } from "../../lib/demoCatalogue/versionContent";
import { reportError } from "../../lib/observability/sentry";
import type { Db } from "../../lib/supabase";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type DocumentTextMatch = {
  document_id: string; version_id: string; version_number: number | null;
  revision: string; filename: string; file_type: string; storage_path: string;
  library_kind: string; start_char: number; end_char: number;
  excerpt_start_char: number; excerpt: string;
};
export type DocumentTextSearch = {
  matches: DocumentTextMatch[];
  next_offset: number | null;
  coverage: {
    total_versions: number; indexed_versions: number; pending_versions: number;
    failed_versions: number; versions_needing_ocr: number;
    linked?: {
      total_versions: number; indexed_versions: number;
      status: "complete" | "incomplete" | "unavailable";
    };
  };
};

type LinkedCandidate = Omit<DocumentTextMatch, "start_char" | "end_char" | "excerpt_start_char" | "excerpt"> & {
  source: DemoSource | null;
};
type SearchPage = DocumentTextSearch & { linked_candidates?: LinkedCandidate[]; linked_offset?: number };
const MAX_LINKED_VERSIONS = 5000;
const MAX_LINKED_TEXT_CHARACTERS = 16 * 1024 * 1024;
const position = z.number().int().min(0).max(MAX_LINKED_TEXT_CHARACTERS);
const islandSearchPage = z.object({
  matches: z.array(z.object({
    documentId: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
    startChar: position,
    endChar: position,
    excerptStartChar: position,
    excerpt: z.string().min(1).max(1640),
    textSha256: z.string().regex(/^[a-f0-9]{64}$/),
  })).max(20),
  nextOffset: z.number().int().positive().max(MAX_LINKED_VERSIONS).nullable(),
  coverage: z.object({
    totalVersions: z.number().int().min(0).max(MAX_LINKED_VERSIONS),
    indexedVersions: z.number().int().min(0).max(MAX_LINKED_VERSIONS),
  }),
});

function withLinkedCoverage(
  local: DocumentTextSearch, total: number, indexed: number,
  status: NonNullable<DocumentTextSearch["coverage"]["linked"]>["status"],
): DocumentTextSearch {
  if (!total) return local;
  return {
    ...local,
    coverage: {
      ...local.coverage,
      total_versions: local.coverage.total_versions + total,
      indexed_versions: local.coverage.indexed_versions + indexed,
      linked: { status, total_versions: total, indexed_versions: indexed },
    },
  };
}

async function searchIsland(
  db: Db, candidates: LinkedCandidate[], query: string, offset: number, limit: number, signal?: AbortSignal,
) {
  const first = candidates[0].source;
  if (!first) return null;
  const allowed = new Map<string, { candidate: LinkedCandidate; order: number }>();
  for (const candidate of candidates) {
    const source = candidate.source;
    if (!source || source.taskId !== first.taskId || source.taskVersion !== first.taskVersion ||
      allowed.has(source.documentId)) return null;
    allowed.set(source.documentId, { candidate, order: allowed.size });
  }
  signal?.throwIfAborted();
  const opened = await openCatalogueIsland(db);
  if (!opened.ok) {
    if (opened.kind === "error") throw opened.error;
    return null;
  }
  const page = await opened.data.island.postJson(
    `v1/tasks/${encodeURIComponent(first.taskId)}/versions/${first.taskVersion}/document-text/search`,
    { query, documentIds: [...allowed.keys()], offset, limit }, islandSearchPage, signal,
  );
  const indexable = candidates.filter(({ source }) => source?.textSha256 && source.textFormatVersion === KNOWN_TEXT_FORMAT).length;
  if (page.coverage.totalVersions !== candidates.length || page.coverage.indexedVersions > indexable ||
    page.matches.length > limit || (page.matches.length > 0 && page.matches.length + offset > page.coverage.indexedVersions) ||
    (page.nextOffset !== null && (page.matches.length !== limit ||
      page.nextOffset !== offset + limit || page.nextOffset >= page.coverage.indexedVersions))) {
    throw new Error("Invalid linked document text search page");
  }
  const queryLength = [...query].length;
  let previous = -1;
  const matches = page.matches.map((hit) => {
    const entry = allowed.get(hit.documentId);
    if (!entry || entry.order <= previous || entry.candidate.source?.textFormatVersion !== KNOWN_TEXT_FORMAT ||
      entry.candidate.source.textSha256 !== hit.textSha256 ||
      hit.endChar !== hit.startChar + queryLength || hit.excerptStartChar > hit.startChar ||
      hit.endChar - hit.excerptStartChar > [...hit.excerpt].length) {
      throw new Error("Invalid linked document text search match");
    }
    previous = entry.order;
    const { source: _source, ...match } = entry.candidate;
    return {
      ...match, start_char: hit.startChar, end_char: hit.endChar,
      excerpt_start_char: hit.excerptStartChar, excerpt: hit.excerpt,
    };
  });
  return { matches, hasMore: page.nextOffset !== null, indexed: page.coverage.indexedVersions };
}

/** Validate search bounds and query only text visible to the server-supplied actor. */
export async function findDocumentText(db: Db, args: {
  userId: string; userEmail?: string | null; workspace?: string | null;
  scope: string; query: string; projectId?: string | null;
  documentId?: string | null; versionId?: string | null;
  limit?: number; offset?: number; signal?: AbortSignal;
}): Promise<ServiceResult<DocumentTextSearch>> {
  const limit = args.limit ?? 10;
  const offset = args.offset ?? 0;
  if (!["project", "library", "templates", "document"].includes(args.scope)
    || typeof args.query !== "string" || args.query.trim().length < 2 || args.query.length > 500
    || !Number.isInteger(limit) || limit < 1 || limit > 20
    || !Number.isInteger(offset) || offset < 0 || offset > 100000
    || (args.scope === "project" && !args.projectId)
    || (args.scope === "document" && !args.documentId)
    || (args.versionId && args.scope !== "document")
    || [args.projectId, args.documentId, args.versionId].some((id) => id != null && !UUID.test(id))) {
    return failure("validation", "Choose a scope and a phrase of 2–500 characters, with a limit of 1–20.");
  }
  const scope = {
    p_user_id: args.userId, p_user_email: args.userEmail ?? null,
    p_workspace: args.workspace ?? "personal", p_scope: args.scope,
    p_project_id: args.projectId ?? null, p_document_id: args.documentId ?? null,
    p_version_id: args.versionId ?? null,
  };
  const localQuery = { ...scope, p_query: args.query, p_limit: limit, p_offset: offset };
  const { data, error } = await db.rpc("find_document_text", localQuery);
  if (error) return internalFailure(error);
  const { linked_candidates: candidates = [], linked_offset: linkedOffset = 0, ...local } = data as SearchPage;
  if (!candidates.length) return ok(local);
  const unavailable = () => ok(withLinkedCoverage(local, candidates.length, 0, "unavailable"));
  if (candidates.length > MAX_LINKED_VERSIONS || candidates.some((candidate) => candidate.source === null)) {
    return unavailable();
  }

  const availableSlots = limit - local.matches.length;
  // A lookahead still supplies coverage when this page is full of local
  // results. An offset past every possible linked hit only needs coverage.
  const pastEnd = linkedOffset >= candidates.length;
  let remote: Awaited<ReturnType<typeof searchIsland>>;
  try {
    remote = await searchIsland(db, candidates, args.query, pastEnd ? 0 : linkedOffset,
      pastEnd ? 1 : Math.max(1, availableSlots), args.signal);
  } catch (cause) {
    args.signal?.throwIfAborted();
    reportError(new AppError("documents.linked_search_unavailable", "Linked document search is unavailable", { cause }), {
      level: "warning",
      tags: { component: "documents", operation: "documents.linked_search" },
    });
    return unavailable();
  }
  if (!remote) return unavailable();

  args.signal?.throwIfAborted();
  const confirmed = await db.rpc("find_linked_document_text_candidates", scope);
  if (confirmed.error) return internalFailure(confirmed.error);
  if (JSON.stringify(confirmed.data) !== JSON.stringify(candidates)) {
    // A local edit, deletion or permission change raced the island. The old
    // linked page is now stale. Refresh local results and expose the gap.
    const refreshed = await db.rpc("find_document_text", localQuery);
    if (refreshed.error) return internalFailure(refreshed.error);
    const { linked_candidates: current = [], linked_offset: _offset, ...currentLocal } = refreshed.data as SearchPage;
    return ok(withLinkedCoverage(currentLocal, current.length, 0, "unavailable"));
  }

  const hasLinkedHits = !pastEnd && remote.matches.length > 0;
  const matches = [...local.matches, ...(hasLinkedHits ? remote.matches.slice(0, availableSlots) : [])];
  const more = local.next_offset !== null || (hasLinkedHits && (availableSlots === 0 || remote.hasMore));
  return ok(withLinkedCoverage(
    { ...local, matches, next_offset: more ? offset + matches.length : null },
    candidates.length, remote.indexed, remote.indexed === candidates.length ? "complete" : "incomplete",
  ));
}

export type StoredDocumentText = {
  revision: string; status: "pending" | "processing" | "ready" | "failed";
  text: string | null; textless_page_count: number | null;
};
type StoredTextReference = StoredDocumentText & { demo_source?: DemoSource | null };
type StoredTextArgs = {
  userId: string; userEmail?: string | null; documentId: string; versionId: string;
  expectedStoragePath?: string; signal?: AbortSignal;
};

/** Rechecks authorization and matches the version to its parent in the same query. */
export async function readStoredDocumentText(db: Db, args: StoredTextArgs): Promise<StoredDocumentText | null> {
  const rpcArgs = {
    p_user_id: args.userId, p_user_email: args.userEmail ?? null,
    p_document_id: args.documentId, p_version_id: args.versionId,
    ...(args.expectedStoragePath ? { p_expected_storage_path: args.expectedStoragePath } : {}),
  };
  const { data, error } = await db.rpc("read_document_text", rpcArgs);
  if (error) throw error;
  const reference = data as StoredTextReference | null;
  if (!reference) return null;
  const { demo_source: source, ...stored } = reference;
  if (!source) return stored;
  args.signal?.throwIfAborted();
  const text = await readLinkedVersionText(db, source, args.signal);
  if (text === null) return null;
  args.signal?.throwIfAborted();
  const confirmed = await db.rpc("read_document_text", rpcArgs);
  if (confirmed.error) throw confirmed.error;
  const current = confirmed.data as StoredTextReference | null;
  if (current?.revision !== stored.revision || JSON.stringify(current.demo_source) !== JSON.stringify(source)) return null;
  return { ...stored, status: "ready", text };
}

/**
 * The cheap half of readStoredDocumentText: is the actor still allowed to read
 * this document, and is the version still live at `revision`? A ready text row
 * is keyed by its source revision, so "same revision" means "same text" and a
 * caller holding that text from earlier in the turn may serve it again without
 * transferring it. Same authorization function as read_document_text.
 */
export async function storedDocumentTextCurrent(db: Db, args: {
  userId: string; userEmail?: string | null; documentId: string; versionId: string; revision: string;
}): Promise<boolean> {
  const [access, version] = await Promise.all([
    db.rpc("document_text_access", {
      p_document_id: args.documentId, p_user_id: args.userId, p_user_email: args.userEmail ?? null,
    }),
    db.from("document_versions").select("text_revision,demo_source")
      .eq("id", args.versionId).eq("document_id", args.documentId).is("deleted_at", null)
      .maybeSingle(),
  ]);
  if (access.error) throw access.error;
  if (version.error) throw version.error;
  const resolved = version.data as { text_revision?: string | null; demo_source?: DemoSource | null } | null;
  if (access.data !== true || resolved?.text_revision !== args.revision) return false;
  if (!resolved.demo_source) return true;
  const confirmed = await db.rpc("read_document_text", {
    p_user_id: args.userId, p_user_email: args.userEmail ?? null,
    p_document_id: args.documentId, p_version_id: args.versionId,
  });
  if (confirmed.error) throw confirmed.error;
  const reference = confirmed.data as StoredTextReference | null;
  return reference?.revision === args.revision &&
    JSON.stringify(reference.demo_source) === JSON.stringify(resolved.demo_source);
}
