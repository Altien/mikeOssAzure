import { processDocumentTextInline } from "./documents.indexing";
import { safeError } from "../../lib/safeError";
import { logError } from "../../lib/log";
import {
  captureInlineVersionUpdateCleanup,
  completeInlineDocumentCleanup,
} from "./documents.cleanupJobs";
import { type Db } from "../../lib/supabase";
import type { DemoSource } from "../../lib/demoCatalogue/versionContent";

export type NewDocumentVersion = {
  id?: string;
  document_id: string;
  storage_path: string;
  pdf_storage_path?: string | null;
  source: string;
  version_number?: number | null;
  filename: string;
  file_type?: string | null;
  size_bytes?: number | null;
  page_count?: number | null;
  textless_page_count?: number | null;
  content_sha256?: string | null;
};

export type DocumentVersionRecord = NewDocumentVersion & {
  id: string;
  version_number: number;
  created_at: string;
  deleted_at: string | null;
  edit_rows?: Array<{ id: string; change_id: string; deleted_text: string; inserted_text: string; context_before: string | null; context_after: string | null }>;
};

type CatalogueClaim = { p_job_id: string; p_attempt: number; p_token: string | null; p_document_index: number };

/** Publish a linked base version and advance the worker's progress atomically. */
export async function publishLinkedDemoDocument(db: Db, args: {
  claim: CatalogueClaim;
  folderId?: string;
  version: Pick<NewDocumentVersion, "id" | "document_id" | "filename" | "file_type" | "size_bytes">;
  demoSource: DemoSource;
}): Promise<boolean> {
  const { document_id, ...metadata } = args.version;
  const { data, error } = await db.rpc("publish_linked_demo_document", {
    ...args.claim, p_document_id: document_id, p_folder_id: args.folderId ?? null,
    p_version: metadata, p_demo_source: args.demoSource,
  });
  if (error) throw error;
  return data === true;
}

/** Persist responsibility for reclaiming bytes before the asynchronous copy. */
export async function reserveCatalogueDocument(db: Db, claim: CatalogueClaim, storagePath: string): Promise<string | null> {
  const { data, error } = await db.rpc("reserve_demo_catalogue_document", { ...claim, p_storage_path: storagePath });
  if (error) throw error;
  return typeof data === "string" ? data : null;
}

/** The worker's claim, the private destination, the version and progress are checked in one transaction. */
export async function publishCatalogueDocument(db: Db, args: {
  claim: CatalogueClaim;
  cleanupId: string;
  folderId?: string;
  version: NewDocumentVersion;
  text?: string;
  conversion?: Record<string, unknown>;
}): Promise<boolean> {
  const { document_id, ...metadata } = args.version;
  const { data, error } = await db.rpc("publish_demo_catalogue_document", {
    ...args.claim, p_cleanup_id: args.cleanupId, p_document_id: document_id,
    p_folder_id: args.folderId ?? null, p_version: metadata, p_text: args.text ?? null,
    p_conversion: args.conversion ?? null,
  });
  if (error) throw error;
  return data === true;
}

/**
 * Trusted persistence operation. The caller must authorize the destination
 * (and independently authorize any copy source). Upload workers use their
 * validated session destination; chat tools use their authorized document
 * store. Number allocation, insertion and activation share one transaction.
 * A stable id makes retries idempotent without overwriting newer work.
 */
export async function createDocumentVersion(
  db: Db,
  version: NewDocumentVersion,
  options: { activate?: boolean; job?: { id: string; attempt: number; token: string }; expectedVersion?: { id: string; storagePath: string }; edits?: Record<string, unknown>[] } = {},
) {
  const { document_id, ...metadata } = version;
  const { data, error } = await db.rpc("create_document_version", {
    p_document_id: document_id,
    p_version: metadata,
    p_activate: options.activate !== false,
    ...(options.job ? { p_job_identity: options.job, p_expected_version: options.expectedVersion ?? null, p_edits: options.edits ?? [] } : {}),
  });
  if (!error && data?.id) await processDocumentTextInline(db, [data.id]).catch((err) => logError("document-text", safeError(err)));
  return { data: data as DocumentVersionRecord | null, error };
}

/** All versions and active pointers commit together, or none do. */
export async function createDocumentVersions(
  db: Db,
  versions: NewDocumentVersion[],
) {
  const { data, error } = await db.rpc("create_document_versions", {
    p_versions: versions,
  });
  if (!error && data?.length) await processDocumentTextInline(db, data.map((row: DocumentVersionRecord) => row.id)).catch((err) => logError("document-text", safeError(err)));
  return { data: data as DocumentVersionRecord[] | null, error };
}

/** Call after dependent edit rows are persisted. Reject stale/deleted targets. */
export async function activateDocumentVersion(
  db: Db,
  documentId: string,
  versionId: string,
) {
  const { data, error } = await db.rpc("activate_document_version", {
    p_document_id: documentId,
    p_version_id: versionId,
  });
  return { activated: data === true, error };
}

export type DocumentVersionPatch = Partial<
  Omit<NewDocumentVersion, "id" | "document_id" | "source" | "version_number">
> & {
  content_sha256?: string | null;
  created_at?: string;
};

/** Only live versions within the authorized document can be replaced. */
export async function updateDocumentVersion(
  db: Db,
  documentId: string,
  versionId: string,
  patch: DocumentVersionPatch,
  options: { expectedStoragePath?: string; expectedContentSha256?: string | null } = {},
) {
  const keys = await captureInlineVersionUpdateCleanup(
    db,
    documentId,
    versionId,
    patch,
  );
  let query = db
    .from("document_versions")
    .update(patch)
    .eq("id", versionId)
    .eq("document_id", documentId)
    .is("deleted_at", null);
  if (options.expectedStoragePath !== undefined)
    query = query.eq("storage_path", options.expectedStoragePath);
  if (options.expectedContentSha256 !== undefined)
    query = options.expectedContentSha256 === null
      ? query.is("content_sha256", null)
      : query.eq("content_sha256", options.expectedContentSha256);
  const result = await query
    .select(
      "id, version_number, source, created_at, filename, file_type, size_bytes, page_count, textless_page_count",
    )
    .maybeSingle();
  if (!result.error && result.data)
    await completeInlineDocumentCleanup(db, keys);
  if (!result.error && result.data && ("storage_path" in patch || "content_sha256" in patch || "file_type" in patch)) await processDocumentTextInline(db, [versionId]).catch((err) => logError("document-text", safeError(err)));
  return result;
}
