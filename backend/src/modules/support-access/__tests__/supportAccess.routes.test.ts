import { createHash } from "node:crypto";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { makeFakeDb, type DbCall } from "../../../test/helpers/fakeDb";

const mocks = vi.hoisted(() => ({
  createServerSupabase: vi.fn(),
  getAccessibleChat: vi.fn(),
}));

vi.mock("../../../lib/supabase", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../lib/supabase")>()),
  createServerSupabase: mocks.createServerSupabase,
}));
vi.mock("../../chat/chat.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../chat/chat.service")>()),
  getAccessibleChat: mocks.getAccessibleChat,
}));
vi.mock("../../../lib/auth/providers/local", () => ({
  validateLocalToken: async () => ({
    ok: true,
    principal: { userId: "user-1", email: "user@example.test", provider: "local", roles: [], groups: [] },
  }),
}));
vi.mock("../../../lib/auth/profileAdmission", () => ({
  initializeAuthenticatedProfile: async () => undefined,
}));

import { makeApp } from "../../../test/helpers/buildTestApp";
import { currentTenant } from "../../../lib/tenantContext";

const HOUR = 3_600_000;
const grantId = "6f1c2a9e-1b7a-4d55-9a49-3f5d1b0b7c11";
const chatId = "0d8f7b6e-5c4b-4a39-8e2f-1a0b9c8d7e6f";
const otherChatId = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const credential = `sg1.${Buffer.from("tenant-a").toString("base64url")}.${"k".repeat(43)}`;
const hash = createHash("sha256").update(credential).digest("hex");
const session = "Bearer support-test-session";

const grant = (row: object = {}) => ({
  id: grantId, tenant_id: "tenant-a", user_id: "user-1", chat_id: chatId, status: "active",
  requested_at: new Date(Date.now() - HOUR).toISOString(), approved_at: new Date().toISOString(),
  expires_at: new Date(Date.now() + HOUR).toISOString(), revoked_at: null, ...row,
});
const chat = { id: chatId, user_id: "user-1", org_id: null, project_id: null, model: "claude-opus-5-5" };
const messages = [
  { id: "m1", chat_id: chatId, role: "user", content: [{ type: "text", text: "Summarise the lease" }] },
  { id: "m2", chat_id: chatId, role: "assistant", content: [{ type: "doc_read", filename: "Lease.pdf", document_id: "d1" }] },
];
const runs = [{ id: "r1", chat_id: chatId, transcript: { records: [{ tool: "read_document", result: "Clause 4: rent" }] } }];

let calls: DbCall[] = [];
let tenantsSeen: (string | undefined)[] = [];
function serve(row: object | null) {
  const fake = makeFakeDb((call) => {
    tenantsSeen.push(currentTenant()?.tenantId);
    switch (call.table) {
      case "support_grants":
        if (call.op === "select" && call.filters.some(([, col, value]) => col === "credential_hash" && value !== hash))
          return { data: null };
        return { data: row };
      case "chats": return { data: chat };
      case "chat_messages": return { data: messages };
      case "chat_subagent_runs": return { data: runs };
      case "audit_events": return { data: null };
      default: throw new Error(`Unexpected support query: ${call.table}`);
    }
  });
  calls = fake.calls;
  mocks.createServerSupabase.mockReturnValue(fake.db);
}
const agent = (path: string) =>
  request(makeApp()).get(`/api/support-api${path}`).set("Authorization", `Bearer ${credential}`);

beforeEach(() => {
  tenantsSeen = [];
  mocks.getAccessibleChat.mockReset();
  vi.unstubAllEnvs();
  vi.stubEnv("AUTH_PROVIDER", "local");
  vi.stubEnv("TENANCY_MODE", "single");
  vi.stubEnv("TENANT_REQUESTS_PER_MINUTE", "0");
  vi.stubEnv("KEY_VAULT_NAME", "");
});

describe("support API", () => {
  it("reads the granted conversation exactly as stored, in the grant's tenant, and audits it", async () => {
    serve(grant());
    const res = await agent(`/conversations/${chatId}`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ chat, messages, subagent_runs: runs });
    expect(new Set(tenantsSeen)).toEqual(new Set(["tenant-a"]));
    expect(calls.filter((c) => c.table === "audit_events").map((c) => (c.payload as { action: string }).action))
      .toEqual(["support_access.conversation_read"]);
  });

  it("reports the grant's status without its credential hash", async () => {
    const row = grant({ credential_hash: hash });
    serve(row);
    const res = await agent("/grant");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: grantId, status: "active", chat_id: chatId, expires_at: row.expires_at });
  });

  it("answers not found for any other conversation", async () => {
    serve(grant());
    const res = await agent(`/conversations/${otherChatId}`);
    expect(res.status).toBe(404);
    expect(calls.map((c) => c.table)).toEqual(["support_grants"]);
  });

  it("does not expose documents or any other surface", async () => {
    serve(grant());
    for (const path of [`/documents/d1`, `/conversations/${chatId}/documents`, `/chats`])
      expect((await agent(path)).status).toBe(404);
  });

  it.each([
    ["a Mike session token", { Authorization: session }],
    ["a session cookie beside a valid credential", { Authorization: `Bearer ${credential}`, Cookie: "mike_session=abc" }],
    ["no credential", {}],
  ])("rejects %s", async (_label, headers) => {
    serve(grant());
    const res = await request(makeApp()).get(`/api/support-api/conversations/${chatId}`).set(headers);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("grant_credential_required");
    expect(calls).toEqual([]);
  });

  it.each([
    ["an unknown credential", null, 404, "not_found"],
    ["an expired grant", grant({ expires_at: new Date(Date.now() - 1).toISOString() }), 410, "expired"],
    ["a revoked grant", grant({ status: "revoked" }), 410, "revoked"],
    ["a pending grant", grant({ status: "pending", approved_at: null, expires_at: null }), 403, "pending"],
  ])("refuses %s distinctly", async (_label, row, status, code) => {
    serve(row);
    for (const path of ["/grant", `/conversations/${chatId}`]) {
      const res = await agent(path);
      expect(res.status).toBe(status);
      expect(res.body.code).toBe(code);
    }
    expect(calls.filter((c) => c.table !== "support_grants")).toEqual([]);
  });
});

describe("user consent", () => {
  it("offers then approves access to the user's conversation", async () => {
    mocks.getAccessibleChat.mockResolvedValue({ ok: true, chat });
    serve(grant({ status: "pending", approved_at: null, expires_at: null }));
    const offered = await request(makeApp()).post("/api/support-access/grants")
      .set("Authorization", session).send({ chat_id: chatId });
    expect(offered.status).toBe(201);
    expect(offered.body).toMatchObject({ id: grantId, status: "pending" });

    serve(null);
    mocks.createServerSupabase.mockReturnValue(makeFakeDb(({ table, op, payload }) => ({
      data: table !== "support_grants" ? null
        : op === "select" ? grant({ status: "pending", approved_at: null, expires_at: null })
        : grant(payload as object),
    })).db);
    const approved = await request(makeApp()).post(`/api/support-access/grants/${grantId}/approve`)
      .set("Authorization", session).send({ duration: "24h" });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ id: grantId, status: "active" });
    expect(approved.body).not.toHaveProperty("credential_hash");
  });

  it("validates the chat and grant ids and the duration", async () => {
    serve(null);
    expect((await request(makeApp()).post("/api/support-access/grants")
      .set("Authorization", session).send({ chat_id: "nope" })).status).toBe(400);
    expect((await request(makeApp()).post("/api/support-access/grants/nope/approve")
      .set("Authorization", session).send({ duration: "1h" })).status).toBe(404);
    serve(grant({ status: "pending" }));
    expect((await request(makeApp()).post(`/api/support-access/grants/${grantId}/approve`)
      .set("Authorization", session).send({ duration: "2h" })).status).toBe(400);
  });

  it("requires a Mike session", async () => {
    serve(null);
    // Without a bearer token the cookie path's origin check refuses first.
    const res = await request(makeApp()).post("/api/support-access/grants").send({ chat_id: chatId });
    expect([401, 403]).toContain(res.status);
    expect(calls).toEqual([]);
  });
});
