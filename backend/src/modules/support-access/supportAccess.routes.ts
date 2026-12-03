// HTTP layer for consented support access (docs/prd/support-access).
//
// Two routers, deliberately apart:
// - supportAccessRouter (/api/support-access): the user's side, behind the
//   normal Mike session. Offer access to a conversation and approve it.
// - supportApiRouter (/api/support-api): the support agent's side. It
//   accepts ONLY a grant credential and never a Mike session, scopes every
//   call to the credential's tenant, and reaches only the granted
//   conversation. Anything else is not found.

import { Router, type NextFunction, type Request, type Response } from "express";
import { requireAuth } from "../../middleware/auth";
import { asyncRoute, routerErrorHandler } from "../../middleware/asyncRoute";
import { createServerSupabase } from "../../lib/supabase";
import { sendServiceFailure } from "../../lib/serviceResult";
import { runWithTenant } from "../../lib/tenantContext";
import {
  approveSupportAccess,
  offerSupportAccess,
  readSupportConversation,
  resolveSupportCredential,
  supportCredentialTenant,
  type ResolvedSupportGrant,
  type SupportGrantRefusal,
} from "./supportAccess.service";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === "string" && UUID_RE.test(value);

// ── User side ───────────────────────────────────────────────────────────────

export const supportAccessRouter = Router();

supportAccessRouter.post(
  "/grants",
  requireAuth,
  asyncRoute(async (req, res) => {
    const chatId = (req.body as { chat_id?: unknown } | undefined)?.chat_id;
    if (!isUuid(chatId)) return void res.status(400).json({ detail: "chat_id is required" });
    const result = await offerSupportAccess(createServerSupabase(), {
      userId: res.locals.userId as string,
      userEmail: res.locals.userEmail as string | undefined,
      chatId,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.status(201).json(result.data);
  }),
);

supportAccessRouter.post(
  "/grants/:grantId/approve",
  requireAuth,
  asyncRoute(async (req, res) => {
    if (!isUuid(req.params.grantId)) return void res.status(404).json({ detail: "Support request not found" });
    const result = await approveSupportAccess(createServerSupabase(), {
      userId: res.locals.userId as string,
      grantId: req.params.grantId,
      duration: (req.body as { duration?: unknown } | undefined)?.duration,
    });
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
  }),
);

supportAccessRouter.use(routerErrorHandler("[support-access]"));

// ── Support agent side ──────────────────────────────────────────────────────

const REFUSALS: Record<SupportGrantRefusal, [number, string]> = {
  not_found: [404, "Support grant not found"],
  pending: [403, "The user has not approved this support grant yet"],
  declined: [403, "The user declined this support grant"],
  revoked: [410, "This support grant was revoked"],
  expired: [410, "This support grant has expired"],
};

type Grant = Extract<ResolvedSupportGrant, { ok: true }>["grant"];
const grantOf = (res: Response) => res.locals.supportGrant as Grant;

/** Only `Authorization: Bearer sg1.…`, never a cookie: a Mike session is refused. */
function requireSupportGrant(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization ?? "";
  const credential = header.startsWith("Bearer sg1.") ? header.slice("Bearer ".length) : "";
  if (!credential || req.headers.cookie) {
    res.status(401).json({ detail: "A support grant credential is required", code: "grant_credential_required" });
    return;
  }
  const tenantId = supportCredentialTenant(credential);
  if (!tenantId) {
    res.status(404).json({ detail: REFUSALS.not_found[1], code: "not_found" });
    return;
  }
  // Every query of the call runs in the credential's tenant, under RLS.
  runWithTenant({ tenantId }, async () => {
    try {
      const resolved = await resolveSupportCredential(createServerSupabase(), credential);
      if (!resolved.ok) {
        const [status, detail] = REFUSALS[resolved.reason];
        res.status(status).json({ detail, code: resolved.reason });
        return;
      }
      res.locals.supportGrant = resolved.grant;
      next();
    } catch (err) {
      next(err);
    }
  });
}

export const supportApiRouter = Router();
supportApiRouter.use(requireSupportGrant);

supportApiRouter.get("/grant", (_req, res) => {
  const { id, status, chat_id, expires_at } = grantOf(res);
  res.json({ id, status, chat_id, expires_at });
});

supportApiRouter.get(
  "/conversations/:chatId",
  asyncRoute(async (req, res) => {
    const grant = grantOf(res);
    if (req.params.chatId !== grant.chat_id)
      return void res.status(404).json({ detail: "Conversation not found", code: "not_found" });
    const result = await readSupportConversation(createServerSupabase(), grant);
    if (!result.ok) return void sendServiceFailure(res, result);
    res.json(result.data);
  }),
);

// Nothing else is reachable with a grant.
supportApiRouter.use((_req, res) => void res.status(404).json({ detail: "Not found", code: "not_found" }));
supportApiRouter.use(routerErrorHandler("[support-api]"));
