import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { makeFakeDb, type DbCall, type DbResult } from "../../../test/helpers/fakeDb";
import type { Db } from "../../../lib/supabase";

const mocks = vi.hoisted(() => ({ getAccessibleChat: vi.fn() }));
vi.mock("../../chat/chat.service", () => ({ getAccessibleChat: mocks.getAccessibleChat }));

import {
  approveSupportAccess,
  issueSupportCredential,
  offerSupportAccess,
  readSupportConversation,
  resolveSupportCredential,
  supportCredentialTenant,
} from "../supportAccess.service";

const NOW = Date.parse("2026-12-03T10:00:00.000Z");
const HOUR = 3_600_000;
const grantId = "6f1c2a9e-1b7a-4d55-9a49-3f5d1b0b7c11";
const chatId = "0d8f7b6e-5c4b-4a39-8e2f-1a0b9c8d7e6f";
const pending = {
  id: grantId, tenant_id: "tenant-a", user_id: "user-1", chat_id: chatId, status: "pending",
  requested_at: new Date(NOW - HOUR).toISOString(), approved_at: null, expires_at: null,
  revoked_at: null, credential_hash: null,
};
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

function fake(respond: (call: DbCall) => DbResult) {
  const f = makeFakeDb(respond);
  return { db: f.db as unknown as Db, calls: f.calls };
}
const writes = (calls: DbCall[], table: string) => calls.filter((c) => c.table === table && c.op !== "select");
const audits = (calls: DbCall[]) =>
  writes(calls, "audit_events").map((c) => (c.payload as { action: string }).action);

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  mocks.getAccessibleChat.mockReset();
});
afterEach(() => vi.useRealTimers());

describe("offer", () => {
  it("creates a pending grant on the user's own conversation and audits the request", async () => {
    mocks.getAccessibleChat.mockResolvedValue({
      ok: true, chat: { id: chatId, user_id: "user-1", project_id: null, org_id: "org-1" },
    });
    const { db, calls } = fake(({ table, op }) =>
      table === "support_grants" && op === "insert" ? { data: pending } : { data: null });

    const result = await offerSupportAccess(db, { userId: "user-1", userEmail: "u@example.test", chatId });

    expect(result).toEqual({ ok: true, data: expect.objectContaining({ id: grantId, status: "pending" }) });
    expect(writes(calls, "support_grants")[0].payload).toEqual({ user_id: "user-1", chat_id: chatId, status: "pending" });
    expect(audits(calls)).toEqual(["support_access.requested"]);
    expect(writes(calls, "audit_events")[0].payload).toMatchObject({
      user_id: "user-1", org_id: "org-1", chat_id: chatId, detail: { grant_id: grantId, offered_by: "user" },
    });
  });

  it.each([
    ["not visible", { ok: false }],
    ["someone else's", { ok: true, chat: { id: chatId, user_id: "user-2" } }],
  ])("refuses a conversation that is %s", async (_label, access) => {
    mocks.getAccessibleChat.mockResolvedValue(access);
    const { db, calls } = fake(() => ({ data: null }));
    const result = await offerSupportAccess(db, { userId: "user-1", userEmail: null, chatId });
    expect(result).toMatchObject({ ok: false, kind: "not_found" });
    expect(calls.filter((c) => c.op !== "select")).toEqual([]);
  });
});

describe("approve", () => {
  it.each([
    ["1h", 1 * HOUR],
    ["24h", 24 * HOUR],
    ["7d", 7 * 24 * HOUR],
  ])("activates a pending grant for %s from the server clock", async (duration, ms) => {
    const { db, calls } = fake(({ table, op, payload }) => {
      if (table !== "support_grants") return { data: null };
      if (op === "select") return { data: pending };
      return { data: { ...pending, ...(payload as object) } };
    });

    const result = await approveSupportAccess(db, { userId: "user-1", grantId, duration });

    const expiresAt = new Date(NOW + ms).toISOString();
    expect(result).toMatchObject({ ok: true, data: { status: "active", expires_at: expiresAt } });
    const update = writes(calls, "support_grants")[0];
    expect(update.payload).toEqual({
      status: "active", approved_at: new Date(NOW).toISOString(), expires_at: expiresAt,
    });
    // Fenced on the row still being the user's pending grant.
    expect(update.filters).toEqual(expect.arrayContaining([
      ["eq", "id", grantId], ["eq", "user_id", "user-1"], ["eq", "status", "pending"],
    ]));
    expect(audits(calls)).toEqual(["support_access.approved"]);
  });

  it("refuses a duration other than the fixed three", async () => {
    const { db, calls } = fake(() => ({ data: pending }));
    const result = await approveSupportAccess(db, { userId: "user-1", grantId, duration: "30d" });
    expect(result).toMatchObject({ ok: false, kind: "validation" });
    expect(calls).toEqual([]);
  });

  it("expires a pending grant nobody answered for 24 hours", async () => {
    const stale = { ...pending, requested_at: new Date(NOW - 24 * HOUR).toISOString() };
    const { db, calls } = fake(({ op }) => ({ data: op === "select" ? stale : { ...stale, status: "expired" } }));
    const result = await approveSupportAccess(db, { userId: "user-1", grantId, duration: "1h" });
    expect(result).toMatchObject({ ok: false, kind: "conflict" });
    expect(writes(calls, "support_grants").map((c) => c.payload)).toEqual([{ status: "expired" }]);
    expect(audits(calls)).toEqual([]);
  });

  it("refuses a grant that is not pending", async () => {
    const { db } = fake(() => ({ data: { ...pending, status: "active", expires_at: new Date(NOW + HOUR).toISOString() } }));
    expect(await approveSupportAccess(db, { userId: "user-1", grantId, duration: "1h" }))
      .toMatchObject({ ok: false, kind: "conflict" });
  });

  it("answers not found for another user's grant", async () => {
    const { db } = fake(() => ({ data: null }));
    expect(await approveSupportAccess(db, { userId: "user-2", grantId, duration: "1h" }))
      .toMatchObject({ ok: false, kind: "not_found" });
  });
});

describe("credential", () => {
  const active = { ...pending, status: "active", approved_at: new Date(NOW).toISOString(), expires_at: new Date(NOW + HOUR).toISOString() };

  it("issues once for an active grant and stores only its hash", async () => {
    const { db, calls } = fake(({ op, payload }) => ({ data: op === "select" ? active : { ...active, ...(payload as object) } }));

    const result = await issueSupportCredential(db, grantId);

    if (!result.ok) throw new Error("expected a credential");
    const { credential } = result.data;
    expect(supportCredentialTenant(credential)).toBe("tenant-a");
    const update = writes(calls, "support_grants")[0];
    expect(update.payload).toEqual({ credential_hash: sha256(credential) });
    expect(JSON.stringify(calls)).not.toContain(credential);
    expect(update.filters).toEqual(expect.arrayContaining([["is", "credential_hash", null]]));

    const again = fake(() => ({ data: { ...active, credential_hash: sha256(credential) } }));
    expect(await issueSupportCredential(again.db, grantId)).toMatchObject({ ok: false, kind: "conflict" });
  });

  it("is not issued for a pending grant", async () => {
    const { db } = fake(() => ({ data: pending }));
    expect(await issueSupportCredential(db, grantId)).toMatchObject({ ok: false, kind: "conflict" });
  });
});

describe("resolve", () => {
  // "tenant-a" and a 32-byte secret, as issueSupportCredential mints them.
  const credential = `sg1.dGVuYW50LWE.${"s".repeat(43)}`;
  const stored = (row: object) => fake(({ filters }) => {
    expect(filters).toEqual([["eq", "credential_hash", sha256(credential)]]);
    return { data: { ...pending, credential_hash: sha256(credential), ...row } };
  });

  it.each([
    ["1h", 1 * HOUR],
    ["24h", 24 * HOUR],
    ["7d", 7 * 24 * HOUR],
  ])("an active %s grant works until its expiry and not at it", async (_d, ms) => {
    const approvedAt = NOW;
    const row = { status: "active", approved_at: new Date(approvedAt).toISOString(), expires_at: new Date(approvedAt + ms).toISOString() };

    vi.setSystemTime(approvedAt + ms - 1);
    expect(await resolveSupportCredential(stored(row).db, credential))
      .toEqual({ ok: true, grant: expect.objectContaining({ id: grantId, chat_id: chatId, user_id: "user-1" }) });

    vi.setSystemTime(approvedAt + ms);
    expect(await resolveSupportCredential(stored(row).db, credential)).toEqual({ ok: false, reason: "expired" });
  });

  it.each(["revoked", "declined", "pending"])("refuses a %s grant", async (status) => {
    expect(await resolveSupportCredential(stored({ status }).db, credential)).toEqual({ ok: false, reason: status });
  });

  it("answers not found for an unknown or malformed credential", async () => {
    const none = fake(() => ({ data: null }));
    expect(await resolveSupportCredential(none.db, credential)).toEqual({ ok: false, reason: "not_found" });
    expect(await resolveSupportCredential(none.db, "eyJhbGciOi.session.token")).toEqual({ ok: false, reason: "not_found" });
    expect(none.calls).toHaveLength(1);
  });
});

describe("read conversation", () => {
  it("returns the chat, every message and every sub-agent run as stored, and audits the read", async () => {
    const chat = { id: chatId, user_id: "user-1", org_id: "org-1", project_id: null, model: "claude-opus-5-5", title: "Lease" };
    const messages = [
      { id: "m1", role: "user", content: "Summarise the lease" },
      { id: "m2", role: "assistant", content: [{ type: "doc_read", filename: "Lease.pdf" }, { type: "error", message: "stopped" }] },
    ];
    const runs = [{ id: "r1", message_id: "m2", status: "completed", transcript: { records: [{ tool: "read_document", result: "Clause 4 text" }] } }];
    const { db, calls } = fake(({ table }) => ({
      data: table === "chats" ? chat : table === "chat_messages" ? messages : table === "chat_subagent_runs" ? runs : null,
    }));

    const result = await readSupportConversation(db, { ...pending, status: "active" });

    expect(result).toEqual({ ok: true, data: { chat, messages, subagent_runs: runs } });
    for (const table of ["chats", "chat_messages", "chat_subagent_runs"])
      expect(calls.find((c) => c.table === table)?.filters).toEqual(expect.arrayContaining([
        ["eq", table === "chats" ? "id" : "chat_id", chatId],
      ]));
    expect(writes(calls, "audit_events")[0].payload).toMatchObject({
      action: "support_access.conversation_read", user_id: "user-1", org_id: "org-1", chat_id: chatId,
      detail: { grant_id: grantId },
    });
  });
});
