// Consented support access to one conversation (docs/prd/support-access).
//
// One deep module owns a support grant's lifecycle and answers the question
// every support call asks: "is this credential an active grant, and for
// what?". A user offers access to their own conversation and approves it for
// one of three fixed durations; the credential that results is stored only as
// a hash; every call resolves it against the server clock.
//
// Self-contained (spec user story 32): its own migration (0264), this facade
// and its routes. Nothing else in the backend imports it but app.ts and the
// operator script, so the feature can be offered upstream or removed cleanly.

import { createHash, randomBytes } from "node:crypto";
import type { Db } from "../../lib/supabase";
import { recordAudit } from "../../lib/audit";
import { failure, internalFailure, ok, type ServiceResult } from "../../lib/serviceResult";
import { getAccessibleChat } from "../chat/chat.service";

const HOUR_MS = 3_600_000;
export const SUPPORT_GRANT_DURATIONS = {
  "1h": HOUR_MS,
  "24h": 24 * HOUR_MS,
  "7d": 7 * 24 * HOUR_MS,
} as const;
export type SupportGrantDuration = keyof typeof SUPPORT_GRANT_DURATIONS;
/** A request nobody answers lapses (spec user story 22). */
const PENDING_TTL_MS = 24 * HOUR_MS;

export type SupportGrantStatus = "pending" | "active" | "declined" | "revoked" | "expired";
export type SupportGrant = {
  id: string;
  tenant_id: string;
  user_id: string;
  chat_id: string;
  status: SupportGrantStatus;
  requested_at: string;
  approved_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
  credential_hash?: string | null;
};
/** Never sent to the browser or the agent: credential_hash stays server-side. */
const GRANT_COLUMNS =
  "id, tenant_id, user_id, chat_id, status, requested_at, approved_at, expires_at, revoked_at";

type ChatRef = { id: string; user_id: string | null; project_id?: string | null; org_id?: string | null };

const isDuration = (value: unknown): value is SupportGrantDuration =>
  typeof value === "string" && Object.hasOwn(SUPPORT_GRANT_DURATIONS, value);

/** The status the server clock gives the stored row now. */
function effectiveStatus(grant: SupportGrant, now: number): SupportGrantStatus {
  if (grant.status === "pending" && Date.parse(grant.requested_at) + PENDING_TTL_MS <= now) return "expired";
  if (grant.status === "active" && !(Date.parse(grant.expires_at ?? "") > now)) return "expired";
  return grant.status;
}

function publicGrant(grant: SupportGrant): Omit<SupportGrant, "credential_hash"> {
  const { credential_hash: _hash, ...rest } = grant;
  return { ...rest, status: effectiveStatus(grant, Date.now()) };
}

async function auditGrant(
  db: Db,
  grant: SupportGrant,
  action: string,
  detail: Record<string, unknown> = {},
  chat?: ChatRef,
): Promise<void> {
  const ref = chat ?? ((await db.from("chats").select("id, user_id, project_id, org_id")
    .eq("id", grant.chat_id).maybeSingle()).data as ChatRef | null) ?? undefined;
  await recordAudit(db, {
    userId: grant.user_id,
    orgId: ref?.org_id ?? null,
    projectId: ref?.project_id ?? null,
    chatId: grant.chat_id,
    action,
    surface: "support_access",
    detail: { grant_id: grant.id, ...detail },
  });
}

/** A user offers support access to a conversation they started. */
export async function offerSupportAccess(
  db: Db,
  args: { userId: string; userEmail: string | null | undefined; chatId: string },
): Promise<ServiceResult<Omit<SupportGrant, "credential_hash">>> {
  const access = await getAccessibleChat(db, args);
  // Only the user's own conversation: sharing a chat someone shared with you
  // would hand support another person's work.
  if (!access.ok || access.chat.user_id !== args.userId) return failure("not_found", "Chat not found");
  const { data, error } = await db.from("support_grants")
    .insert({ user_id: args.userId, chat_id: args.chatId, status: "pending" })
    .select(GRANT_COLUMNS).single();
  if (error || !data) return internalFailure(error);
  const grant = data as SupportGrant;
  await auditGrant(db, grant, "support_access.requested", { offered_by: "user" }, access.chat as ChatRef);
  return ok(publicGrant(grant));
}

/** The user consents; the grant becomes active and its expiry starts now. */
export async function approveSupportAccess(
  db: Db,
  args: { userId: string; grantId: string; duration: unknown },
): Promise<ServiceResult<Omit<SupportGrant, "credential_hash">>> {
  if (!isDuration(args.duration)) return failure("validation", "Duration must be 1h, 24h or 7d");
  const { data: row, error } = await db.from("support_grants").select(GRANT_COLUMNS)
    .eq("id", args.grantId).eq("user_id", args.userId).maybeSingle();
  if (error) return internalFailure(error);
  if (!row) return failure("not_found", "Support request not found");
  const grant = row as SupportGrant;
  const now = Date.now();
  const status = effectiveStatus(grant, now);
  if (status !== "pending") {
    if (status === "expired" && grant.status === "pending")
      await db.from("support_grants").update({ status: "expired" })
        .eq("id", grant.id).eq("status", "pending");
    return failure("conflict", "This support request is no longer pending", status);
  }
  const { data: updated, error: updateError } = await db.from("support_grants")
    .update({
      status: "active",
      approved_at: new Date(now).toISOString(),
      expires_at: new Date(now + SUPPORT_GRANT_DURATIONS[args.duration]).toISOString(),
    })
    .eq("id", grant.id).eq("user_id", args.userId).eq("status", "pending")
    .select(GRANT_COLUMNS).maybeSingle();
  if (updateError) return internalFailure(updateError);
  if (!updated) return failure("conflict", "This support request is no longer pending");
  const active = updated as SupportGrant;
  await auditGrant(db, active, "support_access.approved", { duration: args.duration, expires_at: active.expires_at });
  return ok(publicGrant(active));
}

// ── Credential ─────────────────────────────────────────────────────────────
// `sg1.<base64url tenant>.<base64url 32 random bytes>`. The tenant rides in
// the credential so a call can be scoped to it (RLS) before the grant is
// looked up; the random part is what makes it unguessable.

const CREDENTIAL_RE = /^sg1\.([A-Za-z0-9_-]{1,200})\.([A-Za-z0-9_-]{43})$/;
const hashCredential = (credential: string) => createHash("sha256").update(credential).digest("hex");

/** The tenant a well-formed credential names, or null. */
export function supportCredentialTenant(credential: string): string | null {
  const match = CREDENTIAL_RE.exec(credential);
  return match ? Buffer.from(match[1], "base64url").toString("utf8") || null : null;
}

/**
 * Mint the grant's credential. Issued once: only its hash is stored, so a
 * second issue would mean a credential nobody can account for. Until the
 * control plane exists (issue 008) the operator script is the only caller.
 */
export async function issueSupportCredential(
  db: Db,
  grantId: string,
): Promise<ServiceResult<{ credential: string; expires_at: string }>> {
  const { data: row, error } = await db.from("support_grants")
    .select(`${GRANT_COLUMNS}, credential_hash`).eq("id", grantId).maybeSingle();
  if (error) return internalFailure(error);
  if (!row) return failure("not_found", "Support grant not found");
  const grant = row as SupportGrant;
  if (effectiveStatus(grant, Date.now()) !== "active") return failure("conflict", "Support grant is not active");
  if (grant.credential_hash) return failure("conflict", "The credential for this grant was already issued");
  const tenant = Buffer.from(grant.tenant_id, "utf8").toString("base64url");
  const credential = `sg1.${tenant}.${randomBytes(32).toString("base64url")}`;
  const { data: updated, error: updateError } = await db.from("support_grants")
    .update({ credential_hash: hashCredential(credential) })
    .eq("id", grant.id).is("credential_hash", null).select("id").maybeSingle();
  if (updateError) return internalFailure(updateError);
  if (!updated) return failure("conflict", "The credential for this grant was already issued");
  return ok({ credential, expires_at: grant.expires_at as string });
}

export type SupportGrantRefusal = "not_found" | Exclude<SupportGrantStatus, "active">;
export type ResolvedSupportGrant =
  | { ok: true; grant: Omit<SupportGrant, "credential_hash"> }
  | { ok: false; reason: SupportGrantRefusal };

/** Is this credential an active grant, and for what? Decided on every call. */
export async function resolveSupportCredential(db: Db, credential: string): Promise<ResolvedSupportGrant> {
  if (!supportCredentialTenant(credential)) return { ok: false, reason: "not_found" };
  const { data, error } = await db.from("support_grants").select(GRANT_COLUMNS)
    .eq("credential_hash", hashCredential(credential)).maybeSingle();
  if (error) throw error;
  if (!data) return { ok: false, reason: "not_found" };
  const grant = publicGrant(data as SupportGrant);
  return grant.status === "active" ? { ok: true, grant } : { ok: false, reason: grant.status };
}

export type SupportConversation = {
  chat: Record<string, unknown>;
  messages: Record<string, unknown>[];
  subagent_runs: Record<string, unknown>[];
};

/**
 * The granted conversation exactly as it ran: the chat row (model and
 * settings), every message with its stored events (tool calls and results,
 * citations, errors) and every sub-agent run with its transcript. Nothing is
 * redacted: support needs what the model saw to see how it worked.
 */
export async function readSupportConversation(
  db: Db,
  grant: Omit<SupportGrant, "credential_hash">,
): Promise<ServiceResult<SupportConversation>> {
  const [chat, messages, runs] = await Promise.all([
    db.from("chats").select("*").eq("id", grant.chat_id).maybeSingle(),
    db.from("chat_messages").select("*").eq("chat_id", grant.chat_id)
      .order("created_at", { ascending: true }).order("id", { ascending: true }),
    db.from("chat_subagent_runs").select("*").eq("chat_id", grant.chat_id)
      .order("created_at", { ascending: true }),
  ]);
  const error = chat.error ?? messages.error ?? runs.error;
  if (error) return internalFailure(error);
  if (!chat.data) return failure("not_found", "Conversation not found");
  await auditGrant(db, grant as SupportGrant, "support_access.conversation_read", { actor: "altien_support" },
    chat.data as ChatRef);
  return ok({
    chat: chat.data as Record<string, unknown>,
    messages: (messages.data ?? []) as Record<string, unknown>[],
    subagent_runs: (runs.data ?? []) as Record<string, unknown>[],
  });
}
